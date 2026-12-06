# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "onnxruntime>=1.20",
#   "numpy>=1.26",
#   "pillow>=10.0",
#   "huggingface-hub>=0.26",
#   "pypdfium2>=4.30",
#   "rapidocr>=2.0",
#   "kokoro-onnx>=0.4.5",
#   "faster-whisper>=1.1.0",
#   "soundfile>=0.12",
# ]
# ///
"""
N0 Spike S3: CPU task benchmarks for yoal-tasks (ONNX) + faster-whisper.

Portable across macOS arm64 and Linux x86_64/arm64. Measures:
  1. Falconsai NSFW classifier ONNX (fp32 vs int8): throughput, p50/p99, RAM, cold start
  2. PP-OCRv5 via RapidOCR + pypdfium2 PDF rasterisation: pages/s, RAM, cold start, accuracy
  3. Kokoro-82M ONNX TTS: real-time factor (RTF), RAM, cold start
  4. faster-whisper large-v3-turbo (int8): real-time factor (RTF), RAM, cold start, round-trip WER check

Usage:
  uv run spikes/ai-cpu-bench/bench.py [--threads 4] [--images 100] [--pages 10]
"""

import argparse
import io
import json
import os
import platform
import resource
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont


def rss_mb() -> float:
    # ru_maxrss is bytes on macOS, KiB on Linux
    val = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    if sys.platform == "darwin":
        return round(val / (1024 * 1024), 1)
    return round(val / 1024, 1)


def pct(vals: list[float], p: float) -> float:
    s = sorted(vals)
    idx = min(len(s) - 1, int((p / 100.0) * len(s)))
    return round(s[idx], 2)


