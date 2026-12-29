"""
yoal-tasks: lean, offline, ONNX-only CPU inference server (docs/AI.md §4.3).

Loads one head from YOAL_MODEL_DIR using `yoal-task.json` (mounted read-only, no egress):
  - classify-image : ViT/CLIP ONNX image classification (e.g. Falconsai NSFW int8)
  - ocr            : PP-OCRv5 ONNX via RapidOCR + pypdfium2 PDF rasterisation
  - speak          : Kokoro-82M ONNX text-to-speech (wav, mp3, opus, flac or raw pcm)
  - raster-pdf     : pypdfium2 PDF page rasterisation (always available)

Endpoints:
  GET  /healthz
  GET  /metrics
  POST /tasks/classify-image
  POST /tasks/ocr
  POST /tasks/raster-pdf
  POST /tasks/speak
"""

from __future__ import annotations

import base64
import io
import json
import os
import signal
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

MODEL_DIR = Path(os.environ.get("YOAL_MODEL_DIR", "/models/default"))
MODEL_NAME = os.environ.get("YOAL_MODEL_NAME", MODEL_DIR.name)
CPU_THREADS = max(1, int(os.environ.get("YOAL_CPU_THREADS", "4")))
PORT = int(os.environ.get("YOAL_PORT", "8000"))
MAX_BODY_BYTES = int(os.environ.get("YOAL_MAX_BODY_BYTES", str(25 * 1024 * 1024)))

_metrics_lock = threading.Lock()
_metrics = {
    "requests_total": 0,
    "errors_total": 0,
    "inflight": 0,
    "latency_seconds_sum": 0.0,
}


def open_image(raw: bytes) -> Image.Image:
    """Decode an uploaded image, as a caller's mistake (400) when it is not one."""
    try:
        img = Image.open(io.BytesIO(raw))
        img.load()
        return img
    except (OSError, SyntaxError, Image.DecompressionBombError) as exc:
        raise ValueError(f"The upload is not an image this server can read ({type(exc).__name__}).") from exc


def open_pdf(raw: bytes) -> Any:
    """Open an uploaded PDF, as a caller's mistake (400) when it is damaged or locked."""
    import pypdfium2 as pdfium

    try:
        return pdfium.PdfDocument(raw)
    except pdfium.PdfiumError as exc:
        raise ValueError("The upload is not a PDF this server can read (damaged or password-protected).") from exc


def load_manifest() -> dict[str, Any]:
    manifest_path = MODEL_DIR / "yoal-task.json"
    if not manifest_path.exists():
        raise RuntimeError(f"Missing {manifest_path}")
    return json.loads(manifest_path.read_text(encoding="utf-8"))


class ClassifyImageHead:
    def __init__(self, manifest: dict[str, Any]) -> None:
        import onnxruntime as ort

        model_path = MODEL_DIR / manifest["modelFile"]
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = CPU_THREADS
        opts.inter_op_num_threads = 1
        self.sess = ort.InferenceSession(str(model_path), sess_options=opts, providers=["CPUExecutionProvider"])
        self.input_name = self.sess.get_inputs()[0].name
        self.input_size = tuple(manifest.get("inputSize", [224, 224]))
        self.mean = np.array(manifest.get("mean", [0.5, 0.5, 0.5]), dtype=np.float32)
        self.std = np.array(manifest.get("std", [0.5, 0.5, 0.5]), dtype=np.float32)
        self.labels: list[str] = list(manifest.get("labels", ["normal", "nsfw"]))
        self.flagged_labels = set(manifest.get("flaggedLabels", ["nsfw"]))
        self.default_threshold = float(manifest.get("defaultThreshold", 0.7))

    def run(self, image_bytes: bytes, threshold: float | None = None) -> dict[str, Any]:
        img = open_image(image_bytes).convert("RGB")
        img = img.resize((self.input_size[0], self.input_size[1]), Image.BILINEAR)
        arr = np.asarray(img, dtype=np.float32) / 255.0
        arr = (arr - self.mean) / self.std
        arr = np.transpose(arr, (2, 0, 1))[None, ...]
        logits = self.sess.run(None, {self.input_name: arr})[0][0]
        exps = np.exp(logits - np.max(logits))
        probs = (exps / np.sum(exps)).tolist()

        scores = {label: round(float(probs[i]), 6) for i, label in enumerate(self.labels) if i < len(probs)}
        cutoff = self.default_threshold if threshold is None else float(threshold)
        flagged_hit = [lbl for lbl in self.flagged_labels if scores.get(lbl, 0.0) >= cutoff]
        return {
            "model": MODEL_NAME,
            "scores": scores,
            "flagged": len(flagged_hit) > 0,
            "flagged_labels": flagged_hit,
            "threshold": cutoff,
        }


