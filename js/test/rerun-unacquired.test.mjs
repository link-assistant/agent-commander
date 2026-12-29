import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { URL } from 'node:url';
import {
  GATE_JOBS,
  classifyJobs,
  isUnacquired,
  listJobs,
  reportUnacquired,
  rerunUnacquired,
} from '../../scripts/shared/rerun-unacquired.mjs';
import { HttpError } from '../../scripts/shared/github-api.mjs';

const REPO = 'owner/repo';
const RUN = {
  id: 100,
  name: 'Checks and release',
  run_attempt: 1,
  conclusion: 'failure',
  workflow_id: 7,
  head_branch: 'main',
  event: 'push',
};

let nextId = 1;
const job = (name, conclusion, ran = true) => ({
  id: nextId++,
  name,
  conclusion,
  runner_name: ran ? 'GitHub Actions 12' : '',
  steps: ran ? [{ name: 'Set up job', conclusion }] : [],
});

const annotations = [
  {
    message:
      'The job was not acquired by Runner of type hosted even after multiple attempts',
  },
];
const notAcquired = {
  ...job('test (macos-15, node)', 'cancelled', false),
  check_run_url: 'https://api.github.com/repos/owner/repo/check-runs/123',
  annotations,
};
const annotationRoute =
  'GET /repos/owner/repo/check-runs/123/annotations?per_page=100&page=1';
const gate = job('Pipeline Status', 'failure');
const passed = job('lint', 'success');

/** A scripted GitHub API: every request must be expected. */
function api(routes) {
  const calls = [];
  const request = async (method, path) => {
    const key = `${method} ${path}`;
    calls.push(key);
    if (!(key in routes)) {
      throw new Error(`unexpected request: ${key}`);
    }
    const value = routes[key];
    if (value instanceof Error) {
      throw value;
    }
    return value;
  };
  return { request, calls };
}

function runRoutes({
  jobs,
  current = { status: 'completed', run_attempt: 1 },
  latest = [{ id: 100 }],
}) {
  return {
    [annotationRoute]: annotations,
    'GET /repos/owner/repo/actions/runs/100': current,
    'GET /repos/owner/repo/actions/workflows/7/runs?branch=main&event=push&per_page=1':
      { workflow_runs: latest },
    'GET /repos/owner/repo/actions/runs/100/attempts/1/jobs?per_page=100&page=1':
      { total_count: jobs.length, jobs },
    'POST /repos/owner/repo/actions/runs/100/rerun-failed-jobs': {},
  };
}

async function decide(routes, run = RUN) {
  const { request, calls } = api(routes);
  const lines = [];
  const result = await rerunUnacquired({
    request,
    repository: REPO,
    run,
    log: (line) => lines.push(line),
  });
  return { result, calls, lines };
}

const RERUN = 'POST /repos/owner/repo/actions/runs/100/rerun-failed-jobs';

describe('unacquired job detection', () => {
  it('matches a job with no runner and no steps that GitHub gave up on', () => {
    assert.equal(isUnacquired(notAcquired), true);
    assert.equal(isUnacquired({ ...notAcquired, conclusion: 'failure' }), true);
    assert.equal(
      isUnacquired({ name: 'x', conclusion: 'cancelled', runner_name: null }),
      false
    );
  });

  it('never matches a job that ran, or one that did not fail', () => {
    assert.equal(isUnacquired(job('test', 'failure')), false);
    assert.equal(isUnacquired(job('test', 'cancelled')), false);
    assert.equal(
      isUnacquired({ ...notAcquired, runner_name: 'GitHub Actions 3' }),
      false
    );
    assert.equal(
      isUnacquired({ ...notAcquired, steps: [{ name: 'Set up' }] }),
      false
    );
    assert.equal(isUnacquired(job('test', 'skipped', false)), false);
    assert.equal(isUnacquired(job('test', 'success', false)), false);
  });

  it('separates unacquired jobs, real failures and status gates', () => {
    assert.deepEqual(GATE_JOBS, []);
    assert.deepEqual(
      classifyJobs(
        [
          passed,
          notAcquired,
          gate,
          job('build', 'failure'),
          job('slow', 'timed_out'),
          job('skipped', 'skipped', false),
        ],
        { gateJobs: ['Pipeline Status'] }
      ),
      {
        unacquired: ['test (macos-15, node)'],
        failed: ['build', 'slow'],
      }
    );
  });

  it('follows pagination of the jobs API', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) =>
      job(`j${i}`, 'success')
    );
    const { request, calls } = api({
      'GET /repos/owner/repo/actions/runs/5/attempts/2/jobs?per_page=100&page=1':
        { total_count: 101, jobs: page1 },
      'GET /repos/owner/repo/actions/runs/5/attempts/2/jobs?per_page=100&page=2':
        { total_count: 101, jobs: [notAcquired] },
    });
    const jobs = await listJobs(request, {
      repository: REPO,
      runId: 5,
      attempt: 2,
    });
    assert.equal(jobs.length, 101);
    assert.equal(calls.length, 2);
  });

  it('reports the unacquired jobs of an injected jobs response', async () => {
    const names = await reportUnacquired({
      JOBS_JSON: JSON.stringify({ jobs: [passed, notAcquired] }),
    });
    assert.deepEqual(names, ['test (macos-15, node)']);
  });
});