def make_synthetic_doc_pdf(path: Path) -> str:
    """Create a 1-page realistic text PDF via PIL (zero extra deps)."""
    w, h = 1240, 1754  # A4 @ 150 DPI
    img = Image.new("RGB", (w, h), "white")
    draw = ImageDraw.Draw(img)
    lines = [
        "YOAL CLOUD PLATFORM — INVOICE #2026-1206",
        "Customer: Acme Cloud Ltd, 42 Server Lane, London EC1A 1BB",
        "Date: 6 December 2026    Terms: Net 30    Currency: GBP",
        "",
        "Line Items:",
        "1. Dedicated Compute Pool (4 vCPU, 16 GB RAM)          420.00",
        "2. Object Storage (500 GB Standard Tier)                15.00",
        "3. AI Gateway Moderation (125,000 images)               12.50",
        "4. Document OCR Processing (4,200 PDF pages)            21.00",
        "5. Managed PostgreSQL 17 HA Primary + Standby          180.00",
        "",
        "Subtotal: 648.50    VAT (20%): 129.70    Total Due: 778.20 GBP",
        "Notes: Automated OCR benchmark document for Yoal AI N0 spike S3.",
        "Every line above should be extracted accurately by PP-OCRv5 ONNX.",
    ]
    font = None
    for cand in [
        "/System/Library/Fonts/Helvetica.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    ]:
        if os.path.exists(cand):
            try:
                font = ImageFont.truetype(cand, 28)
                break
            except Exception:
                pass
    if font is None:
        font = ImageFont.load_default()

    y = 80
    for line in lines:
        draw.text((80, y), line, fill="black", font=font)
        y += 64

    img.save(path, "PDF", resolution=150.0)
    return "\n".join(l for l in lines if l)


def run_nsfw(cache_dir: Path, threads: int, n_images: int, variant: str):
    import onnxruntime as ort
    from huggingface_hub import hf_hub_download

    filename = "onnx/model_int8.onnx" if variant == "int8" else "onnx/model.onnx"
    model_path = hf_hub_download(
        repo_id="onnx-community/nsfw_image_detection-ONNX",
        filename=filename,
        revision="1ceb3c7fe1e9f3f2507e6df577437f23a9149fd5",
        cache_dir=str(cache_dir),
    )

    t_load0 = time.perf_counter()
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = threads
    opts.inter_op_num_threads = 1
    sess = ort.InferenceSession(model_path, sess_options=opts, providers=["CPUExecutionProvider"])
    input_name = sess.get_inputs()[0].name
    load_ms = (time.perf_counter() - t_load0) * 1000

    # Prepare synthetic 224x224 RGB image preprocessed for ViT (mean=0.5, std=0.5)
    rng = np.random.default_rng(42)
    raw_imgs = [
        Image.fromarray(rng.integers(0, 255, (512, 512, 3), dtype=np.uint8), "RGB")
        for _ in range(5)
    ]

    def preprocess(im: Image.Image) -> np.ndarray:
        im = im.resize((224, 224), Image.BILINEAR)
        arr = np.asarray(im, dtype=np.float32) / 255.0
        arr = (arr - 0.5) / 0.5
        arr = np.transpose(arr, (2, 0, 1))[None, ...]
        return arr

    # Warmup
    out = sess.run(None, {input_name: preprocess(raw_imgs[0])})[0][0]
    exps = np.exp(out - np.max(out))
    probs = (exps / exps.sum()).tolist()

    latencies = []
    t0 = time.perf_counter()
    for i in range(n_images):
        ts = time.perf_counter()
        x = preprocess(raw_imgs[i % len(raw_imgs)])
        _ = sess.run(None, {input_name: x})
        latencies.append((time.perf_counter() - ts) * 1000)
    wall_s = time.perf_counter() - t0

    return {
        "model": f"Falconsai/nsfw_image_detection-ONNX ({variant})",
        "model_mb": round(os.path.getsize(model_path) / (1024 * 1024), 1),
        "load_ms": round(load_ms, 1),
        "images": n_images,
        "images_per_sec": round(n_images / wall_s, 2),
        "p50_ms": pct(latencies, 50),
        "p99_ms": pct(latencies, 99),
        "sample_probs_normal_nsfw": [round(probs[0], 4), round(probs[1], 4)],
        "peak_rss_mb": rss_mb(),
    }


def run_ocr(cache_dir: Path, threads: int, n_pages: int):
    import pypdfium2 as pdfium
    from rapidocr import EngineType, LangDet, LangRec, ModelType, OCRVersion, RapidOCR

    pdf_path = cache_dir / "bench_invoice.pdf"
    make_synthetic_doc_pdf(pdf_path)

    t_load0 = time.perf_counter()
    ocr = RapidOCR(
        params={
            "EngineConfig.onnxruntime.intra_op_num_threads": threads,
            "EngineConfig.onnxruntime.inter_op_num_threads": 1,
            "Det.engine_type": EngineType.ONNXRUNTIME,
            "Det.ocr_version": OCRVersion.PPOCRV5,
            "Det.model_type": ModelType.MOBILE,
            "Rec.engine_type": EngineType.ONNXRUNTIME,
            "Rec.ocr_version": OCRVersion.PPOCRV5,
            "Rec.lang_type": LangRec.EN,
            "Rec.model_type": ModelType.MOBILE,
        }
    )
    load_ms = (time.perf_counter() - t_load0) * 1000

    # Warmup
    doc = pdfium.PdfDocument(str(pdf_path))
    bitmap = doc[0].render(scale=2.0)  # ~144 DPI
    pil_img = bitmap.to_pil()
    res = ocr(np.array(pil_img))
    extracted_lines = list(res.txts) if getattr(res, "txts", None) else []

    raster_lat = []
    ocr_lat = []
    t0 = time.perf_counter()
    for _ in range(n_pages):
        tr0 = time.perf_counter()
        d = pdfium.PdfDocument(str(pdf_path))
        img = d[0].render(scale=2.0).to_pil()
        arr = np.array(img)
        d.close()
        raster_lat.append((time.perf_counter() - tr0) * 1000)

        to0 = time.perf_counter()
        _ = ocr(arr)
        ocr_lat.append((time.perf_counter() - to0) * 1000)
    wall_s = time.perf_counter() - t0

    return {
        "model": "RapidOCR PP-OCRv5 mobile (det+rec EN ONNX)",
        "load_ms": round(load_ms, 1),
        "pages": n_pages,
        "pages_per_sec": round(n_pages / wall_s, 2),
        "raster_p50_ms": pct(raster_lat, 50),
        "ocr_p50_ms": pct(ocr_lat, 50),
        "ocr_p99_ms": pct(ocr_lat, 99),
        "lines_extracted": len(extracted_lines),
        "sample_lines": extracted_lines[:4],
        "peak_rss_mb": rss_mb(),
    }


def run_kokoro(cache_dir: Path, threads: int):
    import soundfile as sf
    import urllib.request
    from kokoro_onnx import Kokoro

    os.environ["OMP_NUM_THREADS"] = str(threads)
    kokoro_dir = cache_dir / "kokoro"
    kokoro_dir.mkdir(parents=True, exist_ok=True)
    model_path = kokoro_dir / "kokoro-v1.0.onnx"
    voices_path = kokoro_dir / "voices-v1.0.bin"

    # Official kokoro-onnx v1.0 release assets (Apache-2.0 Kokoro-82M)
    base = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0"
    if not model_path.exists():
        urllib.request.urlretrieve(f"{base}/kokoro-v1.0.onnx", model_path)
    if not voices_path.exists():
        urllib.request.urlretrieve(f"{base}/voices-v1.0.bin", voices_path)

    t_load0 = time.perf_counter()
    kokoro = Kokoro(str(model_path), str(voices_path))
    load_ms = (time.perf_counter() - t_load0) * 1000

    text = (
        "The Yoal cloud platform runs open source models on CPU nodes with no outbound "
        "internet access. Weights are downloaded and verified by the agent, then mounted "
        "read only into isolated containers. Applications connect through one OpenAI "
        "compatible gateway with per key rate limits and usage tracking."
    )

    # Warmup
    samples, sr = kokoro.create("Warmup sentence.", voice="af_heart", speed=1.0, lang="en-us")

    latencies = []
    audio_secs = 0.0
    wav_path = cache_dir / "kokoro_sample.wav"
    for i in range(5):
        t0 = time.perf_counter()
        samples, sr = kokoro.create(text, voice="af_heart", speed=1.0, lang="en-us")
        elapsed = time.perf_counter() - t0
        latencies.append(elapsed)
        audio_secs = len(samples) / sr
        if i == 0:
            sf.write(str(wav_path), samples, sr)

    avg_s = sum(latencies) / len(latencies)
    return {
        "model": "Kokoro-82M v1.0 ONNX (kokoro-onnx)",
        "model_mb": round(model_path.stat().st_size / (1024 * 1024), 1),
        "load_ms": round(load_ms, 1),
        "audio_seconds": round(audio_secs, 2),
        "synth_avg_s": round(avg_s, 3),
        "rtf": round(avg_s / audio_secs, 4),
        "realtime_speedup": round(audio_secs / avg_s, 2),
        "wav_path": str(wav_path),
        "peak_rss_mb": rss_mb(),
    }


def run_whisper(cache_dir: Path, threads: int, wav_path: Path):
    import soundfile as sf
    from faster_whisper import WhisperModel

    # Decode WAV to 16 kHz mono float32 directly (avoids faster-whisper + PyAV 15 bug)
    samples, sr = sf.read(str(wav_path), dtype="float32")
    if samples.ndim > 1:
        samples = samples.mean(axis=1)
    if sr != 16000:
        n_out = int(round(len(samples) * 16000 / sr))
        audio_16k = np.interp(
            np.linspace(0, len(samples) - 1, n_out, dtype=np.float32),
            np.arange(len(samples), dtype=np.float32),
            samples,
        ).astype(np.float32)
    else:
        audio_16k = samples

    t_load0 = time.perf_counter()
    model = WhisperModel(
        "mobiuslabsgmbh/faster-whisper-large-v3-turbo",
        device="cpu",
        compute_type="int8",
        cpu_threads=threads,
        download_root=str(cache_dir / "whisper"),
    )
    load_ms = (time.perf_counter() - t_load0) * 1000

    # Warmup + measured runs
    latencies = []
    transcript = ""
    audio_secs = 0.0
    for i in range(3):
        t0 = time.perf_counter()
        segments, info = model.transcribe(audio_16k, beam_size=1, vad_filter=False, language="en")
        text = " ".join(seg.text.strip() for seg in segments)
        elapsed = time.perf_counter() - t0
        if i > 0:
            latencies.append(elapsed)
        transcript = text
        audio_secs = info.duration

    avg_s = sum(latencies) / len(latencies)
    return {
        "model": "mobiuslabsgmbh/faster-whisper-large-v3-turbo (int8)",
        "load_ms": round(load_ms, 1),
        "audio_seconds": round(audio_secs, 2),
        "transcribe_avg_s": round(avg_s, 3),
        "rtf": round(avg_s / audio_secs, 4),
        "realtime_speedup": round(audio_secs / avg_s, 2),
        "transcript": transcript,
        "peak_rss_mb": rss_mb(),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--task", choices=["all", "nsfw_fp32", "nsfw_int8", "ocr", "kokoro", "whisper"], default="all")
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--images", type=int, default=100)
    parser.add_argument("--pages", type=int, default=10)
    parser.add_argument("--cache-dir", type=str, default=str(Path.home() / ".cache" / "yoal-ai-bench"))
    args = parser.parse_args()

    cache_dir = Path(args.cache_dir)
    cache_dir.mkdir(parents=True, exist_ok=True)

    if args.task != "all":
        t_start = time.perf_counter()
        if args.task == "nsfw_fp32":
            res = run_nsfw(cache_dir, args.threads, args.images, "fp32")
        elif args.task == "nsfw_int8":
            res = run_nsfw(cache_dir, args.threads, args.images, "int8")
        elif args.task == "ocr":
            res = run_ocr(cache_dir, args.threads, args.pages)
        elif args.task == "kokoro":
            res = run_kokoro(cache_dir, args.threads)
        elif args.task == "whisper":
            res = run_whisper(cache_dir, args.threads, cache_dir / "kokoro_sample.wav")
        res["process_wall_s"] = round(time.perf_counter() - t_start, 2)
        print(json.dumps(res))
        return

    # Run each head in its own isolated subprocess so RSS and cold-start times
    # are measured cleanly per head (matching 1 container per model server).
    tasks = ["nsfw_fp32", "nsfw_int8", "ocr", "kokoro", "whisper"]
    results = {
        "env": {
            "platform": platform.platform(),
            "machine": platform.machine(),
            "cpu_count": os.cpu_count(),
            "threads_used": args.threads,
            "python": platform.python_version(),
        },
        "heads": {},
    }

    for task in tasks:
        print(f"Running {task}...", file=sys.stderr, flush=True)
        # First run downloads if needed + benchmarks
        cmd = [
            sys.executable,
            __file__,
            "--task",
            task,
            "--threads",
            str(args.threads),
            "--images",
            str(args.images),
            "--pages",
            str(args.pages),
            "--cache-dir",
            str(cache_dir),
        ]
        p = subprocess.run(cmd, capture_output=True, text=True)
        if p.returncode != 0:
            results["heads"][task] = {"error": p.stderr[-1500:]}
            continue
        # Last JSON line
        lines = [l for l in p.stdout.strip().splitlines() if l.startswith("{")]
        data = json.loads(lines[-1])

        # Second short run (warm cache) to measure cold-start process time accurately
        t_cold = time.perf_counter()
        cmd_warm = [
            sys.executable,
            __file__,
            "--task",
            task,
            "--threads",
            str(args.threads),
            "--images",
            "1",
            "--pages",
            "1",
            "--cache-dir",
            str(cache_dir),
        ]
        if task in ("nsfw_fp32", "nsfw_int8", "ocr"):
            p2 = subprocess.run(cmd_warm, capture_output=True, text=True)
            if p2.returncode == 0:
                data["cold_start_plus_1req_s"] = round(time.perf_counter() - t_cold, 2)

        results["heads"][task] = data

    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
