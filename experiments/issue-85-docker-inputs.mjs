/**
 * Verify the read-only staged-input mount with a real Docker container and a
 * local fake Claude executable. No model or network access inside the run.
 *
 * node experiments/issue-85-docker-inputs.mjs js/bin/start-agent.mjs
 * node experiments/issue-85-docker-inputs.mjs rust/target/debug/start-agent
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const workspace = mkdtempSync(join(tmpdir(), "commander-docker-inputs-"));
const executable = join(workspace, "fake-claude");
writeFileSync(join(workspace, "input.txt"), "portable text\n");
writeFileSync(join(workspace, "other.txt"), "excluded workspace file\n");
writeFileSync(
  executable,
  `#!/usr/local/bin/bash
set -eu
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "--add-dir" ]]; then input="$2"; shift; fi
  shift
done
[[ "$(cat "$input/input.txt")" == "portable text" ]]
[[ ! -e "$PWD/other.txt" && ! -e "$PWD/input.txt" ]]
if ( printf '%s' bad > "$input/new" ) 2>/dev/null; then exit 3; fi
[[ "$(cat)" == *"$input/input.txt"* ]]
printf '%s\\n' "Verified staged input, read-only bind, and absent host workspace"
`,
  { mode: 0o700 },
);

try {
  const output = execFileSync(
    resolve(process.argv[2] ?? "js/bin/start-agent.mjs"),
    [
      "--tool",
      "claude",
      "--working-directory",
      workspace,
      "--prompt",
      "review",
      "--read-only",
      "--input-file=input.txt",
      "--isolation",
      "docker",
      "--container-name",
      `commander-inputs-${process.pid}`,
      "--docker-image",
      "bash:5.2",
      "--docker-network",
      "none",
      "--attached",
      "--tool-executable",
      "/usr/local/bin/fake-claude",
      "--docker-arg=--volume",
      `--docker-arg=${executable}:/usr/local/bin/fake-claude:ro`,
    ],
    { encoding: "utf8" },
  );
  assert.match(
    output,
    /Verified staged input, read-only bind, and absent host workspace/,
  );
  assert.deepEqual(readdirSync(workspace).sort(), [
    "fake-claude",
    "input.txt",
    "other.txt",
  ]);
  console.log(output.trim());
} finally {
  rmSync(workspace, { recursive: true, force: true });
}
