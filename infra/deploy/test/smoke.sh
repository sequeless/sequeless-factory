#!/usr/bin/env bash
# Smoke test for DEPLOY-1. Static checks only; no network, no containers started.
set -euo pipefail

dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
compose="$dir/docker-compose.yml"
fail=0

check() { # check <description> <command...>
  local d="$1"; shift
  if "$@" >/dev/null 2>&1; then echo "ok   $d"; else echo "FAIL $d"; fail=1; fi
}

# True if the top-level network block of the file marks the network internal.
runner_net_internal() {
  awk '
    /^networks:[[:space:]]*$/ { top = 1; next }
    /^[^[:space:]#]/          { top = 0 }
    top && /^  factory-runner-net:[[:space:]]*$/ { innet = 1; next }
    top && innet && /^  [^[:space:]]/ { innet = 0 }
    top && innet && /^[[:space:]]+internal:[[:space:]]*true[[:space:]]*(#.*)?$/ { found = 1 }
    END { exit found ? 0 : 1 }
  ' "$compose"
}

check "docker-compose.yml exists" test -f "$compose"

if [[ -f "$compose" ]]; then
  for s in orchestrator page egress; do
    check "service $s present" grep -Eq "^  $s:[[:space:]]*$" "$compose"
  done
  check "factory-runner-net is internal" runner_net_internal
  check "no docker.sock in the file" bash -c '! grep -q "docker\.sock" "$1"' _ "$compose"
else
  echo "FAIL services present (no compose file)"
  echo "FAIL factory-runner-net is internal (no compose file)"
  echo "FAIL no docker.sock (no compose file)"
  fail=1
fi

if command -v docker >/dev/null 2>&1 && [[ -f "$compose" ]]; then
  check "docker compose config -q" docker compose -f "$compose" config -q
else
  echo "skip docker compose config -q (docker not available or no compose file)"
fi

exit "$fail"
