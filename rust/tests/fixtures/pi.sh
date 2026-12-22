#!/bin/bash
set -eu
[ "$*" = '--mode json --provider agent_commander_gateway --model vendor/model' ]
[ "$ROUTER_TOKEN" = synthetic-secret ]
[ "$(cat)" = hi ]
[ "$PI_CODING_AGENT_DIR" != "$PWD" ]
[ -n "$(find "$PI_CODING_AGENT_DIR" -prune -type d -perm 0700 -print)" ]
[ -n "$(find "$PI_CODING_AGENT_DIR/models.json" -type f -perm 0600 -print)" ]
if [ -r "/proc/$PPID/cmdline" ] && grep -q synthetic-secret "/proc/$PPID/cmdline"; then exit 8; fi
printf '%s' "$PI_CODING_AGENT_DIR" > directory
cp "$PI_CODING_AGENT_DIR/models.json" observed.json
echo '{"type":"session","id":"pi-session"}'
echo '{"type":"agent_start"}'
echo '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Hi"}}'
case "$SCENARIO" in
  retry) echo '{"type":"agent_end","willRetry":true}' ;;
  error) echo '{"type":"agent_end","messages":[{"role":"assistant","stopReason":"error"}]}' ;;
  success)
    echo '{"type":"agent_end","messages":[{"role":"assistant","stopReason":"stop"}],"willRetry":false}'
    echo '{"type":"agent_settled","aborted":false}' ;;
  exit) exit 7 ;;
esac
