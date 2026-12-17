FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    HF_HUB_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1

RUN apt-get update && apt-get install -y --no-install-recommends \
        libgomp1 \
        libgl1 \
        libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
# docling reaches torch through easyocr, and PyPI's linux/amd64 torch wheel pulls the CUDA
# runtime (several GB of nvidia-* packages) this CPU-only image never uses. Install the CPU build
# first: the requirements install then sees torch already satisfies its constraints and keeps it.
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch torchvision \
 && pip install --no-cache-dir -r requirements.txt

COPY server.py .

USER 65532:65532
EXPOSE 8000
ENTRYPOINT ["python", "/app/server.py"]