class OcrHead:
    def __init__(self, manifest: dict[str, Any]) -> None:
        # rapidocr 2.0.x (pinned): the engine is chosen globally and has no `EngineType`; that
        # enum and per-model `engine_type` keys are rapidocr 3.x.
        from rapidocr import RapidOCR

        det_path = str(MODEL_DIR / manifest["detFile"])
        rec_path = str(MODEL_DIR / manifest["recFile"])
        dict_path = str(MODEL_DIR / manifest["dictFile"])
        self.ocr = RapidOCR(
            params={
                "Global.with_onnx": True,
                "EngineConfig.onnxruntime.intra_op_num_threads": CPU_THREADS,
                "EngineConfig.onnxruntime.inter_op_num_threads": 1,
                "Det.model_path": det_path,
                "Rec.model_path": rec_path,
                "Rec.rec_keys_path": dict_path,
                "Global.use_cls": False,
            }
        )

    def _ocr_image(self, img: Image.Image, page_index: int) -> dict[str, Any]:
        rgb = img.convert("RGB")
        arr = np.array(rgb)
        res = self.ocr(arr)
        blocks: list[dict[str, Any]] = []
        lines: list[str] = []

        boxes = getattr(res, "boxes", None)
        txts = getattr(res, "txts", None)
        scores = getattr(res, "scores", None)
        if txts is not None:
            for i, txt in enumerate(txts):
                line = str(txt)
                lines.append(line)
                box_coords = [0.0, 0.0, 0.0, 0.0]
                if boxes is not None and i < len(boxes):
                    pts = np.asarray(boxes[i], dtype=np.float32)
                    box_coords = [
                        round(float(pts[:, 0].min()), 1),
                        round(float(pts[:, 1].min()), 1),
                        round(float(pts[:, 0].max()), 1),
                        round(float(pts[:, 1].max()), 1),
                    ]
                conf = round(float(scores[i]), 4) if scores is not None and i < len(scores) else 1.0
                blocks.append({"type": "line", "text": line, "box": box_coords, "confidence": conf})

        text = "\n".join(lines)
        return {
            "index": page_index,
            "width": rgb.width,
            "height": rgb.height,
            "text": text,
            "markdown": text,
            "blocks": blocks,
        }

    def run(self, raw_bytes: bytes, mime: str, max_pages: int = 50) -> dict[str, Any]:
        pages: list[dict[str, Any]] = []
        if mime == "application/pdf" or raw_bytes[:4] == b"%PDF":
            doc = open_pdf(raw_bytes)
            try:
                count = min(len(doc), max(1, max_pages))
                for idx in range(count):
                    pil = doc[idx].render(scale=2.0).to_pil()
                    pages.append(self._ocr_image(pil, idx + 1))
            finally:
                doc.close()
        else:
            img = open_image(raw_bytes)
            pages.append(self._ocr_image(img, 1))
        return {"model": MODEL_NAME, "pages": pages, "usage": {"pages": len(pages)}}


def _load_espeak_without_copy() -> None:
    """Make phonemizer load libespeak-ng in place instead of from a copy in /tmp.

    phonemizer's EspeakAPI copies the shared library into `tempfile.mkdtemp()` and dlopens the
    copy. The helper runs this container with a read-only root and a `noexec` /tmp, so mapping
    the copy fails ("failed to map segment from shared object"). A symlink in that folder makes
    the kernel map the original file from the read-only, executable image layer instead. The copy
    only exists to isolate several espeak instances in one process; this server makes one.
    """
    import shutil
    import types

    from phonemizer.backend.espeak import api

    def _symlink(src: str | os.PathLike[str], dst: str | os.PathLike[str], **_: Any) -> str:
        os.symlink(os.path.realpath(src), dst)
        return str(dst)

    shim = types.SimpleNamespace(**{name: getattr(shutil, name) for name in dir(shutil) if not name.startswith("__")})
    shim.copy = _symlink
    api.shutil = shim


