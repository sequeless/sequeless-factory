#!/usr/bin/env bash
# Smoke test for infra/gcp/factory-gcp (GCP-1-A1). Never calls the real gcloud.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="$here/../factory-gcp"
fail=0
ok()  { echo "ok   - $1"; }
bad() { echo "FAIL - $1"; fail=1; }

# Stub gcloud: any call is a failure of this test.
stubdir="$(mktemp -d)"
trap 'rm -rf "$stubdir"' EXIT
calls="$stubdir/calls"
cat >"$stubdir/gcloud" <<STUB
#!/usr/bin/env bash
echo "\$*" >>"$calls"
exit 99
STUB
chmod +x "$stubdir/gcloud"
export PATH="$stubdir:$PATH"

if [[ -f "$script" && -x "$script" ]]; then
  ok "factory-gcp exists and is executable"
else
  bad "factory-gcp exists and is executable ($script)"
  echo "smoke: FAILED"
  exit 1
fi

if bash -n "$script"; then ok "bash -n syntax check"; else bad "bash -n syntax check"; fi

help_out="$("$script" --help 2>&1)"; help_rc=$?
[[ $help_rc -eq 0 ]] && ok "--help exits 0" || bad "--help exits 0 (got $help_rc)"
for sub in up status deploy stop resume; do
  if grep -Eqw -- "$sub" <<<"$help_out"; then ok "--help lists $sub"; else bad "--help lists $sub"; fi
done

"$script" bogus-subcommand >/dev/null 2>&1; rc=$?
if [[ $rc -ne 0 && $rc -ne 126 && $rc -ne 127 ]]; then
  ok "unknown subcommand exits non-zero ($rc)"
else
  bad "unknown subcommand exits non-zero (got $rc)"
fi

if [[ -e "$calls" ]]; then bad "gcloud was called: $(cat "$calls")"; else ok "gcloud never called"; fi

if [[ $fail -eq 0 ]]; then echo "smoke: PASSED"; else echo "smoke: FAILED"; fi
exit $fail
