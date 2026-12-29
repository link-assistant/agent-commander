import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { classify, lastGreenBase } from "./detect-code-changes.mjs";

test("package selection includes lockfiles, scripts, fixtures and unknown paths", () => {
  assert.equal(classify(["rust/Cargo.lock"])["rust-lockfile-changed"], true);
  assert.equal(classify(["rust/src/lib.rs"])["rust-lockfile-changed"], false);
  for (const path of [
    "rust/Cargo.lock",
    "rust/tests/fixtures/input-document.pdf",
    "scripts/rust/check-file-size.mjs",
  ]) {
    assert.equal(classify([path])["any-rust-code-changed"], true, path);
    assert.equal(classify([path])["any-js-code-changed"], false, path);
  }
  for (const path of ["js/package-lock.json", "js/deno.json", "package.json"]) {
    assert.equal(classify([path])["any-js-code-changed"], true, path);
    assert.equal(classify([path])["any-rust-code-changed"], false, path);
  }
  for (const path of [
    ".github/workflows/js.yml",
    "scripts/shared/github-api.mjs",
    "docs/case-studies/issue-57/data/cli-help/codex.version",
    "experiments/issue-79-docker.sh",
    "experiments/issue-85-docker-inputs.mjs",
    "Dockerfile",
    "examples/config/scenarios.json",
    "examples/connectors/echo.mjs",
    "experiments/connectors/server.mjs",
  ]) {
    assert.equal(classify([path])["shared-changed"], true, path);
  }
});

test("parity inputs and the cold-start reproducer select JS without scheduling Rust", () => {
  for (const path of [
    "dev/log/issues/95/pulls/96/data/model-catalog.json",
    "dev/log/issues/103/pulls/104/issue.json",
    "experiments/issue-118-slow-cli.sh",
  ]) {
    const plan = classify([path]);
    assert.equal(plan["any-js-code-changed"], true, path);
    assert.equal(plan["shared-changed"], false, path);
    assert.equal(plan["any-rust-code-changed"], false, path);
  }
});

test("placeholders and research notes select no package, while fragments select release validation", () => {
  assert.ok(
    Object.values(
      classify([
        ".gitkeep",
        "js/.gitkeep",
        "rust/tests/.gitkeep",
        "docs/notes.md",
        "dev/log/issues/118/pulls/119/issue.json",
        "docs/case-studies/issue-55/data/model-catalog.json",
        "experiments/probe.mjs",
      ]),
    ).every((value) => !value),
  );
  const plan = classify([
    "js/.changeset/release.md",
    "rust/changelog.d/release.md",
  ]);
  assert.equal(plan["js-release-changed"], true);
  assert.equal(plan["rust-release-changed"], true);
  assert.equal(plan["js-docs-changed"], false);
  assert.equal(plan["any-js-code-changed"], false);
  assert.equal(plan["any-rust-code-changed"], false);
  const docs = classify(["js/README.md", "rust/README.md"]);
  assert.equal(docs["js-docs-changed"], true);
  assert.equal(docs["rust-readme-changed"], true);
  assert.equal(docs["any-js-code-changed"], false);
  assert.equal(docs["any-rust-code-changed"], false);
});

test("a push widens past red, queued or unrelated revisions to its last green ancestor", () => {
  const runs = ["current", "unrelated", "green"].map((head_sha) => ({
    head_sha,
  }));
  const ancestor = (base, head) => head === "current" && base === "green";
  assert.equal(lastGreenBase("red", "current", runs, ancestor), "green");
  assert.equal(
    lastGreenBase("green", "current", [{ head_sha: "green" }], ancestor),
    "green",
  );
  assert.equal(
    lastGreenBase("red", "current", runs.slice(0, 2), ancestor),
    undefined,
  );
});

test("placeholder commits never select a full suite on synchronize", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "commander-ci-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.email=ci@example.invalid",
        "-c",
        "user.name=CI",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  const eventPath = join(directory, "event.json");
  const script = fileURLToPath(
    new URL("./detect-code-changes.mjs", import.meta.url),
  );
  const plan = (action, base) => {
    writeFileSync(
      eventPath,
      JSON.stringify({ action, pull_request: { base: { sha: base } } }),
    );
    const output = execFileSync(process.execPath, [script], {
      cwd: directory,
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: "",
      },
    });
    return new URLSearchParams(
      output
        .split("\n")
        .filter((line) => /^[\w-]+=/.test(line))
        .join("&"),
    );
  };

  git("init");
  git("commit", "--allow-empty", "-m", "Base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(directory, ".gitkeep"), "");
  git("add", ".gitkeep");
  git("commit", "-m", "Add PR placeholder");
  const placeholderPlan = plan("synchronize", base);
  assert.equal(placeholderPlan.get("full-suite"), "false");
  assert.equal(placeholderPlan.get("any-js-code-changed"), "false");
  assert.equal(placeholderPlan.get("any-rust-code-changed"), "false");
  assert.equal(placeholderPlan.get("shared-changed"), "false");

  writeFileSync(join(directory, "package.json"), "{}");
  git("add", "package.json");
  git("commit", "-m", "Change JavaScript package");
  git("rm", ".gitkeep");
  git("commit", "-m", "Remove PR placeholder");
  const commitPlan = plan("synchronize", base);
  assert.equal(commitPlan.get("full-suite"), "false");
  assert.equal(commitPlan.get("any-js-code-changed"), "true");
  assert.equal(commitPlan.get("any-rust-code-changed"), "false");
  assert.equal(plan("ready_for_review", base).get("full-suite"), "true");
  assert.equal(
    plan("synchronize", "0".repeat(40)).get("shared-changed"),
    "true",
  );
});

test("both suites run for cross-package inputs without changing release ownership", () => {
  for (const path of [
    "rust/tests/fixtures/stdio-peer.py",
    "rust/tests/fixtures/input-document.pdf",
    "js/bin/agent-connector.mjs",
    "js/src/connectors/session.mjs",
    "js/src/config/options.mjs",
    "js/package.json",
    "js/package-lock.json",
    "scripts/rust/release-registry.mjs",
    "scripts/rust/staged-changes.mjs",
  ]) {
    const plan = classify([path]);
    assert.equal(plan["shared-changed"], true, path);
    assert.equal(plan["any-js-code-changed"], path.startsWith("js/"), path);
    assert.equal(plan["any-rust-code-changed"], !path.startsWith("js/"), path);
  }
});

test("changelog-only Rust releases also require a successful lockfile audit", () => {
  const workflow = readFileSync(
    new URL("../../.github/workflows/rust.yml", import.meta.url),
    "utf8",
  );
  const audit = workflow.split("  rust-audit:")[1].split("    steps:")[0];
  assert.ok(
    audit.includes(
      "github.event_name == 'push' && needs.detect-changes.outputs.rust-release-changed == 'true'",
    ),
  );
  assert.ok(workflow.includes("needs.rust-audit.result == 'success'"));
  assert.ok(!workflow.includes("needs.rust-audit.result == 'skipped'"));
});
