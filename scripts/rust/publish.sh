#!/usr/bin/env bash
# Run from rust/ after the credential preflight. Never put the token in argv.
set -euo pipefail
: "${CARGO_REGISTRY_TOKEN:?Configure crates.io trusted publishing or a publish token}"
name=$(sed -n 's/^name = "\(.*\)"$/\1/p' Cargo.toml | sed -n '1p')
version=$(sed -n 's/^version = "\(.*\)"$/\1/p' Cargo.toml | sed -n '1p')
log=$(mktemp)
trap 'rm -f "$log"' EXIT

if cargo publish --locked 2>&1 | tee "$log"; then
  echo "publish_result=success" >> "$GITHUB_OUTPUT"
elif grep -Eq 'already (uploaded|exists)' "$log"; then
  # A retry can arrive after the upload but before the GitHub Release.
  curl --fail --silent --show-error --output /dev/null --user-agent agent-commander-release-check \
    "https://crates.io/api/v1/crates/$name/$version"
  echo "publish_result=already_exists" >> "$GITHUB_OUTPUT"
else
  echo "::error::Publication of $name@$version failed"
  exit 1
fi
