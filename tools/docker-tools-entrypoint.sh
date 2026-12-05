#!/bin/sh
set -eu

cmd="${1:-test}"
shift || true

case "$cmd" in
  test)
    exec pnpm test "$@"
    ;;
  typecheck)
    exec pnpm typecheck "$@"
    ;;
  lint)
    exec pnpm lint "$@"
    ;;
  board)
    exec node /app/tools/board_progress/index.mjs "$@"
    ;;
  scenarios)
    exec node /app/tools/parikshahub_scenarios/dist/cli.js "$@"
    ;;
  loadtest)
    script="${1:-/app/tools/parikshahub_loadtest/result-lookup.js}"
    if [ "$#" -gt 0 ] && [ -f "$1" ]; then
      shift
    fi
    exec k6 run "$script" "$@"
    ;;
  ops)
    exec node /app/tools/ops/compose-ops.mjs "$@"
    ;;
  *)
    exec "$cmd" "$@"
    ;;
esac