describe('rerun of runs that never got a runner', () => {
  it('reruns failed jobs when unacquired jobs explain the failure', async () => {
    const { result, calls, lines } = await decide(
      runRoutes({ jobs: [passed, notAcquired] })
    );
    assert.equal(result.action, 'rerun');
    assert.deepEqual(result.unacquired, ['test (macos-15, node)']);
    assert.ok(calls.includes(RERUN));
    assert.equal(
      lines[0],
      '::notice title=Hosted runner not acquired::Checks and release run 100 attempt 1: test (macos-15, node). GitHub could not provide a runner; no code ran.'
    );
  });

  it('requires a hosted acquisition error, including on later pages', async () => {
    const routes = runRoutes({ jobs: [{ ...notAcquired }] });
    routes[annotationRoute] = [{ message: 'Cancelled by user' }];
    assert.equal((await decide(routes)).result.action, 'skip');
    routes[annotationRoute] = Array(100).fill({ message: 'notice' });
    routes[annotationRoute.replace('&page=1', '&page=2')] = annotations;
    assert.equal((await decide(routes)).result.action, 'rerun');
  });

  it('blocks mixed failures and truncated job pages', async () => {
    const routes = runRoutes({
      jobs: [notAcquired, job('build', 'startup_failure', false)],
    });
    assert.equal((await decide(routes)).result.action, 'skip');
    await assert.rejects(
      listJobs(async () => ({ jobs: [notAcquired], total_count: 2 }), {
        repository: REPO,
        runId: 100,
        attempt: 1,
      }),
      /Incomplete attempt job list/
    );
    await assert.rejects(
      decide(runRoutes({ jobs: [notAcquired, notAcquired] })),
      /duplicate job ID/
    );
  });

  it('never reruns when a job failed after running steps', async () => {
    const { result, calls } = await decide(
      runRoutes({ jobs: [notAcquired, job('lint', 'failure')] })
    );
    assert.equal(result.action, 'skip');
    assert.match(result.reason, /lint failed or was cancelled/);
    assert.ok(!calls.includes(RERUN));
  });

  it('leaves a run alone when every failed job ran', async () => {
    const { result, calls, lines } = await decide(
      runRoutes({ jobs: [job('lint', 'failure')] })
    );
    assert.equal(
      result.reason,
      'no confirmed hosted runner acquisition failure'
    );
    assert.ok(!calls.includes(RERUN));
    assert.equal(
      lines.some((line) => line.startsWith('::warning')),
      false
    );
  });

  it('reports the final missed allocation without requesting a fourth attempt', async () => {
    const routes = runRoutes({
      jobs: [notAcquired],
      current: { status: 'completed', run_attempt: 3 },
    });
    routes[
      'GET /repos/owner/repo/actions/runs/100/attempts/3/jobs?per_page=100&page=1'
    ] = { total_count: 1, jobs: [notAcquired] };
    const { result, calls, lines } = await decide(routes, {
      ...RUN,
      run_attempt: 3,
    });
    assert.equal(result.action, 'skip');
    assert.match(result.reason, /attempt 3 reached the limit of 3/);
    assert.ok(
      lines.some((line) =>
        line.includes('gh run rerun 100 --failed --repo owner/repo')
      )
    );
    assert.ok(!calls.includes(RERUN));
  });

  it('ignores manual attempts past the limit without calling the API', async () => {
    const { result, calls } = await decide({}, { ...RUN, run_attempt: 4 });
    assert.equal(result.action, 'skip');
    assert.match(result.reason, /attempt 4/);
    assert.deepEqual(calls, []);
  });

  it('ignores runs that did not fail', async () => {
    const { result, calls } = await decide(
      {},
      { ...RUN, conclusion: 'success' }
    );
    assert.equal(result.action, 'skip');
    assert.deepEqual(calls, []);
  });

  it('does not rerun a run someone already reran', async () => {
    const { result, calls } = await decide(
      runRoutes({
        jobs: [notAcquired],
        current: { status: 'in_progress', run_attempt: 2 },
      })
    );
    assert.match(result.reason, /already rerun/);
    assert.ok(!calls.includes(RERUN));
  });

  it('does not rerun a run a newer run of the branch supersedes', async () => {
    const { result, calls } = await decide(
      runRoutes({ jobs: [notAcquired], latest: [{ id: 101 }] })
    );
    assert.match(result.reason, /newer run 101 of main supersedes it/);
    assert.ok(!calls.includes(RERUN));
  });

  it('requires evidence that this is the newest run before replay', async () => {
    for (const latest of [[], [{}], [{ id: 99 }]]) {
      const { result, calls } = await decide(
        runRoutes({ jobs: [notAcquired], latest })
      );
      assert.equal(result.action, 'skip');
      assert.ok(!calls.includes(RERUN));
    }
  });

  it('reruns a later attempt that again found no runner', async () => {
    const run = { ...RUN, run_attempt: 2 };
    const routes = runRoutes({
      jobs: [notAcquired],
      current: { status: 'completed', run_attempt: 2 },
    });
    routes[
      'GET /repos/owner/repo/actions/runs/100/attempts/2/jobs?per_page=100&page=1'
    ] = { total_count: 1, jobs: [notAcquired] };
    const { result } = await decide(routes, run);
    assert.equal(result.action, 'rerun');
  });

  it('fails when GitHub refuses the rerun', async () => {
    const routes = runRoutes({ jobs: [notAcquired] });
    routes[RERUN] = new HttpError(403, 'Forbidden', {
      method: 'POST',
      path: '/rerun-failed-jobs',
    });
    let caught;
    try {
      await decide(routes);
    } catch (error) {
      caught = error;
    }
    assert.equal(caught?.status, 403);
  });
});