# OpenAI's voice names, so a client written for OpenAI works unchanged. Kokoro has its own voice
# under most of these names; the rest map to the closest one.
OPENAI_VOICES = {
    "alloy": "af_alloy",
    "ash": "am_michael",
    "ballad": "bm_george",
    "cedar": "am_fenrir",
    "coral": "af_bella",
    "echo": "am_echo",
    "fable": "bm_fable",
    "marin": "af_heart",
    "nova": "af_nova",
    "onyx": "am_onyx",
    "sage": "af_sarah",
    "shimmer": "af_sky",
    "verse": "am_puck",
}

# The first letter of a Kokoro voice is the accent it was trained on. Reading text with another
# language's rules makes it mispronounce, so the voice decides unless the caller says otherwise.
VOICE_LANGS = {
    "a": "en-us",
    "b": "en-gb",
    "e": "es",
    "f": "fr-fr",
    "h": "hi",
    "i": "it",
    "j": "ja",
    "p": "pt-br",
    "z": "cmn",
}

# response_format -> (soundfile format, soundfile subtype, content type)
SPEECH_FORMATS = {
    "wav": ("WAV", "PCM_16", "audio/wav"),
    "mp3": ("MP3", "MPEG_LAYER_III", "audio/mpeg"),
    "opus": ("OGG", "OPUS", "audio/ogg"),
    "flac": ("FLAC", "PCM_16", "audio/flac"),
    "pcm": ("RAW", "PCM_16", "audio/pcm"),
}


class SpeakHead:
    def __init__(self, manifest: dict[str, Any]) -> None:
        _load_espeak_without_copy()
        import onnxruntime as ort
        from kokoro_onnx import Kokoro

        model_path = str(MODEL_DIR / manifest["modelFile"])
        voices_path = str(MODEL_DIR / manifest["voicesFile"])
        self.default_voice = str(manifest.get("defaultVoice", "af_heart"))
        # Kokoro's own session takes one thread per core of the machine, not of the CPU claim, and
        # the threads then wait on each other inside the container's quota.
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = CPU_THREADS
        opts.inter_op_num_threads = 1
        session = ort.InferenceSession(model_path, sess_options=opts, providers=["CPUExecutionProvider"])
        self.kokoro = Kokoro.from_session(session, voices_path)
        self.voices = sorted(self.kokoro.get_voices())

    def resolve_voice(self, voice: str | None) -> str:
        if not voice:
            return self.default_voice
        if voice in self.voices:
            return voice
        mapped = OPENAI_VOICES.get(voice.lower())
        if mapped in self.voices:
            return mapped
        raise ValueError(f"Unknown voice '{voice}'. Use one of: {', '.join(self.voices)}.")

    def run(
        self,
        text: str,
        voice: str | None = None,
        speed: float = 1.0,
        lang: str | None = None,
        fmt: str = "wav",
    ) -> tuple[bytes, str, float]:
        import soundfile as sf

        if not text.strip():
            raise ValueError("'input' is empty: send the text to read aloud.")
        if fmt not in SPEECH_FORMATS:
            raise ValueError(f"Unknown response_format '{fmt}'. Use one of: {', '.join(SPEECH_FORMATS)}.")
        name = self.resolve_voice(voice)
        # Kokoro refuses a speed outside 0.5-2.0 with an assertion.
        samples, sr = self.kokoro.create(
            text,
            voice=name,
            speed=max(0.5, min(2.0, float(speed))),
            lang=lang or VOICE_LANGS.get(name[:1], "en-us"),
        )
        container, subtype, content_type = SPEECH_FORMATS[fmt]
        buf = io.BytesIO()
        sf.write(buf, np.clip(samples, -1.0, 1.0), sr, format=container, subtype=subtype)
        if fmt == "pcm":
            content_type = f"{content_type}; rate={sr}; channels=1"
        return buf.getvalue(), content_type, len(samples) / float(sr)


def raster_pdf_bytes(raw_bytes: bytes, max_pages: int = 50, scale: float = 2.0) -> dict[str, Any]:
    doc = open_pdf(raw_bytes)
    out = []
    try:
        count = min(len(doc), max(1, max_pages))
        for idx in range(count):
            pil = doc[idx].render(scale=scale).to_pil()
            buf = io.BytesIO()
            pil.save(buf, format="PNG")
            out.append(
                {
                    "index": idx + 1,
                    "width": pil.width,
                    "height": pil.height,
                    "png_base64": base64.b64encode(buf.getvalue()).decode("ascii"),
                }
            )
    finally:
        doc.close()
    return {"pages": out, "usage": {"pages": len(out)}}


