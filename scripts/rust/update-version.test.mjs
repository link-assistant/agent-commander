import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isVersionPublished, maxPublishedVersion } from "./release-registry.mjs";
import { updateCargoToml } from "./update-version.mjs";

test("Cargo resolves the new release version before the lockfile is staged", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "release-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(
    join(cwd, "Cargo.toml"),
    '[package]\nname = "fixture"\nversion = "0.14.0"\nedition = "2021"\n[lib]\npath = "lib.rs"\n',
  );
  writeFileSync(join(cwd, "lib.rs"), "");
  writeFileSync(
    join(cwd, "Cargo.lock"),
    'version = 4\n[[package]]\nname = "fixture"\nversion = "0.14.0"\n',
  );
  updateCargoToml("0.15.0", cwd);
  for (const file of ["Cargo.toml", "Cargo.lock"]) {
    assert.match(
      readFileSync(join(cwd, file), "utf8"),
      /^version = "0\.15\.0"$/m,
    );
  }
});

test("a prerelease cannot satisfy a stable publication check", () => {
  const versions = ["0.14.0", "0.15.0-rc.1"];
  assert.equal(isVersionPublished("0.15.0", versions), false);
  assert.equal(maxPublishedVersion(versions), "0.14.0");
});
