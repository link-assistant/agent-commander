import { spawnSync } from "node:child_process";
import { classify } from "./detect-code-changes.mjs";

function runGit(cwd, args) {
  return spawnSync("git", args, { cwd, encoding: "utf8" });
}

function git(cwd, ...args) {
  const result = runGit(cwd, args);
  if (result.status !== 0) {
    throw new Error(
      `git ${args[0]} failed: ${result.error?.message ?? result.stderr.trim()}`,
    );
  }
  return result.stdout.trimEnd();
}

function assertMetadataPaths(project, cwd, ...range) {
  const paths = git(cwd, "diff", "--name-only", "--no-renames", "-z", ...range)
    .split("\0")
    .filter(Boolean);
  const metadata =
    project === "rust"
      ? /^(rust\/(?:Cargo\.toml|Cargo\.lock|CHANGELOG\.md|changelog\.d\/[^/]+\.md))$/
      : /^(package\.json|js\/(?:package(?:-lock)?\.json|CHANGELOG\.md|\.changeset\/[^/]+\.md))$/;
  const unexpected = paths.filter(
    (path) => !metadata.test(path) || path.endsWith("/README.md"),
  );
  if (unexpected.length) {
    throw new Error(
      `Unexpected files staged for the ${project} release: ${unexpected.join(", ")}`,
    );
  }
}

export function assertReleaseMetadata(project, cwd = process.cwd()) {
  assertMetadataPaths(project, cwd, "--cached");
}

export function commitRelease(
  project,
  message,
  cwd = process.cwd(),
  env = process.env,
) {
  const marker = releaseRunMarker(project, env);
  const details = marker ? ["-m", marker] : [];
  git(cwd, "commit", "-m", message, ...details);
}

function releaseRunMarker(project, env) {
  return /^\d+$/.test(env.GITHUB_RUN_ID ?? "")
    ? `Agent-Commander-Release: ${project}/${env.GITHUB_RUN_ID}`
    : undefined;
}

export function resumePushedRelease(
  project,
  cwd = process.cwd(),
  env = process.env,
) {
  const marker = releaseRunMarker(project, env);
  if (!marker || !(Number(env.GITHUB_RUN_ATTEMPT) > 1)) return false;

  const branch = git(cwd, "branch", "--show-current");
  if (!branch || (project === "js" && branch !== "main")) return false;
  const remoteRef = `refs/remotes/origin/${branch}`;
  git(cwd, "fetch", "origin", `refs/heads/${branch}:${remoteRef}`);
  const commits = git(
    cwd,
    "log",
    "--no-merges",
    "--format=%H",
    `--grep=^${marker}$`,
    `HEAD..${remoteRef}`,
  );
  if (!commits) return false;
  if (commits.includes("\n")) {
    throw new Error(
      `Multiple ${project} release commits match this workflow run.`,
    );
  }
  git(cwd, "merge-base", "--is-ancestor", "HEAD", commits);
  assertMetadataPaths(project, cwd, `${commits}^`, commits);
  git(cwd, "checkout", "--detach", commits);
  console.log(`Resuming previously pushed ${project} release at ${commits}.`);
  return true;
}

export function prepareReleaseGit(project, cwd = process.cwd()) {
  const branch = git(cwd, "branch", "--show-current");
  if (!branch)
    throw new Error(`${project} releases require a checked-out branch.`);
  if (project === "js" && branch !== "main") {
    throw new Error(
      "JavaScript releases commit version metadata to main. Run the release from main.",
    );
  }

  const branchRef = `refs/heads/${branch}`;
  const trackingRef = `refs/remotes/origin/${branch}`;
  let base = git(cwd, "rev-parse", "HEAD");

  function alignWithRemote(replayRelease) {
    const fetchOptions = project === "rust" ? ["--tags"] : [];
    git(cwd, "fetch", ...fetchOptions, "origin", `${branchRef}:${trackingRef}`);
    const tip = git(cwd, "rev-parse", trackingRef);
    if (tip === base) return;

    git(cwd, "merge-base", "--is-ancestor", base, tip);
    const paths = git(
      cwd,
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      base,
      tip,
    )
      .split("\0")
      .filter(Boolean);
    // A concurrent JS version bump updates its manifest and lockfile.
    // Those trigger Rust integration checks, but do not ship in the crate.
    const plan = classify(paths, { release: true });
    const docs = project === "rust" ? "rust-readme-changed" : "js-docs-changed";
    if (
      plan[`any-${project}-code-changed`] ||
      plan[`${project}-release-changed`] ||
      plan[docs] ||
      plan["shared-changed"]
    ) {
      throw new Error(
        `${project} release inputs changed on ${branch}. Run release validation on ${tip}.`,
      );
    }

    // The original run validated the package tree and its release inputs.
    // Carry forward unrelated changes, such as the other package's release.
    if (replayRelease) {
      git(cwd, "rebase", "--onto", tip, base);
    } else {
      git(cwd, "merge", "--ff-only", tip);
    }
    base = tip;
    console.log(`Aligned ${project} release with ${branch} at ${tip}.`);
  }

  alignWithRemote(false);

  return function pushRelease(tag, message) {
    const tagRefs = tag ? [`refs/tags/${tag}:refs/tags/${tag}`] : [];
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (tag) git(cwd, "tag", "-a", tag, "-m", message);
      const push = runGit(cwd, [
        "push",
        "--atomic",
        "--porcelain",
        "origin",
        `HEAD:${branchRef}`,
        ...tagRefs,
      ]);
      if (push.status === 0) return;

      const output = `${push.stdout ?? ""}${push.stderr ?? ""}`;
      if (
        /\b(?:GH006|GH013)\b/.test(output) ||
        !/\((?:non-fast-forward|fetch first)\)/.test(output) ||
        attempt === maxAttempts
      ) {
        throw new Error(
          `${project} release push failed: ${push.error?.message ?? output.trim()}`,
        );
      }

      console.log(
        `Remote ${branch} advanced during ${project} release push ${attempt} of ${maxAttempts}.`,
      );
      // Only this attempt owns this local tag. An atomic push kept both remote refs unchanged.
      if (tag) git(cwd, "tag", "-d", tag);
      alignWithRemote(true);
    }
  };
}
