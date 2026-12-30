#!/usr/bin/env bash
# Exercise the release archive outside the checkout and its node_modules.
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
archive=$(npm pack ./js --ignore-scripts --silent --pack-destination "$work")
cd "$work"
export npm_config_allow_remote=none
npm install --ignore-scripts --no-fund --no-audit --prefix tools npm@12.2.3
npm12="$work/tools/node_modules/.bin/npm"
mkdir consumer
cd consumer
echo '{}' > package.json
test "$("$npm12" config get allow-remote)" = none
"$npm12" install --ignore-scripts --no-fund --no-audit "../$archive"
node_modules/.bin/monitor-agent --help
