#!/usr/bin/env bash
# Exercise the same config and commit scanner as CI. With no image, use local Gitleaks.
set -euo pipefail

root=$(git rev-parse --show-toplevel)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp "$root/.gitleaks.toml" "$tmp"
cd "$tmp"
git init -q -b main
id=12345678-1234-1234-1234-123456789abc
session=dev/log/issues/105/pulls/106/sessions/$id
mkdir -p "$session"
sha=$(printf 'synthetic session data' | git hash-object --stdin)
# An embedded keyword in one record must not turn unrelated hashes into tokens.
printf 'embeddedSgP_fragment\nrevision = "%s"\n' "$sha" > "$session/codex-$id.jsonl"
printf 'Sourcegraph documentation\nrevision = "%s"\n' "$sha" > "$session/solve.log"
cp "$session/solve.log" "$session/other.jsonl"
printf 'example = "sgp_%s"\nSOURCEGRAPH_TOKEN="%s"\n' "$sha" "$sha" >> "$session/solve.log"
printf '{"revision":"%s","sourcegraph_access_token":"%s"}\n' "$sha" "$sha" >> "$session/codex-$id.jsonl"
printf 'ghp_%s\n' "${sha:0:36}" >> "$session/codex-$id.jsonl"
# Exercise Cargo cache output as raw workflow logs and as recorded session text.
cache="macOS-ARM64-cargo-"
digest=$(printf 'Cargo.lock fixture' | sha256sum | cut -d' ' -f1)
logs=dev/log/issues/105/pulls/106/ci-logs
mkdir -p "$logs"
printf 'key: %s%s\nrestore-keys: %s\n' "$cache" "$digest" "$cache" > "$logs/123.log"
jq -Rsc '{log: .}' "$logs/123.log" >> "$session/codex-$id.jsonl"
printf 'key: %s%s\n' "$cache" "$sha" >> "$session/solve.log"
printf 'key: %s%s\n' "$cache" "$digest" >> "$session/other.jsonl"
git add -f dev
git -c user.name=Test -c user.email=test@example.invalid -c commit.gpgSign=false commit -qm fixtures

scanner=(gitleaks)
if [[ $# -gt 0 ]]; then
  scanner=(docker run --rm --network none --user "$(id -u):$(id -g)"
    --volume "$PWD:/repo:ro" --workdir /repo "$1")
fi
status=0
"${scanner[@]}" git --config .gitleaks.toml --redact --no-banner --log-level=error \
  --report-format=json --report-path=- . > report.json || status=$?
if [[ $status -ne 1 ]]; then
  echo "Expected Gitleaks to detect synthetic credentials, got status $status" >&2
  exit 1
fi
if ! jq -e --arg path "$session" --arg id "$id" '
  (map([.File, .StartLine, .RuleID]) | sort) == [
    [$path + "/codex-" + $id + ".jsonl", 3, "sourcegraph-legacy-session-token"],
    [$path + "/codex-" + $id + ".jsonl", 4, "github-pat"],
    [$path + "/other.jsonl", 2, "sourcegraph-access-token"],
    [$path + "/other.jsonl", 3, "generic-api-key"],
    [$path + "/solve.log", 3, "sourcegraph-access-token"],
    [$path + "/solve.log", 4, "sourcegraph-legacy-session-token"],
    [$path + "/solve.log", 5, "generic-api-key"]
  ]
' report.json >/dev/null; then
  jq -c '.[] | {File, StartLine, RuleID}' report.json >&2
  exit 1
fi
echo "Verified session hashes, cache keys, prefixed and legacy tokens, unrelated rules and files."
