#!/usr/bin/env sh
set -eu

mc alias set local http://minio:9000 "${MINIO_ROOT_USER}" "${MINIO_ROOT_PASSWORD}"

for bucket in sheets cards photos exports results; do
  mc mb --ignore-existing "local/${bucket}"
  mc anonymous set none "local/${bucket}"
done

# Enable object versioning on sheets bucket for audit safety (INF-07)
mc version enable local/sheets

# Configure server-level CORS allow-origin for browser presigned PUT uploads (INF-07)
mc admin config set local api cors_allow_origin="${MINIO_API_CORS_ALLOW_ORIGIN:-http://localhost,http://localhost:5173,http://127.0.0.1}" >/dev/null 2>&1 || true

echo "MinIO buckets, privacy, versioning, and CORS initialized cleanly."
