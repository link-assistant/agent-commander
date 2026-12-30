#!/bin/sh
# Run from the repository root with paths to unsupported Node binaries.
# Example: sh experiments/issue-146-node.sh /opt/node12/bin/node /opt/node20/bin/node
set -eu
[ "$#" -gt 0 ] || exit 2
minimum=$(node -p "require('./js/package.json').engines.node")
for runtime do
  found=$("$runtime" -v)
  for command in js/bin/*.mjs; do
    status=0
    output=$("$runtime" "$command" --help 2>&1) || status=$?
    if [ "$status" -ne 1 ] || [ "$output" != "agent-commander requires Node $minimum (found $found). Please upgrade Node." ]; then
      printf '%s on %s exited %s\n%s\n' "$command" "$found" "$status" "$output" >&2
      exit 1
    fi
  done
  printf 'All entry points reported the engine requirement on %s\n' "$found"
done