def _iou(a: list[float], b: list[float]) -> float:
    x0 = max(a[0], b[0])
    y0 = max(a[1], b[1])
    x1 = min(a[2], b[2])
    y1 = min(a[3], b[3])
    inter = max(0.0, x1 - x0) * max(0.0, y1 - y0)
    if inter <= 0.0:
        return 0.0
    area_a = max(0.0, a[2] - a[0]) * max(0.0, a[3] - a[1])
    area_b = max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])
    return inter / max(1e-6, area_a + area_b - inter)


class DetectImageHead:
    """Generic ONNX YOLO-style object/region detector (docs/AI.md §9.2, N4)."""

    def __init__(self, manifest: dict[str, Any]) -> None:
        import onnxruntime as ort

        model_path = MODEL_DIR / manifest["modelFile"]
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = CPU_THREADS
        opts.inter_op_num_threads = 1
        self.sess = ort.InferenceSession(str(model_path), sess_options=opts, providers=["CPUExecutionProvider"])
        self.input_name = self.sess.get_inputs()[0].name
        self.input_size = tuple(manifest.get("inputSize", [640, 640]))
        self.labels: list[str] = list(manifest.get("labels", ["object"]))
        self.default_threshold = float(manifest.get("defaultThreshold", 0.45))
        self.iou_threshold = float(manifest.get("iouThreshold", 0.45))

    def run(
        self,
        image_bytes: bytes,
        threshold: float | None = None,
        labels_filter: list[str] | None = None,
    ) -> dict[str, Any]:
        orig = open_image(image_bytes).convert("RGB")
        orig_w, orig_h = orig.size
        in_w, in_h = self.input_size[0], self.input_size[1]
        resized = orig.resize((in_w, in_h), Image.BILINEAR)
        arr = np.asarray(resized, dtype=np.float32) / 255.0
        arr = np.transpose(arr, (2, 0, 1))[None, ...]

        raw = np.asarray(self.sess.run(None, {self.input_name: arr})[0], dtype=np.float32)
        if raw.ndim == 3:
            raw = raw[0]
        # YOLOv8 exports [4 + num_classes, N]; transpose to [N, 4 + num_classes]
        if raw.ndim == 2 and raw.shape[0] < raw.shape[1] and raw.shape[0] == 4 + len(self.labels):
            raw = raw.T

        cutoff = self.default_threshold if threshold is None else float(threshold)
        allowed = set(labels_filter) if labels_filter else None
        scale_x = orig_w / float(in_w)
        scale_y = orig_h / float(in_h)

        candidates: list[dict[str, Any]] = []
        for row in raw:
            if row.shape[0] < 5:
                continue
            cx, cy, bw, bh = float(row[0]), float(row[1]), float(row[2]), float(row[3])
            cls_scores = row[4:]
            cls_idx = int(np.argmax(cls_scores))
            score = float(cls_scores[cls_idx])
            if score < cutoff:
                continue
            label = self.labels[cls_idx] if cls_idx < len(self.labels) else f"class_{cls_idx}"
            if allowed is not None and label not in allowed:
                continue
            x0 = max(0.0, (cx - bw / 2.0) * scale_x)
            y0 = max(0.0, (cy - bh / 2.0) * scale_y)
            x1 = min(float(orig_w), (cx + bw / 2.0) * scale_x)
            y1 = min(float(orig_h), (cy + bh / 2.0) * scale_y)
            if x1 <= x0 or y1 <= y0:
                continue
            candidates.append(
                {
                    "label": label,
                    "score": round(score, 4),
                    "box": [round(x0, 1), round(y0, 1), round(x1, 1), round(y1, 1)],
                }
            )

        candidates.sort(key=lambda d: d["score"], reverse=True)
        kept: list[dict[str, Any]] = []
        for cand in candidates:
            if all(_iou(cand["box"], prev["box"]) < self.iou_threshold for prev in kept):
                kept.append(cand)
        return {"model": MODEL_NAME, "width": orig_w, "height": orig_h, "detections": kept}


