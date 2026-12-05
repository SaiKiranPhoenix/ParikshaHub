#!/usr/bin/env sh
set -eu

mc alias set local http://minio:9000 "${MINIO_ROOT_USER}" "${MINIO_ROOT_PASSWORD}"

for bucket in sheets cards photos exports results; do
  mc mb --ignore-existing "local/${bucket}"
  mc anonymous set none "local/${bucket}"
done

# Enable object versioning on sheets bucket for audit safety
mc version enable local/sheets
echo "MinIO buckets initialized cleanly."
