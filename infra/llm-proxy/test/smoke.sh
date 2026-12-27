#!/usr/bin/env bash
# Smoke test for HOME-1. Static checks only; no network, no containers started.
set -euo pipefail

dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
compose="$dir/docker-compose.yml"
example="$dir/.env.example"
fail=0

check() { # check <description> <command...>
  local d="$1"; shift
  if "$@" >/dev/null 2>&1; then echo "ok   $d"; else echo "FAIL $d"; fail=1; fi
}

check "docker-compose.yml exists" test -f "$compose"

if [[ -f "$compose" ]]; then
  check "service llm-proxy present" grep -Eq '^[[:space:]]+llm-proxy:[[:space:]]*$' "$compose"
  check "service forwarder present" grep -Eq '^[[:space:]]+forwarder:[[:space:]]*$' "$compose"
  check "llm-proxy carries tag:llm-proxy" grep -q 'tag:llm-proxy' "$compose"
else
  echo "FAIL services present (no compose file)"
  echo "FAIL tag:llm-proxy (no compose file)"
  fail=1
fi

check ".env.example exists" test -f "$example"
check ".env.example contains TS_AUTHKEY=" grep -q '^TS_AUTHKEY=' "$example"

if command -v docker >/dev/null 2>&1 && [[ -f "$compose" ]]; then
  # --env-file avoids needing a real .env; the example is enough for validation.
  check "docker compose config -q" docker compose -f "$compose" --env-file "$example" config -q
else
  echo "skip docker compose config -q (docker not available or no compose file)"
fi

exit "$fail"
