#!/bin/sh
set -eu
printf '%s\n' "$@" > argv
printf '%s' "${AC_CONFIG_PROBE-}" > environment
if [ "$1" = exec ]; then
  cat > stdin
fi
printf '%s\n' '{"type":"result","subtype":"success","result":"ok"}'
