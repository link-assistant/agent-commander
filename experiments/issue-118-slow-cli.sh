#!/usr/bin/env bash
# Reproduce the cold-start cost of a loaded CI worker without consuming CPU.
set -euo pipefail
cd "$(dirname "$0")/../js"
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
export REAL_NODE PROBES
PROBES="$fixture/probes"
REAL_NODE=$(command -v node)
cat > "$fixture/node" <<'SH'
#!/usr/bin/env bash
if [[ "$1" == */start-agent.mjs && "$2" == --show-config ]]; then
  echo launch >> "$PROBES"
  sleep 0.9
fi
exec "$REAL_NODE" "$@"
SH
chmod +x "$fixture/node"
# Keep Bun's original 5s limit even when the CI budget changes.
CLI_TEST_DEBUG=1 PATH="$fixture:$PATH" bun test --timeout 5000 test/config.test.mjs -t 'discovery honors'
# Bun can succeed with a filter that ran no tests.
if [[ ! -f "$PROBES" ]] || (( $(wc -l < "$PROBES") < 6 )); then
  echo 'Expected all six discovery CLI invocations' >&2
  exit 1
fi
