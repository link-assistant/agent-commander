#!/usr/bin/env bash
# Run from rust/ after the credential preflight. Never put the token in argv.
set -euo pipefail
: "${CARGO_REGISTRY_TOKEN:?Configure crates.io trusted publishing or a publish token}"
name=$(sed -n 's/^name = "\(.*\)"$/\1/p' Cargo.toml | sed -n '1p')
version=$(sed -n 's/^version = "\(.*\)"$/\1/p' Cargo.toml | sed -n '1p')
log=$(mktemp)
trap 'rm -f "$log"' EXIT

if cargo publish --locked 2>&1 | tee "$log"; then
  echo "Checking public archive for $name@$version"
elif grep -Fi "$version" "$log" | grep -Ei 'already (uploaded|exists)' > /dev/null; then
  # A rerun can arrive before the registry is readable. Both workflows
  # verify the exact version and checksum before creating a GitHub release.
  echo "Possible duplicate $name@$version. Checking the public archive."
else
  echo "::error::Publication of $name@$version failed"
  exit 1
fi
