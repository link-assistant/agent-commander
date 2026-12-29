import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseFragment } from "./release-fragments.mjs";

for (const [lang, dir, key, manifest, source] of [
  [
    "js",
    "js/.changeset",
    "'agent-commander'",
    "js/package.json",
    "js/index.js",
  ],
  ["rust", "rust/changelog.d", "bump", "rust/Cargo.toml", "rust/src/lib.rs"],
]) {
  const valid = "---\n" + key + ": minor\n---\nRelease notes\n";
  test(lang + " requires complete release notes", () => {
    assert.equal(
      parseFragment(lang, valid.replaceAll("\n", "\r\n")).type,
      "minor",
    );
    for (const invalid of [
      "",
      valid.replace(key, "other"),
      valid.replace("minor", "minority"),
      valid.replace("Release notes", "  "),
      valid.slice(4),
    ]) {
      assert.throws(() => parseFragment(lang, invalid), /frontmatter/);
    }
  });

  test(
    lang + " checks the merge diff, pending notes and manual version changes",
    (t) => {
      const cwd = mkdtempSync(join(tmpdir(), "fragments-"));
      t.after(() => rmSync(cwd, { recursive: true, force: true }));
      const git = (...args) =>
        execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
      const write = (path, text) => writeFileSync(join(cwd, path), text);
      const setVersion = (v) =>
        write(
          manifest,
          lang === "js"
            ? JSON.stringify({ version: v })
            : '[package]\nversion = "' + v + '"\n',
        );
      const commit = () => {
        git("add", ".");
        git(
          "-c",
          "user.name=test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "-qm",
          "fixture",
        );
      };
      git("init", "-q", "-b", "main");
      mkdirSync(join(cwd, dir), { recursive: true });
      mkdirSync(join(cwd, "rust/src"), { recursive: true });
      setVersion("1.0.0");
      write(dir + "/stale.md", valid);
      commit();
      const base = git("rev-parse", "HEAD");
      const validate = (expected, compare = base) => {
        const result = spawnSync(
          process.execPath,
          [
            fileURLToPath(new URL("./release-fragments.mjs", import.meta.url)),
            lang,
          ],
          {
            cwd,
            env: { ...process.env, COMPARE_BASE: compare },
            encoding: "utf8",
          },
        );
        assert.equal(result.status, expected ? 1 : 0, result.stderr);
        if (expected) assert.match(result.stderr, expected);
      };
      validate(/comparison commit/, "");
      write(dir + "/README.md", "docs");
      write(source, "code");
      commit();
      validate(/Add a release note/);
      write(dir + "/new.md", "invalid");
      commit();
      validate(/frontmatter/);
      write(dir + "/new.md", valid);
      commit();
      validate();
      setVersion("1.0.1");
      commit();
      validate(/version bumps/);
    },
  );
}

test("generated JS fragments are formatted and changeset-only PRs run Prettier", () => {
  const workflow = readFileSync(
    new URL("../../.github/workflows/js.yml", import.meta.url),
    "utf8",
  );
  const lint = workflow.split("  js-lint:")[1].split("  js-package-docs:")[0];
  assert.match(
    lint,
    /^ +needs\.detect-changes\.outputs\.js-release-changed == 'true'\s*$/m,
  );
  assert.match(lint, /npm run format:check/);
  const manual = workflow
    .split("  changeset-pr:")[1]
    .split("      - name: Create Pull Request")[0];
  assert.match(manual, /npm ci --ignore-scripts/);
  assert.match(
    manual,
    /node_modules\/\.bin\/prettier --write "\$FRAGMENT_FILE"/,
  );
});
