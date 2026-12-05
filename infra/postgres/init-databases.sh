#!/usr/bin/env bash
set -euo pipefail

# Provision 16 isolated databases and least-privilege roles (1 DB + 1 role per stateful service).
# Gateway is stateless (no DB).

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

  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
    DO \$\$
    BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}') THEN
        CREATE ROLE ${role} LOGIN PASSWORD '${pw}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
      END IF;
    END
    \$\$;
    SELECT 'CREATE DATABASE ${db} OWNER ${role}'
    WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '${db}')\gexec
    REVOKE ALL ON DATABASE ${db} FROM PUBLIC;
    GRANT CONNECT, TEMP ON DATABASE ${db} TO ${role};
EOSQL

  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "${db}" <<-EOSQL
    REVOKE ALL ON SCHEMA public FROM PUBLIC;
    GRANT USAGE, CREATE ON SCHEMA public TO ${role};
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO ${role};
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO ${role};
EOSQL
done