def redact_image_bytes(
    image_bytes: bytes,
    boxes: list[list[float]],
    mode: str = "blur",
    radius: int = 18,
    out_format: str = "PNG",
) -> tuple[bytes, str]:
    """Redact detected or supplied regions strictly inside the sandboxed container (Q5)."""
    img = open_image(image_bytes).convert("RGB")
    w, h = img.size
    for box in boxes:
        if len(box) != 4:
            continue
        x0 = max(0, min(w, int(round(box[0]))))
        y0 = max(0, min(h, int(round(box[1]))))
        x1 = max(0, min(w, int(round(box[2]))))
        y1 = max(0, min(h, int(round(box[3]))))
        if x1 <= x0 or y1 <= y0:
            continue
        region = img.crop((x0, y0, x1, y1))
        if mode == "solid":
            draw = ImageDraw.Draw(img)
            draw.rectangle([x0, y0, x1, y1], fill=(0, 0, 0))
        elif mode == "pixelate":
            px = max(2, min(radius, 48))
            small_w = max(1, (x1 - x0) // px)
            small_h = max(1, (y1 - y0) // px)
            pixelated = region.resize((small_w, small_h), Image.BILINEAR).resize((x1 - x0, y1 - y0), Image.NEAREST)
            img.paste(pixelated, (x0, y0))
        else:
            blurred = region.filter(ImageFilter.GaussianBlur(radius=max(1, min(radius, 64))))
            img.paste(blurred, (x0, y0))

    buf = io.BytesIO()
    fmt = "JPEG" if out_format.upper() in ("JPG", "JPEG") else "PNG"
    img.save(buf, format=fmt)
    return buf.getvalue(), ("image/jpeg" if fmt == "JPEG" else "image/png")


MANIFEST = load_manifest()
HEAD_KIND = str(MANIFEST.get("head", ""))
if HEAD_KIND == "classify-image":
    HEAD: Any = ClassifyImageHead(MANIFEST)
elif HEAD_KIND == "detect-image":
    HEAD = DetectImageHead(MANIFEST)
elif HEAD_KIND == "ocr":
    HEAD = OcrHead(MANIFEST)
elif HEAD_KIND == "speak":
    HEAD = SpeakHead(MANIFEST)
else:
    raise RuntimeError(f"Unsupported yoal-tasks head: {HEAD_KIND!r}")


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

    def _read_body(self) -> bytes:
        length = int(self.headers.get("Content-Length", "0"))
        if length < 0 or length > MAX_BODY_BYTES:
            raise ValueError(f"Request body exceeds limit ({MAX_BODY_BYTES} bytes)")
        return self.rfile.read(length) if length > 0 else b""

    def do_GET(self) -> None:
        if self.path == "/healthz":
            self._send_json(200, {"ok": True, "head": HEAD_KIND, "model": MODEL_NAME})
            return
        if self.path == "/metrics":
            with _metrics_lock:
                lines = [
                    "# TYPE yoal_tasks_requests_total counter",
                    f"yoal_tasks_requests_total {_metrics['requests_total']}",
                    "# TYPE yoal_tasks_errors_total counter",
                    f"yoal_tasks_errors_total {_metrics['errors_total']}",
                    "# TYPE yoal_tasks_inflight gauge",
                    f"yoal_tasks_inflight {_metrics['inflight']}",
                    "# TYPE yoal_tasks_latency_seconds_sum counter",
                    f"yoal_tasks_latency_seconds_sum {_metrics['latency_seconds_sum']:.6f}",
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
        t0 = time.perf_counter()
        with _metrics_lock:
            _metrics["requests_total"] += 1
            _metrics["inflight"] += 1
        try:
            body = self._read_body()
            ctype = self.headers.get("Content-Type", "application/octet-stream").split(";")[0].strip().lower()

            if self.path == "/tasks/classify-image":
                if HEAD_KIND != "classify-image":
                    self._send_json(400, {"error": f"Server head is {HEAD_KIND}, not classify-image"})
                    return
                threshold = None
                raw_bytes = body
                if ctype == "application/json":
                    data = json.loads(body.decode("utf-8"))
                    raw_bytes = base64.b64decode(data["data"])
                    threshold = data.get("threshold")
                self._send_json(200, HEAD.run(raw_bytes, threshold=threshold))
                return

            if self.path == "/tasks/detect-image":
                if HEAD_KIND != "detect-image":
                    self._send_json(400, {"error": f"Server head is {HEAD_KIND}, not detect-image"})
                    return
                threshold = None
                labels_filter = None
                raw_bytes = body
                if ctype == "application/json":
                    data = json.loads(body.decode("utf-8"))
                    raw_bytes = base64.b64decode(data["data"])
                    threshold = data.get("threshold")
                    labels_filter = data.get("labels")
                self._send_json(200, HEAD.run(raw_bytes, threshold=threshold, labels_filter=labels_filter))
                return

            if self.path == "/tasks/redact-image":
                data = json.loads(body.decode("utf-8"))
                raw_bytes = base64.b64decode(data["data"])
                boxes = data.get("boxes")
                if boxes is None:
                    if HEAD_KIND != "detect-image":
                        self._send_json(
                            400,
                            {"error": "Provide explicit boxes or route /tasks/redact-image to a detect-image head"},
                        )
                        return
                    det = HEAD.run(
                        raw_bytes,
                        threshold=data.get("threshold"),
                        labels_filter=data.get("labels"),
                    )
                    boxes = [d["box"] for d in det["detections"]]
                redacted, out_mime = redact_image_bytes(
                    raw_bytes,
                    boxes=boxes,
                    mode=str(data.get("mode", "blur")),
                    radius=int(data.get("radius", 18)),
                    out_format=str(data.get("format", "PNG")),
                )
                self.send_response(200)
                self.send_header("Content-Type", out_mime)
                self.send_header("X-Yoal-Redacted-Count", str(len(boxes)))
                self.send_header("Content-Length", str(len(redacted)))
                self.end_headers()
                self.wfile.write(redacted)
                return

            if self.path == "/tasks/ocr":
                if HEAD_KIND != "ocr":
                    self._send_json(400, {"error": f"Server head is {HEAD_KIND}, not ocr"})
                    return
                raw_bytes = body
                mime = ctype
                max_pages = 50
                if ctype == "application/json":
                    data = json.loads(body.decode("utf-8"))
                    raw_bytes = base64.b64decode(data["data"])
                    mime = str(data.get("mime", "application/octet-stream"))
                    max_pages = int(data.get("max_pages", 50))
                self._send_json(200, HEAD.run(raw_bytes, mime=mime, max_pages=max_pages))
                return

            if self.path == "/tasks/raster-pdf":
                raw_bytes = body
                max_pages = 50
                if ctype == "application/json":
                    data = json.loads(body.decode("utf-8"))
                    raw_bytes = base64.b64decode(data["data"])
                    max_pages = int(data.get("max_pages", 50))
                self._send_json(200, raster_pdf_bytes(raw_bytes, max_pages=max_pages))
                return

            if self.path == "/tasks/speak":
                if HEAD_KIND != "speak":
                    self._send_json(400, {"error": f"Server head is {HEAD_KIND}, not speak"})
                    return
                data = json.loads(body.decode("utf-8"))
                voice = data.get("voice")
                audio, content_type, duration_s = HEAD.run(
                    text=str(data.get("input") or ""),
                    voice=str(voice) if voice else None,
                    speed=float(data.get("speed") or 1.0),
                    lang=str(data["lang"]) if data.get("lang") else None,
                    fmt=str(data.get("response_format") or "wav").lower(),
                )
                self.send_response(200)
                self.send_header("Content-Type", content_type)
                self.send_header("X-Yoal-Audio-Seconds", f"{duration_s:.3f}")
                self.send_header("Content-Length", str(len(audio)))
                self.end_headers()
                self.wfile.write(audio)
                return

            self._send_json(404, {"error": "not_found"})
        except (ValueError, KeyError) as exc:
            with _metrics_lock:
                _metrics["errors_total"] += 1
            message = f"Missing field {exc}." if isinstance(exc, KeyError) else str(exc)
            self._send_json(400, {"error": message})
        except Exception as exc:
            with _metrics_lock:
                _metrics["errors_total"] += 1
            self._send_json(500, {"error": str(exc)})
        finally:
            elapsed = time.perf_counter() - t0
            with _metrics_lock:
                _metrics["inflight"] -= 1
                _metrics["latency_seconds_sum"] += elapsed


def _serve() -> None:
    # PID 1 in the container: the kernel drops SIGTERM unless a handler is installed, so without
    # this `podman stop` waits out its timeout and SIGKILLs (exit 137). Stop accepting, let
    # in-flight requests finish (bounded), then exit cleanly.
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    drain_seconds = float(os.environ.get("YOAL_DRAIN_SECONDS", "20"))

    def _stop(signum: int, _frame: Any) -> None:
        threading.Thread(target=srv.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    srv.serve_forever()
    deadline = time.monotonic() + drain_seconds
    while time.monotonic() < deadline:
        with _metrics_lock:
            if _metrics["inflight"] <= 0:
                break
        time.sleep(0.1)
    srv.server_close()


if __name__ == "__main__":
    _serve()
