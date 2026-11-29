#!/bin/bash
# Manual stand-in for the trailing-whitespace and end-of-file-fixer
# pre-commit hooks: checks the files changed against origin/main.
status=0
for f in $( (git diff --name-only --diff-filter=d origin/main; git diff --name-only --diff-filter=d; git ls-files --others --exclude-standard) | sort -u); do
  [ -f "$f" ] || continue
  if grep -nI '[[:space:]]$' "$f" >/dev/null; then echo "trailing whitespace: $f"; grep -nI '[[:space:]]$' "$f" | head -3; status=1; fi
  if [ -s "$f" ] && [ "$(tail -c1 "$f" | od -An -tx1 | tr -d " ")" != "0a" ]; then echo "no final newline: $f"; status=1; fi
done
exit $status
