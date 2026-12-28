#!/usr/bin/env node
/**
 * Find the jobs of a workflow run that GitHub never started, and rerun them.
 *
 * When no hosted runner can be acquired (usually macOS arm64 under capacity
 * constraints) GitHub gives up with "The job was not acquired by Runner of
 * type hosted even after multiple attempts". The job ends `cancelled` or
 * `failure` with no runner name and no steps: no code ran, so the result
 * says nothing about the commit.
 *
 * Modes:
 *
 * - `rerun` (default; .github/workflows/rerun-unacquired.yml): reads the
 *   `workflow_run` event and calls "rerun failed jobs" for a failed run whose
 *   failure is fully explained by unacquired jobs. It does nothing when
 *   - no job is unacquired;
 *   - another job failed after running steps (a real failure is never
 *     rerun, and rerunning cannot turn that run green);
 *   - the run already reached its attempt limit, was rerun by someone else,
 *     or a newer run of the same workflow, branch and event exists.
 *   Status gates listed in GATE_JOBS fail because of the jobs they need, so
 *   their own failure does not block the rerun; it is rerun as a dependent.
 * - `report`: prints the unacquired jobs of the current attempt, one name
 *   per line. JOBS_JSON (a jobs API response) replaces the API request in
 *   tests.
 *
 * Ported from link-foundation/js-ai-driven-development-pipeline-template
 * (public domain) for issue #72: "Rust Test (macos-latest)" of run
 * 46487138734 was never acquired by a runner, so main released nothing.
 * Set GITHUB_API_DEBUG=1 to log every API request.
 */
import { readFileSync } from "node:fs";
import { URLSearchParams, pathToFileURL } from "node:url";
import { describe, githubApi } from "./github-api.mjs";

// This repository has no aggregate status job; the list stays configurable.
export const GATE_JOBS = [];
export const MAX_ATTEMPTS = 3;
const PASSED = new Set(["success", "skipped"]);

// Manual cancellations can also have no runner and no steps. Require the
// server's check annotation before replaying any job, especially a release.
function neverStarted(job) {
  return (
    ["cancelled", "failure"].includes(job?.conclusion) &&
    (job.runner_name === "" || job.runner_name === null) &&
    Array.isArray(job.steps) &&
    job.steps.length === 0
  );
}

export function isUnacquired(job) {
  return (
    neverStarted(job) &&
    Array.isArray(job.annotations) &&
    job.annotations.some(({ message }) =>
      /^The job was not acquired by Runner of type hosted even after multiple attempts\.?$/i.test(
        message?.trim(),
      ),
    )
  );
}

async function confirmJobs(request, repository, jobs) {
  for (const job of jobs.filter(neverStarted)) {
    const id = job.check_run_url?.match(/\/check-runs\/(\d+)$/)?.[1];
    job.annotations = [];
    if (!id) continue;
    for (let page = 1; ; page++) {
      job.annotations = await request(
        "GET",
        `/repos/${repository}/check-runs/${id}/annotations?per_page=100&page=${page}`,
      );
      if (!Array.isArray(job.annotations))
        throw new Error("Invalid annotations page");
      if (job.annotations.length < 100 || isUnacquired(job)) break;
    }
  }
  return jobs;
}

/**
 * Split the failed jobs of one attempt.
 * @returns {{unacquired: string[], failed: string[]}} `failed` are the jobs
 *   that ran and failed, other than status gates.
 */
export function classifyJobs(jobs, { gateJobs = GATE_JOBS } = {}) {
  const unacquired = [];
  const failed = [];
  for (const job of jobs) {
    if (isUnacquired(job)) {
      unacquired.push(job.name);
    } else if (!PASSED.has(job.conclusion) && !gateJobs.includes(job.name)) {
      failed.push(job.name);
    }
  }
  return { unacquired, failed };
}

