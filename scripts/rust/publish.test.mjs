import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("publish uses the environment, preserves errors and verifies duplicates", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "publish-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const output = join(cwd, "output");
  writeFileSync(
    join(cwd, "Cargo.toml"),
    'name = "fixture"\nversion = "0.15.0"\n',
  );
  writeFileSync(
    join(cwd, "cargo"),
    `#!/bin/sh
[ "$*" = "publish --locked" ] && [ "$CARGO_REGISTRY_TOKEN" = "mock" ] || exit 2
echo "$RESPONSE"
exit "$STATUS"
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(cwd, "curl"),
    `#!/bin/sh
case "$*" in
  *https://crates.io/api/v1/crates/fixture/0.15.0) exit "$VERIFY" ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o755 },
  );
  function publish(STATUS, RESPONSE, VERIFY = 0) {
    writeFileSync(output, "");
    const result = spawnSync(
      "bash",
      [fileURLToPath(new URL("./publish.sh", import.meta.url))],
      {
        cwd,
        env: {
          PATH: cwd + ":/usr/bin:/bin",
          GITHUB_OUTPUT: output,
          CARGO_REGISTRY_TOKEN: "mock",
          STATUS,
          RESPONSE,
          VERIFY,
        },
      },
    );
    return [result.status, readFileSync(output, "utf8").trim()];
  }
  assert.deepEqual(publish(0, ""), [0, "publish_result=success"]);
  assert.deepEqual(publish(1, "denied"), [1, ""]);
  assert.deepEqual(publish(1, "already uploaded", 1), [1, ""]);
  assert.deepEqual(publish(1, "already exists"), [
    0,
    "publish_result=already_exists",
  ]);
});
