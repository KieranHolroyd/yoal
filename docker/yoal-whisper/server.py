"""
yoal-whisper: offline OpenAI-compatible CPU speech-to-text server (docs/AI.md §4.2).

Loads a CTranslate2 Whisper directory from YOAL_MODEL_DIR (mounted read-only, no egress).
Decodes uploaded audio to 16 kHz mono float32 via ffmpeg (avoiding the PyAV 15 bug caught
in N0 spike S3) before passing the array to faster-whisper.

Endpoints:
  GET  /healthz
  GET  /metrics
  POST /v1/audio/transcriptions
  POST /v1/audio/translations

Form fields: `file`, and optionally `language`, `prompt`, `temperature`, `response_format`
(json, verbose_json, text, srt, vtt) and `timestamp_granularities[]=word`. Every successful answer
carries `X-Yoal-Audio-Seconds`, because the text formats have no room for the duration.
"""

from __future__ import annotations

import json
import os
import signal
import subprocess
import threading
import time
from email.parser import BytesParser
from email.policy import default as email_policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import numpy as np
from faster_whisper import WhisperModel

MODEL_DIR = os.environ.get("YOAL_MODEL_DIR", "/models/whisper")
MODEL_NAME = os.environ.get("YOAL_MODEL_NAME", "whisper")
COMPUTE_TYPE = os.environ.get("YOAL_COMPUTE_TYPE", "int8")
CPU_THREADS = max(1, int(os.environ.get("YOAL_CPU_THREADS", "4")))
PORT = int(os.environ.get("YOAL_PORT", "8000"))
MAX_BODY_BYTES = int(os.environ.get("YOAL_MAX_BODY_BYTES", str(25 * 1024 * 1024)))

MODEL = WhisperModel(MODEL_DIR, device="cpu", compute_type=COMPUTE_TYPE, cpu_threads=CPU_THREADS, local_files_only=True)


def _reuse_last_encoding(model: WhisperModel) -> None:
    """Encode the first 30-second window once instead of twice.

    Encoding is nearly all of the work on a CPU. faster-whisper encodes the first window to detect
    the language, throws the result away and encodes the same window again to transcribe it, which
    doubles the time of every short clip sent without a `language`. The two windows are the same
    except that the second one drops the clip's last 10 ms frame, hence "at most one frame differs".
    """
    encode = model.encode
    last: list[Any] = [None, None]

    def cached(features: np.ndarray) -> Any:
        seen = last[0]
        same = (
            seen is not None
            and seen.shape == features.shape
            and np.count_nonzero(np.any(seen != features, axis=0)) <= 1
        )
        if not same:
            last[1] = encode(features)
            last[0] = features
        return last[1]

    model.encode = cached


_reuse_last_encoding(MODEL)

_lock = threading.Lock()
# One inference at a time. Each decode already uses CPU_THREADS, so concurrent requests would
# oversubscribe the cores and slow every request down together; queueing them keeps each fast.
# Held across the lazy segment iteration, which is where decoding actually runs.
_infer_lock = threading.Lock()
_metrics = {"requests_total": 0, "errors_total": 0, "audio_seconds_total": 0.0}


def decode_to_16k_f32(raw_audio: bytes) -> np.ndarray:
    proc = subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            "pipe:0",
            "-f",
            "f32le",
            "-ac",
            "1",
            "-ar",
            "16000",
            "pipe:1",
        ],
        input=raw_audio,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if proc.returncode != 0:
        raise ValueError(f"Audio decode failed: {proc.stderr.decode('utf-8', errors='replace')[:300]}")
    return np.frombuffer(proc.stdout, dtype=np.float32).copy()


RESPONSE_FORMATS = ("json", "verbose_json", "text", "srt", "vtt")


def _timestamp(seconds: float, separator: str) -> str:
    ms = max(0, int(round(seconds * 1000)))
    hours, ms = divmod(ms, 3_600_000)
    minutes, ms = divmod(ms, 60_000)
    secs, ms = divmod(ms, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d}{separator}{ms:03d}"


def render_transcript(fmt: str, result: dict[str, Any]) -> tuple[bytes, str]:
    """The body and content type of a finished transcript in one of RESPONSE_FORMATS."""
    if fmt in ("json", "verbose_json"):
        return json.dumps(result, ensure_ascii=False).encode("utf-8"), "application/json"
    if fmt == "text":
        return (result["text"] + "\n").encode("utf-8"), "text/plain; charset=utf-8"
    if fmt == "srt":
        cues = [
            f"{i}\n{_timestamp(s['start'], ',')} --> {_timestamp(s['end'], ',')}\n{s['text']}\n"
            for i, s in enumerate(result["segments"], start=1)
        ]
        return "\n".join(cues).encode("utf-8"), "application/x-subrip; charset=utf-8"
    cues = [
        f"{_timestamp(s['start'], '.')} --> {_timestamp(s['end'], '.')}\n{s['text']}\n" for s in result["segments"]
    ]
    return ("WEBVTT\n\n" + "\n".join(cues)).encode("utf-8"), "text/vtt; charset=utf-8"


