#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { describe, githubApi } from "./github-api.mjs";

const SHA = /^[a-f0-9]{40}$/i;
const WORKFLOWS = {
  "JavaScript CI/CD": "js.yml",
  "Rust CI/CD": "rust.yml",
};

function git(...args) {
  return execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function isAncestor(base, head) {
  if (!SHA.test(base ?? "") || !SHA.test(head ?? "")) return false;
  try {
    git("merge-base", "--is-ancestor", base, head);
    return true;
  } catch {
    return false;
  }
}

// A workflow success on an ancestor is a usable comparison point. Checking
// ancestry accounts for queued runs, force pushes and out-of-order finishes.
export function lastGreenBase(before, head, runs, ancestor = isAncestor) {
  return runs.some(({ head_sha }) => head_sha === before) &&
    ancestor(before, head)
    ? before
    : runs.find(({ head_sha }) => head_sha !== head && ancestor(head_sha, head))
        ?.head_sha;
}

async function pushBase(event, head, env) {
  const branch = event.ref?.replace(/^refs\/heads\//, "");
  const workflow = WORKFLOWS[env.GITHUB_WORKFLOW];
  if (!branch || !workflow || !env.GH_TOKEN) return undefined;
  try {
    const api = githubApi({
      token: env.GH_TOKEN,
      apiUrl: env.GITHUB_API_URL,
      timeoutMs: 10000,
    });
    const query = new URLSearchParams({
      branch,
      event: "push",
      status: "success",
      per_page: "50",
    });
    const { workflow_runs } = await api(
      "GET",
      `/repos/${env.GITHUB_REPOSITORY}/actions/workflows/${workflow}/runs?${query}`,
    );
    return lastGreenBase(event.before, head, workflow_runs);
  } catch (error) {
    console.log(
      `::warning title=Could not look up a green push::${describe(error)}`,
    );
    return undefined;
  }
}

// The two packages build independently. Shared fixtures, CI configuration
// and unknown project files can affect both, so schedule both in those cases.
export function classify(paths, { release = false } = {}) {
  const plan = {
    "any-js-code-changed": false,
    "any-rust-code-changed": false,
    "js-docs-changed": false,
    "rust-readme-changed": false,
    "rust-lockfile-changed": false,
    "js-release-changed": false,
    "rust-release-changed": false,
    "shared-changed": false,
  };
  if (paths === null) return { ...plan, "shared-changed": true };

  for (const path of paths) {
    if (path === ".gitkeep" || path.endsWith("/.gitkeep")) continue;

    // Keep ownership for release notes, but also run the consumer's tests.
    // Rust launches the JS connector host. JS consumes the Rust fixtures
    // and tests the registry and staging helpers directly.
    if (
      path.startsWith("rust/tests/fixtures/") ||
      /^scripts\/rust\/(release-registry|staged-changes)\.mjs$/.test(path) ||
      path === "js/bin/agent-connector.mjs" ||
      path.startsWith("js/src/") ||
      (!release && /^js\/package(-lock)?\.json$/.test(path))
    ) {
      plan["shared-changed"] = true;
    }

    if (path === "rust/Cargo.lock") plan["rust-lockfile-changed"] = true;
    if (
      /^(js\/\.changeset|rust\/changelog\.d)\/[^/]+\.md$/.test(path) &&
      !path.endsWith("/README.md")
    ) {
      plan[
        path.startsWith("js/") ? "js-release-changed" : "rust-release-changed"
      ] = true;
    }
    if (/^(examples\/(config|connectors)|experiments\/connectors)\//.test(path)) {
      plan["shared-changed"] = true;
      continue;
    }
    if (path.endsWith(".md")) {
      if (path === "js/README.md") plan["js-docs-changed"] = true;
      if (path === "rust/README.md") plan["rust-readme-changed"] = true;
      continue;
    }

    if (
      path.startsWith("docs/case-studies/issue-57/data/cli-help/") ||
      path === "experiments/issue-79-docker.sh" ||
      path === "experiments/issue-85-docker-inputs.mjs"
    ) {
      plan["shared-changed"] = true;
    } else if (
      // Actual inputs of hive-mind-parity and config-parity, not the
      // historical issue-55 snapshot or unrelated development logs.
      path === "dev/log/issues/95/pulls/96/data/model-catalog.json" ||
      path === "dev/log/issues/103/pulls/104/issue.json" ||
      path === "experiments/issue-118-slow-cli.sh"
    ) {
      plan["any-js-code-changed"] = true;
    } else if (
      /^(docs|dev|examples|experiments|js\/experiments)\//.test(path) ||
      path === "LICENSE"
    ) {
      continue;
    } else if (/^(js|scripts\/js)\//.test(path) || path === "package.json") {
      plan["any-js-code-changed"] = true;
    } else if (/^(rust|scripts\/rust)\//.test(path)) {
      plan["any-rust-code-changed"] = true;
    } else {
      plan["shared-changed"] = true;
    }
  }
  return plan;
}

export function changedPaths(base, head) {
  if (!isAncestor(base, head)) return null;
  // Disable rename collapsing so a move out of a package shows as a deletion.
  return git("diff", "--name-only", "--no-renames", "-z", base, head, "--")
    .split("\0")
    .filter(Boolean);
}

async function main(env) {
  const event = env.GITHUB_EVENT_PATH
    ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"))
    : {};
  const head = git("rev-parse", "HEAD").trim();
  const isPR = env.GITHUB_EVENT_NAME === "pull_request";
  const fullSuite = !isPR || event.action === "ready_for_review";
  const base = isPR
    ? event.pull_request?.base.sha
    : await pushBase(event, head, env);
  let paths = null;
  try {
    paths = changedPaths(base, head);
  } catch (error) {
    console.log(`::warning title=Git comparison failed::${error.message}`);
  }
  const plan = classify(paths);
  const outputs = {
    ...plan,
    "compare-base": paths === null ? "" : base,
    "full-suite": fullSuite,
  };
  const output = Object.entries(outputs)
    .map(([key, value]) => `${key}=${value}\n`)
    .join("");
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, output);
  console.log(output.trimEnd());
  if (paths === null) {
    console.log(
      "::notice title=No verified comparison base::All relevant package checks are selected.",
    );
  } else if (!Object.values(plan).some(Boolean)) {
    console.log(
      "::notice title=No package changes::Only non-package files changed. Package lint, tests and builds are skipped.",
    );
  } else if (!fullSuite) {
    console.log(
      "::notice title=Commit checks::Selected packages run lint and Linux tests. Mark the pull request ready or dispatch checks for the full matrix.",
    );
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main(process.env);
}
