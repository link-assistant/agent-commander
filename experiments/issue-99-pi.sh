#!/usr/bin/env bash
# Linux PTY smoke check for both start-agent CLIs after cargo build.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd "$work"
cat > pi <<'PI'
#!/usr/bin/env bash
set -eu
[ "$*" = '--provider agent_commander_gateway --model vendor/model' ]
[ -t 0 ] && [ -t 1 ] && [ -t 2 ] || exit 1
[ -f "$PI_CODING_AGENT_DIR/models.json" ]
echo "$PI_CODING_AGENT_DIR" > directory
read -r line
[ "$line" = hi ]
echo interactive-ok
PI
chmod 700 pi
export ROUTER_TOKEN=synthetic-secret
for cli in "node $root/js/bin/start-agent.mjs" "$root/rust/target/debug/start-agent"; do
  echo hi | script -qec "$cli --tool pi --working-directory . --tool-executable ./pi --model vendor/model --gateway-router https://router.example --gateway-token-env ROUTER_TOKEN" /dev/null > transcript
  grep interactive-ok transcript
  test ! -e "$(cat directory)"
done
