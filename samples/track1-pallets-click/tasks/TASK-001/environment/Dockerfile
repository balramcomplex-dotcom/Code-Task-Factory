FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends git patch less && rm -rf /var/lib/apt/lists/*
WORKDIR /workspace
RUN git init /workspace && git -C /workspace remote add origin https://github.com/pallets/click.git && git -C /workspace fetch --depth 1 origin 08b803cf32ceb2ae6a772c62d5da42757a897d44 && git -C /workspace checkout FETCH_HEAD
RUN if [ -f requirements.txt ]; then (pip install --no-cache-dir -r requirements.txt || true); fi && pip install --no-cache-dir pytest && (pip install --no-cache-dir -e . || true)
ENV PYTHONDONTWRITEBYTECODE=1