/** Every job of one run attempt, following pagination. */
export async function listJobs(request, { repository, runId, attempt }) {
  const jobs = [];
  const seen = new Set();
  let expected;
  for (let page = 1; ; page++) {
    const body = await request(
      "GET",
      `/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
    );
    expected ??= body?.total_count;
    const batch = body?.jobs;
    if (
      !Number.isSafeInteger(expected) ||
      expected < 1 ||
      expected !== body?.total_count ||
      !Array.isArray(batch) ||
      batch.length === 0 ||
      jobs.length + batch.length > expected
    ) {
      throw new Error("Invalid attempt job list");
    }
    for (const job of batch) {
      if (!Number.isSafeInteger(job?.id) || seen.has(job.id)) {
        throw new Error("Invalid or duplicate job ID");
      }
      seen.add(job.id);
      jobs.push(job);
    }
    if (jobs.length === expected) return jobs;
    if (batch.length < 100) throw new Error("Incomplete attempt job list");
  }
}

/** Why the run must be left alone, or '' when it can be rerun. */
async function reasonToSkip(request, repository, run, maxAttempts) {
  if (run.conclusion !== "failure") {
    return `the run concluded ${run.conclusion}, not failure`;
  }
  if (run.run_attempt > maxAttempts) {
    return `attempt ${run.run_attempt} reached the limit of ${maxAttempts}`;
  }
  const current = await request(
    "GET",
    `/repos/${repository}/actions/runs/${run.id}`,
  );
  if (
    current.status !== "completed" ||
    current.run_attempt !== run.run_attempt
  ) {
    return `the run was already rerun (attempt ${current.run_attempt}, ${current.status})`;
  }
  if (!run.head_branch || !run.workflow_id || !run.event) {
    return "cannot verify the latest run without branch, workflow and event";
  }
  const query = new URLSearchParams({
    branch: run.head_branch,
    event: run.event,
    per_page: "1",
  });
  const { workflow_runs: latest = [] } = await request(
    "GET",
    `/repos/${repository}/actions/workflows/${run.workflow_id}/runs?${query}`,
  );
  if (latest[0]?.id > run.id) {
    return `newer run ${latest[0].id} of ${run.head_branch} supersedes it`;
  }
  if (latest[0]?.id !== run.id) {
    return "could not confirm this is the latest run";
  }
  return "";
}

/**
 * Decide on and perform the rerun of one completed run.
 * @returns {Promise<{action: 'rerun'|'skip', reason: string, unacquired: string[], failed: string[]}>}
 */
export async function rerunUnacquired({
  request,
  repository,
  run,
  maxAttempts = MAX_ATTEMPTS,
  gateJobs = GATE_JOBS,
  log = console.log,
}) {
  const label = `${run.name ?? "workflow"} run ${run.id} attempt ${run.run_attempt}`;
  let reason = await reasonToSkip(request, repository, run, maxAttempts);
  let unacquired = [];
  let failed = [];
  if (!reason) {
    const jobs = await listJobs(request, {
      repository,
      runId: run.id,
      attempt: run.run_attempt,
    });
    await confirmJobs(request, repository, jobs);
    ({ unacquired, failed } = classifyJobs(jobs, { gateJobs }));
    if (unacquired.length === 0) {
      reason = "no confirmed hosted runner acquisition failure";
    } else if (failed.length > 0) {
      reason = `${failed.join(", ")} failed or was cancelled for another reason`;
    } else if (run.run_attempt >= maxAttempts) {
      reason = `attempt ${run.run_attempt} reached the limit of ${maxAttempts}. When capacity returns, retry with gh run rerun ${run.id} --failed --repo ${repository}`;
    }
    if (process.env.GITHUB_API_DEBUG === "1") {
      for (const job of jobs.filter(neverStarted)) {
        log(
          `[runner] ${job.id} labels=${JSON.stringify(job.labels)} confirmed=${isUnacquired(job)}`,
        );
      }
    }
  }
  if (unacquired.length > 0) {
    log(
      `::notice title=Hosted runner not acquired::${label}: ${unacquired.join(", ")}. GitHub could not provide a runner; no code ran.${reason ? " Not rerunning: " + reason + "." : ""}`,
    );
  }
  if (reason) {
    log(`Not rerunning ${label}: ${reason}.`);
    return { action: "skip", reason, unacquired, failed };
  }
  await request(
    "POST",
    `/repos/${repository}/actions/runs/${run.id}/rerun-failed-jobs`,
  );
  log(
    `Reran the failed jobs of ${label} (${unacquired.join(", ")} and their dependents).`,
  );
  return { action: "rerun", reason: "", unacquired, failed };
}

/** The unacquired jobs of the current attempt. */
export async function reportUnacquired(env, request) {
  const body = env.JOBS_JSON
    ? { jobs: JSON.parse(env.JOBS_JSON).jobs ?? [] }
    : {
        jobs: await listJobs(request, {
          repository: env.GITHUB_REPOSITORY,
          runId: env.GITHUB_RUN_ID,
          attempt: env.GITHUB_RUN_ATTEMPT || "1",
        }),
      };
  if (!env.JOBS_JSON)
    await confirmJobs(request, env.GITHUB_REPOSITORY, body.jobs);
  return body.jobs.filter(isUnacquired).map((job) => job.name);
}

function client(env) {
  return githubApi({
    token: env.GITHUB_TOKEN || env.GH_TOKEN,
    apiUrl: env.GITHUB_API_URL || undefined,
  });
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const mode = argv[0] || "rerun";
  if (mode === "report") {
    const names = await reportUnacquired(
      env,
      env.JOBS_JSON ? null : client(env),
    );
    for (const name of names) {
      console.log(name);
    }
    return;
  }
  if (mode !== "rerun") {
    throw new Error(`Unknown mode: ${mode} (expected rerun or report)`);
  }
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  if (!event.workflow_run) {
    throw new Error("The event has no workflow_run; run this on workflow_run.");
  }
  await rerunUnacquired({
    request: client(env),
    repository: env.GITHUB_REPOSITORY,
    run: event.workflow_run,
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    const message = describe(error);
    if (process.argv[2] === "report") {
      console.error(message);
    } else {
      console.log(
        `::error title=Rerun of unacquired jobs failed::${message
          .replaceAll("%", "%25")
          .replaceAll("\r", "%0D")
          .replaceAll("\n", "%0A")}`,
      );
    }
    process.exitCode = 1;
  });
}
