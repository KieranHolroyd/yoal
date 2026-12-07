"""
yoal-tasks-docling: offline PDF & document layout/table extraction server (docs/AI.md Q5, Phase N4).

Kept in its own image separate from lean ONNX `yoal-tasks` so PyTorch stays out of NSFW/TTS/OCR
containers. Speaks the identical `yoal-tasks` HTTP contract (`/healthz`, `/metrics`, `/tasks/ocr`)
so `apps/ai-gateway` serves `/v1/read` identically for both engines.
"""

from __future__ import annotations

import base64
import json
import os
import signal
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

MODEL_DIR = Path(os.environ.get("YOAL_MODEL_DIR", "/models/docling"))
MODEL_NAME = os.environ.get("YOAL_MODEL_NAME", "docling")
PORT = int(os.environ.get("YOAL_PORT", "8000"))
MAX_BODY_BYTES = int(os.environ.get("YOAL_MAX_BODY_BYTES", str(40 * 1024 * 1024)))

_metrics_lock = threading.Lock()
_metrics = {"requests_total": 0, "errors_total": 0, "inflight": 0, "latency_seconds_sum": 0.0}


def build_converter() -> Any:
    from docling.datamodel.base_models import InputFormat
    from docling.datamodel.pipeline_options import PdfPipelineOptions
    from docling.document_converter import DocumentConverter, PdfFormatOption

    pipeline_options = PdfPipelineOptions(
        artifacts_path=str(MODEL_DIR),
        do_ocr=True,
        do_table_structure=True,
    )
    return DocumentConverter(
        format_options={
            InputFormat.PDF: PdfFormatOption(pipeline_options=pipeline_options),
        }
    )


CONVERTER = build_converter()


def convert_document(raw_bytes: bytes, mime: str, max_pages: int = 50) -> dict[str, Any]:
    suffix = ".pdf" if (mime == "application/pdf" or raw_bytes[:4] == b"%PDF") else ".png"
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=True) as tmp:
        tmp.write(raw_bytes)
        tmp.flush()
        result = CONVERTER.convert(tmp.name, max_num_pages=max(1, max_pages))

    doc = result.document
    markdown = doc.export_to_markdown()
    plain = doc.export_to_text() if hasattr(doc, "export_to_text") else markdown

    pages_out: list[dict[str, Any]] = []
    num_pages = max(1, len(getattr(doc, "pages", {}) or {}))
    for pno in range(1, min(num_pages, max_pages) + 1):
        page_md = doc.export_to_markdown(page_no=pno) if num_pages > 1 else markdown
        pages_out.append(
            {
                "index": pno,
                "width": 0,
                "height": 0,
                "text": page_md if num_pages > 1 else plain,
                "markdown": page_md,
                "blocks": [],
            }
        )

    return {
        "model": MODEL_NAME,
        "pages": pages_out,
        "markdown": markdown,
        "usage": {"pages": len(pages_out)},
    }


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
            self._send_json(200, {"ok": True, "head": "docling", "model": MODEL_NAME})
            return
        if self.path == "/metrics":
            with _metrics_lock:
                lines = [
                    f"yoal_tasks_requests_total {_metrics['requests_total']}",
                    f"yoal_tasks_errors_total {_metrics['errors_total']}",
                    f"yoal_tasks_inflight {_metrics['inflight']}",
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
            length = int(self.headers.get("Content-Length", "0"))
            if length < 0 or length > MAX_BODY_BYTES:
                raise ValueError(f"Request body exceeds limit ({MAX_BODY_BYTES} bytes)")
            body = self.rfile.read(length) if length > 0 else b""
            ctype = self.headers.get("Content-Type", "application/octet-stream").split(";")[0].strip().lower()

            if self.path == "/tasks/ocr":
                raw_bytes = body
                mime = ctype
                max_pages = 50
                if ctype == "application/json":
                    data = json.loads(body.decode("utf-8"))
                    raw_bytes = base64.b64decode(data["data"])
                    mime = str(data.get("mime", "application/pdf"))
                    max_pages = int(data.get("max_pages", 50))
                self._send_json(200, convert_document(raw_bytes, mime=mime, max_pages=max_pages))
                return

            self._send_json(404, {"error": "not_found"})
        except ValueError as exc:
            with _metrics_lock:
                _metrics["errors_total"] += 1
            self._send_json(400, {"error": str(exc)})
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
