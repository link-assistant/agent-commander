import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("publish uses the environment, preserves errors and forwards duplicates to verification", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "publish-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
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
  function publish(STATUS, RESPONSE) {
    const result = spawnSync(
      "bash",
      [fileURLToPath(new URL("./publish.sh", import.meta.url))],
      {
        cwd,
        env: {
          PATH: cwd + ":/usr/bin:/bin",
          CARGO_REGISTRY_TOKEN: "mock",
          STATUS,
          RESPONSE,
        },
      },
    );
    return result.status;
  }
  assert.equal(publish(0, ""), 0);
  assert.equal(publish(1, "denied"), 1);
  assert.equal(publish(1, "temporary directory already exists"), 1);
  assert.equal(publish(1, "version 0.15.0 already uploaded"), 0);
  assert.equal(publish(1, "crate fixture@0.15.0 already exists"), 0);
});