describe('rerun-unacquired workflow', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/rerun-unacquired.yml', import.meta.url),
    'utf8'
  ).replaceAll('\r\n', '\n');

  it('watches every workflow that runs on push or pull request', () => {
    for (const file of ['rust.yml', 'js.yml', 'workflows.yml', 'secrets.yml']) {
      const name = readFileSync(
        new URL(`../../.github/workflows/${file}`, import.meta.url),
        'utf8'
      ).match(/^name: (.+)$/m)[1];
      assert.ok(workflow.includes(`      - ${name}\n`), name);
    }
    assert.ok(workflow.includes('    types: [completed]\n'));
  });

  it('selects distinct pinned images for the two automated macOS retries', () => {
    for (const file of ['rust.yml', 'js.yml']) {
      const source = readFileSync(
        new URL(`../../.github/workflows/${file}`, import.meta.url),
        'utf8'
      );
      const runner = source.match(/runs-on: .*matrix\.os.*/u)?.[0];
      assert.ok(
        runner?.includes(
          "matrix.os == 'macos-15' && github.triggering_actor == 'github-actions[bot]' && (github.run_attempt == 2 && 'macos-26-intel' || github.run_attempt == 3 && 'macos-15-intel') || matrix.os"
        ),
        file
      );
    }
  });

  it('requires one macOS allocation for all three runtime suites', () => {
    const source = readFileSync(
      new URL('../../.github/workflows/js.yml', import.meta.url),
      'utf8'
    );
    const matrices = Array.from(source.matchAll(/'(\{"os":.*?\})'/gu), (m) =>
      JSON.parse(m[1])
    );
    assert.deepEqual(matrices, [
      {
        os: ['ubuntu-24.04', 'windows-2025'],
        runtime: ['node', 'bun', 'deno'],
        include: [{ os: 'macos-15', runtime: 'node+deno+bun' }],
      },
      { os: ['ubuntu-24.04'], runtime: ['node'] },
    ]);
    for (const runtime of ['node', 'deno', 'bun']) {
      const step = source
        .split('- name: Run tests (')
        .slice(1)
        .find((part) => part.toLowerCase().startsWith(runtime));
      assert.ok(
        step?.split('\n')[1].includes(`contains(matrix.runtime, '${runtime}')`),
        runtime
      );
    }
    assert.ok(!source.includes('continue-on-error: true'));
  });

  it('inspects failed runs through the final automatic attempt', () => {
    assert.ok(
      workflow.includes(
        "      github.event.workflow_run.conclusion == 'failure' &&\n      github.event.workflow_run.run_attempt <= 3\n"
      )
    );
    assert.ok(workflow.includes('    timeout-minutes: 5\n'));
  });

  it('escalates to actions: write only in the rerun job', () => {
    assert.ok(workflow.includes('\npermissions:\n  contents: read\n'));
    assert.ok(
      workflow.includes(
        '    permissions:\n      actions: write\n      checks: read\n      contents: read\n'
      )
    );
    assert.ok(workflow.includes('persist-credentials: false'));
    assert.ok(!workflow.includes('workflow_run.head_sha'));
    assert.ok(!workflow.includes('ref:'));
  });

  it('runs the tested script', () => {
    assert.ok(
      workflow.includes('run: node scripts/shared/rerun-unacquired.mjs rerun')
    );
  });
});
