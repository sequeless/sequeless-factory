#!/usr/bin/env bash
# Smoke test for LOCAL-1. Static checks only; no network, no containers started.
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

# True if the given service block (from its header to the next service or top-level key) contains the text.
service_has() { # service_has <service> <fixed text>
  awk -v svc="  $1:" -v needle="$2" '
    /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { inblock = ($0 == svc) }
    /^[^[:space:]#]/                  { inblock = 0 }
    inblock && index($0, needle) > 0  { found = 1 }
    END { exit found ? 0 : 1 }
  ' "$compose"
}

# True if the given service block does not contain the text.
service_lacks() { # service_lacks <service> <fixed text>
  ! service_has "$1" "$2"
}

check "docker-compose.yml exists" test -f "$compose"

if [[ -f "$compose" ]]; then
  for s in factory egress; do
    check "service $s present" grep -Eq "^  $s:[[:space:]]*$" "$compose"
  done
  check "factory-runner-net is internal" runner_net_internal
  check "port 8088 is loopback only" grep -Eq '"127\.0\.0\.1:8088:8088"' "$compose"
  check "no webhook secret in the file" bash -c '! grep -qi "webhook" "$1"' _ "$compose"
  check "settings.local.json is mounted read-only" grep -Eq 'settings\.local\.json:/app/config/settings\.local\.json:ro' "$compose"
  check "bot token reaches only the factory service" service_has factory "github-token"
  check "docker.sock is mounted in the factory service" service_has factory "docker.sock"
  check "docker.sock is not mounted in the egress service" service_lacks egress "docker.sock"
  check "egress has no published port" service_lacks egress "    ports:"
else
  echo "FAIL services present (no compose file)"
  echo "FAIL loopback only (no compose file)"
  echo "FAIL no webhook secret (no compose file)"
  fail=1
fi

dockerfile="$(cd "$dir/../.." && pwd)/factory/Dockerfile"
check "factory/Dockerfile exists" test -f "$dockerfile"
if [[ -f "$dockerfile" ]]; then
  check "Dockerfile has a factory target" grep -Eq 'AS factory' "$dockerfile"
  check "Dockerfile has an egress target" grep -Eq 'AS egress' "$dockerfile"
  check "Dockerfile builds with tsc" grep -q 'tsc -p tsconfig.build.json' "$dockerfile"
fi

check "secrets and settings.local.json are git-ignored" grep -q '^settings.local.json$' "$dir/.gitignore"

if command -v docker >/dev/null 2>&1 && [[ -f "$compose" ]]; then
  check "docker compose config -q" docker compose -f "$compose" config -q
else
  echo "skip docker compose config -q (docker not available or no compose file)"
fi

exit "$fail"
