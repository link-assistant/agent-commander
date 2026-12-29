# Why the JavaScript release stopped on macOS

[Issue 118](https://github.com/link-assistant/agent-commander/issues/118) · [PR 119](https://github.com/link-assistant/agent-commander/pull/119)

Six independent configuration checks started six Node processes inside one Bun test. The last process received SIGTERM when their **combined** runtime reached five seconds. The workflow correctly withheld the JS release. Earlier allocation failures had a separate cause.

## Sequence on December 29, 2026 (UTC)

Log numbers refer to the decompressed files in `ci-logs/`. The TSVs list job IDs, results and times. Attempt tables add the requested label and step count. GitHub retains earlier successful jobs in later attempts and displays the original matrix name even when the requested label changes.

| Time | Event and evidence |
| --- | --- |
| 09:38:57 | Merge 3736768 triggered [JS](https://github.com/link-assistant/agent-commander/actions/runs/52493006235), [Rust](https://github.com/link-assistant/agent-commander/actions/runs/52493006244), [workflow checks](https://github.com/link-assistant/agent-commander/actions/runs/52493006311) and [secret scanning](https://github.com/link-assistant/agent-commander/actions/runs/52493006139). The latter two passed at 09:39:18 and 09:39:40. |
| 09:39:38–09:55:14 | JS 162395986739 and Rust 162396311787 waited about 15 minutes on macos-15. Both have zero steps, a capacity notice and an acquisition failure. Recovery 52495565019 and 52495657645 requested failed-job retries at line 170 of each log. The Linux and Windows tests passed. |
| 10:00:25–10:06:13 | [JS attempt 2](https://github.com/link-assistant/agent-commander/actions/runs/52493006235/job/162404318291) acquired macos-15-intel. Node passed 638 tests (863–864) and Deno passed 590 (1695). Bun 1.5.0 started at 10:06:13. |
| 10:07:42–10:07:47 | The previous CLI check finished at 10:07:42.607. Bun killed one child at 10:07:47.614 (2391–2392). The command includes both files and the inline override, unique to invocation six (2400). The signal, null status, empty output and stack at config.test.mjs lines 242 and 268 appear at 2401–2412. Bun reports 5008.48 ms against 5000 ms at 2428–2429. |
| 10:08:54–10:12:13 | Lines 2695–2706 repeat the failure in the summary. One failure, 637 passes and 13 skips. JS release skipped. Recovery 52497929373 declined a replay at 169 because steps ran. |
| 10:11:55–10:23:45 | Rust lost its second allocation on macos-15-intel (162404773146). Recovery 52498412971 requested attempt 3 at 170. macos-26-intel started at 10:13:43. Crate 0.15.3 published and downloaded successfully (8246–8262). Commit 603e25a is the Rust release commit. Its recovery run 52500356419 skipped as designed. |
| 10:49:20–10:50:56 | Issue and draft opened. Intake snapshots include the issue, PR, branch, main runs, comments, sub-issues and reviews. No additional requirements were present. |

The three jobs without runners produced no step logs. The ZIPs preserve GitHub's original earlier attempts, including the empty Rust attempt 2 archive. The compressed CLI logs cover the resulting workflows and all four active recovery runs. The other recovery runs skipped before executing a step. See `main.json`, `annotated.tsv` and `annotations.jsonl` for the full check context. The printed error command in the successful Rust audit (6466) is a function definition. Compiler warning flags and test names mentioning deprecated aliases are also ordinary output. No additional emitted warning or failing assertion appeared. Scheduled, manual and PR-only gates, platform checks and opt-in native tests explain the conditional skips.

## Requirements and decisions

| Requirement | Diagnosis and options | Implementation and verification |
| --- | --- | --- |
| Fix false failures and errors across the codebase | [Bun's per-test limit](https://bun.com/docs/test/runtime-behavior) covers cold process starts. The same case passed on macOS Node in 2.74 s, macOS Deno in about 3 s, Windows Bun in 2.28 s and Linux Bun in 0.89 s. Retrying failed tests could conceal a broken assertion. A larger timeout alone preserves the cumulative cost. | Isolate discovery, adapter, configuration layer, gateway and generation scenarios with fresh fixtures. Keep the real CLI, exit codes and output assertions. Limit subprocesses to 15 s. The Linux Bun job runs the delayed fixture under the original limit. See `verification/red.txt` and `green.txt`. |
| Catch missed checks and avoid unrelated runs | The classifier skipped all development logs while JS reads issue 103's config examples and issue 95's catalog. The superseded issue 55 catalog still triggered package checks. Treating all logs as code would run both packages on every incident. | Select JS for the two current inputs and the delay probe. Leave unrelated archives out. The new positive and negative cases failed against the old detector (`paths-red.txt`) and passed with parity and recovery tests (`targeted.txt`). |
| Identify hangs and distinguish runner failures | [Node defaults to an unlimited test deadline](https://nodejs.org/api/cli.html#--test-timeout). Job-only deadlines can obscure the stalled step. The hosted capacity problem is tracked in [runner-images 15291](https://github.com/actions/runner-images/issues/15291). A busy pool cannot be fixed by retrying assertions. | Match the JS template's 30 s Node and Bun defaults, keeping explicit timeouts. Give each JS suite seven minutes within a 30-minute shared job. Rust library, full and doc steps get 10, 15 and 3 minutes respectively. The Ruby guard rejects all six original steps (`steps-red.txt`). Keep ARM first and try the newer Intel image first on a confirmed miss. `matrix.txt` evaluates both workflows for manual and automatic retries and all nine JS suites. No capacity guarantee is assumed. |
| Compare all files in priority order and report shared defects | Compare Git blobs as well as behavior. Path-only comparisons miss local equivalents under language subfolders. | See the inventory and reports below. |
| Follow the [Hive Mind guide](https://github.com/link-assistant/hive-mind/blob/0076dd113f08b9036d262848cfa8843a9ef8ba85/docs/CI-CD-BEST-PRACTICES.md) and deliver one PR | Preserve merge-result checks, fast synchronization, full readiness, last-green push comparison, scoped credentials, serial release writes and separate checks-only dispatch. | Both package notes use patch fragments. CI keeps all operating systems, Docker integration, workflow linting, package sizes, release preflights, lockfile and secret scans. No publishing during reproduction. |

### Comparison inventory

`inventory.tsv.gz` covers all three recursive trees and the local index excluding this evidence folder. It records each path, blob, purpose, candidate local path and comparison. The script rejects truncated trees and verifies the downloaded bytes. Counts below include actions, helpers and tests under `.github/` and `scripts/`.

| Tree | All files | CI paths | Workflows | Relevant differences |
| --- | ---: | ---: | ---: | --- |
| [JS](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/tree/454b633e495d842b9911106d26b712f3a43e50f6) | 584 | 108 | 9 | Reused the deadlines from release.yml and package.json and the child deadline pattern in tests/helpers/bounded-run.js. The PR gate skips two excluded paths read by tests. Confirmed with synthetic merges and reported in [417](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/issues/417). |
| [Rust](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/tree/fd2360a303c49fbc7d665995f39765dbeede90eb) | 396 | 94 | 9 | Adopt suite deadlines below the job cap. Keep locked Cargo, warnings as errors, size and audit gates. The recovery helper distinguishes never-started jobs. Capacity reports already exist for [Rust](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/issues/359) and [JS](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/issues/408). |
| [Python](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/tree/d22a817e26884b15314a2244057d44caa358c09f) | 355 | 62 | 8 | Preserve separate script validation, documentation checks and explicit time bounds. Python here provides helpers and fixtures. Neither Rust nor Python template tests showed the same excluded fixture dependency or Bun failure. |
| Local | 1033 | 52 | 7 | JS and Rust workflows share change selection, git, registry checks and recovery. Workflows runs script tests, syntax checks, actionlint, ShellCheck and zizmor. Secrets scans commits. Gemini and Qwen are separate manual checks. |

The templates split release, dependency and security audits, link validation, and recovery across workflows and scripts. The repository implements these checks in its two package pipelines and shared jobs, including offline local links. Template desktop, example app, Pages, PyPI, cross-language migration, container publishing, artifact distribution and Dependabot management require corresponding deliverables or configuration. This repository publishes npm and crates.io packages. Docker exercises isolation. [Execa](https://github.com/sindresorhus/execa/blob/main/docs/termination.md) supports subprocess deadlines and escalation. Built-in child process options suffice for these direct CLI checks without another dependency. GitHub step limits cover the suites on all three operating systems.

## Reproduction

Use the delayed script with the original config.test.mjs from 603e25a for the failure. It wraps only Node calls to show configuration. No deliberate CPU load is required. The exact start that crosses five seconds depends on the host. Set `CLI_TEST_DEBUG=1` for individual timings without arguments or values. The original worker's CPU load is unknown.

```sh
bash experiments/issue-118-slow-cli.sh
node --test --test-concurrency=1 scripts/shared/{detect-code-changes,documentation,release-fragments}.test.mjs js/test/{rerun-unacquired,hive-mind-parity}.test.mjs
ruby scripts/shared/check-workflow-jobs.rb .github/workflows
node scripts/shared/release-fragments.mjs js
node scripts/shared/release-fragments.mjs rust
cd js
node --test --test-concurrency=1 --test-timeout=30000 ./test/{config,config-parity,api-gateway,launch-options}.test.mjs
bun run test:bun ./test/{config,config-parity,api-gateway,launch-options}.test.mjs
deno test --minimum-dependency-age=0 --allow-read --allow-write --allow-run --allow-env --allow-net --allow-sys=osRelease ./test/{config,config-parity,api-gateway,launch-options}.test.mjs
```

The three local logs show 86 passes on Node and Bun and 83 passes with three existing skips on Deno. ESLint, formatting, duplication (2.92% of lines), ShellCheck, the Ruby validator, and both release fragment validations passed. Only the applicable hooks ran manually. No Rust source changed.

For the comparison, check out the three pinned revisions under DIR/{js,rust,python} and save their recursive GitHub tree responses as DIR/{js,rust,python}.json. Run `python3 experiments/issue-105-compare.py DIR dev/log/issues/118/pulls/119` and `bash experiments/issue-118-template.sh DIR/js`. The upstream result and body are in `verification/template.txt` and `js-report.md`. Run `node experiments/issue-107-matrix.mjs DIR/node_modules/@actions/expressions/dist/index.js` with an isolated installation of the expression evaluator.

## Verification on GitHub at a06f76d

The [full JS run](https://github.com/link-assistant/agent-commander/actions/runs/52506887640) passed on all three platforms. On macos-15, Node and Bun each passed 672 tests and Deno passed 624. Each of the six discovery cases passed under all three runtimes. On Linux the six slow launches took 1,098–1,112 ms each, 6,640 ms combined (log 52506887640, lines 3345–3355). The test still used 5,000 ms per case. The fast JS and Rust runs, workflow checks and secret scan also passed.

The [full Rust run](https://github.com/link-assistant/agent-commander/actions/runs/52506887630) exercised both the retry and refusal paths. See the original attempt ZIPs, `pr-annotations.jsonl` and recovery logs.

- At 12:24:48 UTC GitHub ended the first macOS job without a worker. Recovery 52520031220 confirmed this and reran only the missed job and its dependents (169–170).
- Attempt 2 acquired macos-26-intel. The [job log](https://github.com/link-assistant/agent-commander/actions/runs/52506887630/job/162486942129) reports a cache lookup ENOTFOUND (435). The npm install succeeded, then Cargo could not resolve index.crates.io through its final retry (487–503). No compilation or test began. Recovery 52520948475 correctly declined an automatic retry (169). The evidence shows a name resolution failure. The exact cause on the hosted worker is unknown. See [runner-images 15615](https://github.com/actions/runner-images/issues/15615) and `runner-report.md` for a reduced workflow. Retrying the entire test suite automatically on exit code 101 could also replay real test failures.
- The manual retry kept macos-15. Attempt 3 had zero steps and an empty log archive. Recovery 52523655877 recorded the limit and the command for a manual retry (169–170). Only the failed job was requested again on the same commit.
- [Attempt 4](https://github.com/link-assistant/agent-commander/actions/runs/52506887630/job/162499344842) ran the Rust suite and documentation tests successfully on macos-15. Linux and Windows passed on their first attempts, including Docker integration on Linux. The dependent release build passed. The run completed successfully at 12:55:42 UTC.
