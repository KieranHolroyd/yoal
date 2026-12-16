FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HF_HUB_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1 \
    YOAL_PORT=8000
# No YOAL_CPU_THREADS here (D469): the platform sets it from the server's CPU claim, and
# otherwise entrypoint.sh derives it from the container's CPU quota (cpu-threads.sh), else 4.

RUN apt-get update && apt-get install -y --no-install-recommends \
      espeak-ng \
      libsndfile1 \
      libgl1 \
      libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY server.py entrypoint.sh cpu-threads.sh ./
RUN chmod 0755 entrypoint.sh cpu-threads.sh

USER 65532:65532
EXPOSE 8000
ENTRYPOINT ["/app/entrypoint.sh"]
