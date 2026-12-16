#!/usr/bin/env bash
# Exercise both installed interfaces without an account or provider connection.
set -eu
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cat >"$work/agy" <<'AGY'
#!/usr/bin/env bash
set -eu
[[ "$AGY_CLI_DISABLE_AUTO_UPDATE" == true ]]
[[ "$*" == *"--mode plan"* && "$*" == *"--output-format stream-json"* ]]
[[ "${!#}" == '--print=hello world' ]]
echo '{"event":"result","result":{"status":"SUCCESS","conversation_id":"conv-91"}}'
trap 'exit 143' TERM
sleep 5
exit 1
AGY
chmod +x "$work/agy"
export PATH="$work:$PATH"
for launcher in js/bin/start-agent.mjs rust/target/debug/start-agent; do
  command=("$launcher")
  if [[ $launcher == *.mjs ]]; then command=(node "$launcher"); fi
  "${command[@]}" --tool antigravity --working-directory "$work" --prompt 'hello world' --plan-only --json --close-timeout-ms 0
  echo "$launcher passed"
done
