#!/usr/bin/env bash
set -euo pipefail

# One-shot migrator (INF-04): runs every service's SQL migrations in order before services start.
# Connects as each service's own least-privilege role so tables are owned by the service role.

PG_HOST="${PG_HOST:-postgres}"
PG_PORT="${PG_PORT:-5432}"

SERVICES=(
  "identity:${PG_PASSWORD_IDENTITY:-dev_pw_identity}"
  "registration:${PG_PASSWORD_REGISTRATION:-dev_pw_registration}"
  "payments:${PG_PASSWORD_PAYMENTS:-dev_pw_payments}"
  "allocation:${PG_PASSWORD_ALLOCATION:-dev_pw_allocation}"
  "admitcard:${PG_PASSWORD_ADMITCARD:-dev_pw_admitcard}"
  "scanning:${PG_PASSWORD_SCANNING:-dev_pw_scanning}"
  "attendance:${PG_PASSWORD_ATTENDANCE:-dev_pw_attendance}"
  "answerkey:${PG_PASSWORD_ANSWERKEY:-dev_pw_answerkey}"
  "scoring:${PG_PASSWORD_SCORING:-dev_pw_scoring}"
  "merit:${PG_PASSWORD_MERIT:-dev_pw_merit}"
  "results:${PG_PASSWORD_RESULTS:-dev_pw_results}"
  "notification:${PG_PASSWORD_NOTIFICATION:-dev_pw_notification}"
  "department:${PG_PASSWORD_DEPARTMENT:-dev_pw_department}"
  "query:${PG_PASSWORD_QUERY:-dev_pw_query}"
  "audit:${PG_PASSWORD_AUDIT:-dev_pw_audit}"
  "control:${PG_PASSWORD_CONTROL:-dev_pw_control}"
)

for entry in "${SERVICES[@]}"; do
  svc="${entry%%:*}"
  pw="${entry#*:}"
  db="parikshahub_${svc}"
  role="svc_${svc}"
  mig_dir="/services/parikshahub_${svc}_svc/migrations"

  export PGPASSWORD="${pw}"
  psql -v ON_ERROR_STOP=1 -h "${PG_HOST}" -p "${PG_PORT}" -U "${role}" -d "${db}" <<-EOSQL
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
EOSQL

  if [ ! -d "${mig_dir}" ]; then
    continue
  fi

  for file in $(ls -1 "${mig_dir}"/*.sql 2>/dev/null | sort); do
    fname="$(basename "${file}")"
    already="$(psql -tAc "SELECT 1 FROM schema_migrations WHERE filename = '${fname}'" -h "${PG_HOST}" -p "${PG_PORT}" -U "${role}" -d "${db}")"
    if [ "${already}" = "1" ]; then
      continue
    fi
    echo "[migrator] Applying ${db}/${fname} as ${role}..."
    {
      echo "BEGIN;"
      cat "${file}"
      echo ""
      echo "INSERT INTO schema_migrations (filename) VALUES ('${fname}');"
      echo "COMMIT;"
    } | psql -v ON_ERROR_STOP=1 -h "${PG_HOST}" -p "${PG_PORT}" -U "${role}" -d "${db}"
  done
done

echo "[migrator] All 16 service databases migrated cleanly."
