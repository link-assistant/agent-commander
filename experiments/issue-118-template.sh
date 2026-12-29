#!/usr/bin/env bash
# Simulate template PR merge commits without changing the source checkout.
set -euo pipefail
source_dir=${1:?Pass the checked-out JS template directory}
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
mkdir "$fixture/scripts"
cp "$source_dir"/scripts/{detect-code-changes,js-paths}.mjs "$fixture/scripts/"
cd "$fixture"
git init -q -b main
printf '{}\n' > package.json
git add .
commit() {
  git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -qm "$1"
}
commit base
for file in examples/universal-app/compat/temp-rimraf/index.cjs \
            docs/case-studies/issue-3/original-format-release-notes.mjs \
            tests/control.test.js; do
  git switch -qc "probe-${file##*/}" main
  mkdir -p "$(dirname "$file")"
  echo 'export const value = 1;' > "$file"
  git add "$file"
  commit input
  git switch -q main
  git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false merge -q --no-ff --no-edit -
  GITHUB_EVENT_NAME=pull_request GITHUB_OUTPUT='' node scripts/detect-code-changes.mjs
done
