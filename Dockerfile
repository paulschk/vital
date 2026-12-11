FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    VITAL_DB=/data/vital.db

WORKDIR /app

RUN pip install --no-cache-dir "fastapi==0.115.*" "uvicorn[standard]==0.32.*" \
    "pywebpush>=2.0" "py-vapid>=1.9"

COPY app/ /app/

RUN mkdir -p /data

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/api/health',timeout=4).status==200 else 1)"

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers"]