def parse_form(raw: bytes, ctype: str) -> tuple[bytes, dict[str, str]]:
    """The audio and the text fields of a request; a body that is not a form is the audio itself."""
    if not ctype.startswith("multipart/form-data"):
        return raw, {}
    header_bytes = f"Content-Type: {ctype}\r\nMIME-Version: 1.0\r\n\r\n".encode("utf-8")
    msg = BytesParser(policy=email_policy).parsebytes(header_bytes + raw)
    audio: bytes | None = None
    fields: dict[str, str] = {}
    for part in msg.iter_parts():
        name = part.get_param("name", header="content-disposition")
        payload = part.get_payload(decode=True) or b""
        if name == "file":
            audio = payload
        elif isinstance(name, str):
            fields[name] = payload.decode("utf-8", errors="ignore").strip()
    if audio is None:
        raise ValueError("Missing multipart 'file' field")
    return audio, fields


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        return

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path == "/healthz":
            self._send_json(200, {"ok": True, "model": MODEL_NAME})
            return
        if self.path == "/metrics":
            with _lock:
                lines = [
                    "# TYPE yoal_whisper_requests_total counter",
                    f"yoal_whisper_requests_total {_metrics['requests_total']}",
                    "# TYPE yoal_whisper_errors_total counter",
                    f"yoal_whisper_errors_total {_metrics['errors_total']}",
                    "# TYPE yoal_whisper_audio_seconds_total counter",
                    f"yoal_whisper_audio_seconds_total {_metrics['audio_seconds_total']:.3f}",
                ]
            body = ("\n".join(lines) + "\n").encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; version=0.0.4")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self._send_json(404, {"error": "not_found"})

    def do_POST(self) -> None:
        if self.path not in ("/v1/audio/transcriptions", "/v1/audio/translations"):
            self._send_json(404, {"error": "not_found"})
            return
        with _lock:
            _metrics["requests_total"] += 1
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > MAX_BODY_BYTES:
                raise ValueError(f"Invalid body length ({length})")
            raw = self.rfile.read(length)
            audio_bytes, fields = parse_form(raw, self.headers.get("Content-Type", ""))
            fmt = fields.get("response_format") or "json"
            if fmt not in RESPONSE_FORMATS:
                raise ValueError(f"Unknown response_format '{fmt}'. Use one of: {', '.join(RESPONSE_FORMATS)}.")
            language = fields.get("language") or None
            if language is not None and language not in MODEL.supported_languages:
                raise ValueError(f"Unknown language '{language}'. Use an ISO-639-1 code such as 'en'.")
            words = fields.get("timestamp_granularities[]") == "word"
            temperature = float(fields.get("temperature") or 0.0)

            audio = decode_to_16k_f32(audio_bytes)
            task = "translate" if self.path.endswith("/translations") else "transcribe"
            with _infer_lock:
                segments, info = MODEL.transcribe(
                    audio,
                    task=task,
                    language=language,
                    beam_size=1,
                    initial_prompt=fields.get("prompt") or None,
                    # 0 keeps faster-whisper's own ladder: it retries hotter only when a segment fails.
                    **({"temperature": temperature} if temperature > 0 else {}),
                    word_timestamps=words,
                )
                seg_list = []
                word_list = []
                for i, s in enumerate(segments):
                    seg_list.append(
                        {"id": i, "start": round(s.start, 3), "end": round(s.end, 3), "text": s.text.strip()}
                    )
                    for w in s.words or []:
                        word_list.append({"word": w.word.strip(), "start": round(w.start, 3), "end": round(w.end, 3)})
            text = " ".join(s["text"] for s in seg_list)
            with _lock:
                _metrics["audio_seconds_total"] += float(info.duration)
            duration = round(float(info.duration), 3)
            result = {
                "task": task,
                "text": text,
                "language": info.language,
                "duration": duration,
                "segments": seg_list,
                **({"words": word_list} if words else {}),
            }
            body, body_type = render_transcript(fmt, result)
            self.send_response(200)
            self.send_header("Content-Type", body_type)
            self.send_header("X-Yoal-Audio-Seconds", f"{duration:.3f}")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except ValueError as exc:
            with _lock:
                _metrics["errors_total"] += 1
            self._send_json(400, {"error": str(exc)})
        except Exception as exc:
            with _lock:
                _metrics["errors_total"] += 1
            self._send_json(500, {"error": str(exc)})


def _serve() -> None:
    # PID 1 in the container: the kernel drops SIGTERM unless a handler is installed, so without
    # this `podman stop` waits out its timeout and SIGKILLs (exit 137).
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)

    def _stop(signum: int, _frame: Any) -> None:
        threading.Thread(target=srv.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    srv.serve_forever()
    srv.server_close()


if __name__ == "__main__":
    _serve()
