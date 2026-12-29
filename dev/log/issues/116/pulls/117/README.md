# Why the npm 0.24.0 release check failed

[Issue 116](https://github.com/link-assistant/agent-commander/issues/116) · [PR 117](https://github.com/link-assistant/agent-commander/pull/117)

The upload succeeded. The last anonymous GET failed **42 seconds before** the publication time recorded by npm. The release check allowed 30 seconds for a process that took about 75 seconds from Changesets' acknowledgment to the registry timestamp. A second defect let GitHub announce the release while the download still returned 404.

## Evidence and sequence

All times are UTC. Log line numbers refer to the decompressed files in `ci-logs/`. The numbered TSVs list jobs. Attempt tables also include the requested runner label and step count. Numbered JSONL files contain GitHub annotations. The issue, initial PR, branch, comment, review and sub-issue snapshots record the scope at intake. No sub-issues or additional review requirements were present then.

| Time | Event and evidence |
| --- | --- |
| Dec 28 2026 20:46:10 | Merge 5486389 triggered JS, Rust, workflows and secret scanning. See `main.json`, [workflows](https://github.com/link-assistant/agent-commander/actions/runs/52382192717) and [secret scan](https://github.com/link-assistant/agent-commander/actions/runs/52382192816). Both passed. |
| 20:46:47–21:01:48 | [JS attempt 1](https://github.com/link-assistant/agent-commander/actions/runs/52382192743/attempts/1) lost macos-15 before step one. Job 162025623194 has a capacity notice and a hosted runner acquisition failure. Recovery 52384816425 retried it (lines 168–169). |
| 21:02:02–21:17:03 | Attempt 2 lost macos-15-intel with zero steps (162034331683). Its ZIP is empty. Recovery 52387425023 retried it (168–169). The three skipped recovery runs for successful workflows produced no job logs. |
| 21:04:23 | [Rust](https://github.com/link-assistant/agent-commander/actions/runs/52382192731) completed. Its macOS job received a capacity notice but passed. Crate 0.15.2 passed the anonymous download check (8496). |
| 21:22:39–21:33:50 | JS attempt 3 ran Node, Deno and Bun on macos-26-intel (162043242797). The matrix name still says macos-15. All platform suites passed. |
| 21:34:17 | [JS Release](https://github.com/link-assistant/agent-commander/actions/runs/52382192743/job/162052677559) packed 220830 bytes (10604). The lookup before the first write printed npm error E404 (10616–10630). Absence was expected at this point. |
| 21:34:21.825–21:34:23.837 | Changesets reported success (10641–10646). The workflow created [js_0.24.0](https://github.com/link-assistant/agent-commander/releases/tag/js_0.24.0) for 582ac7a (10655), then started the download check. |
| 21:34:54.208 | The final tarball request returned HTTP 404 (10672) and Node exited 1 (10678). [Recovery](https://github.com/link-assistant/agent-commander/actions/runs/52390443746) correctly declined to replay a job that ran steps (169). |
| 21:35:36.545 | [npm metadata](https://registry.npmjs.org/agent-commander) records version 0.24.0, 74.72 seconds after acknowledgment. See `npm.json`. The exact instant at which each cache served the archive and npm's internal processing cause are unknown. |
| Dec 29 08:40:04–08:43:37 | Issue opened, then draft PR. Rechecking both public packages later produced the original sizes and matching digests (`crates.json`, `verification/downloads.txt`). |
| 08:53:51–08:54:22 | First implementation 9051160 exposed a separate [format failure](https://github.com/link-assistant/agent-commander/actions/runs/52485741044) at lines 832–834. Prettier rejected double quotes in the JS changeset. The manual generator used the same style and a changeset-only PR skipped lint. |

Review of job outcomes, annotations and emitted warnings and errors found the capacity notices, cancellations, expected npm lookup output and failed verification above. Printed shell commands containing error annotations and test names about failures were checked against step outcomes. Conditional skips include manual dispatch, path filters and PR-only checks. There was no second application test failure to suppress. The macOS behavior matches [the hosted capacity report](https://github.com/actions/runner-images/issues/15291). Existing recovery rotated runners successfully. Keeping its bounded retries preserves macOS coverage and avoids rerunning real failures.

## Requirements, choices and checks

| Requirement | Cause, options and action | Verification |
| --- | --- | --- |
| Fix false failures and warnings | An expected missing version printed as an npm error. The old 0/5/15/30 second checks expired too early. A fixed sleep would penalize fast releases. Use an anonymous exact GET before npm publish and poll immediately after upload with backoff from 2 to 30 seconds, up to 25 minutes for npm and 10 for crates.io. Each request cycle has a 15 second cap. The JS writer now has 30 minutes including setup. | The 75 second fixture also delays the archive after metadata becomes available. Permanent 404 and 503 fixtures terminate. `PACKAGE_CHECK_DEBUG=1` or Actions debug prints URL and status on demand. |
| Prevent false success | A successful HTTP status and nonempty gzip alone could describe another package. Check name, version, expected public URL, anonymous access, compressed size, decompression and [npm SHA-512 integrity](https://docs.npmjs.com/cli/v11/commands/npm-publish/) or crates.io SHA-256 checksum. Require an unyanked crate. Only a verified download unlocks the GitHub release. | Mocks cover wrong identity, content, checksum, empty gzip, access denial, yanking and propagation. Real anonymous reads verified the two releases without credentials. |
| Apply throughout both release pipelines | Blind upload retries can repeat an accepted write. Only explicit absence permits npm upload. Recheck after a connection failure. A lost response, staged conflict or duplicate goes to verification. Fail on invalid registry lists. Reserve yanked numbers when choosing versions. Use one verifier in both automatic and instant paths in both workflows. | Publish mocks count writes, Cargo fixtures preserve unrelated errors, release selection skips a yanked patch, and workflow tests enforce all four gates. |
| Catch formatting errors before merge | Format generated markdown with locked Prettier and lint fragment-only PRs. Correct the new patch note. Keep package tests scoped. | `release-fragments.test.mjs` checks the manual workflow and PR gate. Both release notes and full JS formatting passed locally. |
| Compare every file, use all three templates in priority order and report shared defects | Rebuild the inventory below, map workflows and scripts by purpose and adapt relevant protections. Keep both patch releases, fixes, tests and evidence in PR 117. | `inventory.tsv.gz`, template reproducer, three linked reports below and `upstream.jsonl`. |
| Follow the [Hive Mind guide](https://github.com/link-assistant/hive-mind/blob/0076dd113f08b9036d262848cfa8843a9ef8ba85/docs/CI-CD-BEST-PRACTICES.md) | Retain merge-result checks, fast synchronization checks, full readiness matrices, validation before builds, pinned runners, size and formatting limits, secret and lockfile checks, release preflight, scoped permissions and serialized writers. Separate infrastructure failures from release failures. | Workflow job validator, script tests, recovery tests, release fragments and hosted PR checks. No container distribution target exists here. |

## Full-tree comparison

The existing comparison script checks every downloaded blob against its recursive GitHub tree, rejects truncated trees and compares local index hashes. Each row records path, Git blob, area, local candidate and match status. The 980 local paths exclude this evidence directory. A path mismatch requires looking at behavior because this repository shares helpers between two packages.

| Priority and pinned tree | Files | Under .github or scripts | Workflows | Application |
| --- | ---: | ---: | ---: | --- |
| [JS](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/tree/454b633e495d842b9911106d26b712f3a43e50f6) | 584 | 108 | 9 | `publish-retry.mjs` budgets for an observed 874 second lag. Adopt staged conflict handling and independent reads, `npm-registry.mjs` identity checks and `create-manual-changeset.mjs` formatting. A simulated reset repeated the write in the template. [Report 414](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/issues/414). |
| [Rust](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/tree/fd2360a303c49fbc7d665995f39765dbeede90eb) | 396 | 94 | 9 | Use the ten minute window from `wait-for-crate.rs` and version list validation from `registry.rs`. The sparse index cannot prove the actual download. The exact API supplies the checksum and yank status. Source inspection found both template checks can accept yanked versions. [Report 362](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/issues/362) includes a proposed test. |
| [Python](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/tree/d22a817e26884b15314a2244057d44caa358c09f) | 355 | 62 | 8 | Reuse the monotonic deadline in `check_release.py`. Mocking an unrelated HTTP 200 with no files passed both template predicates. [Report 236](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/issues/236). Python here provides helpers and fixtures, with no PyPI release. |
| Local | 980 | 52 | 7 | `js.yml` and `rust.yml` share registry, git and change detection scripts. `workflows.yml` runs actionlint, ShellCheck, zizmor, Python compilation and script tests. `secrets.yml`, `rerun-unacquired.yml` and the Gemini and Qwen checks retain their separate triggers. |

The templates split release, dependency audits, security, documentation, links, workflow lint and runner recovery across files. Here lockfile audits and documentation checks also run within language workflows and script tests. Local links can be checked without live web availability. Example apps, JS-first migration gates, desktop releases, Docker publishing, artifact transport, Pages and Dependabot health require corresponding products or configuration. Copying those jobs would introduce unrelated targets. Existing capacity reports [JS 408](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/issues/408) and [Rust 359](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/issues/359) cover the runner problem.

[p-retry](https://github.com/sindresorhus/p-retry) offers exponential backoff and a time limit. These checks also run from Rust jobs without an npm install. Node's built-in fetch, abort signals, timers, hash and streaming gzip support plus the repository's HTTP error classifier keep the scripts dependency-free. The release check requires an exact public archive, so simply accepting a successful upload or waiting for a registry index entry would leave a gap.

## Reproduce without publishing

From the repository root run the commands below. For the original failure, run the new package-check tests with the workflow files and implementation at 582ac7a. `verification/red.txt` records the original failures and the later fragment regression. `verification/retry-red.txt` records the two remaining failure cases at f1f620c. `verification/green.txt` records 99 passing checks after the changes. The local checkout prefix was removed from stack traces.

```sh
node --test --test-concurrency=1 scripts/*/*.test.mjs js/test/{rerun-unacquired,*release*}.test.mjs
ruby scripts/shared/check-workflow-jobs.rb .github/workflows
shellcheck scripts/rust/publish.sh experiments/issue-116-registry.sh
(cd js && PACKAGE_CHECK_DEBUG=1 node ../scripts/shared/package-check.mjs verify js)
(cd rust && PACKAGE_CHECK_DEBUG=1 node ../scripts/shared/package-check.mjs verify rust)
```

To repeat the comparison, put the recursive trees at DIR/{js,rust,python}.json and the matching extracted sources at DIR/{js,rust,python}. Use the pinned revisions above. Run `python3 experiments/issue-105-compare.py DIR dev/log/issues/116/pulls/117` and `bash experiments/issue-116-registry.sh DIR`. The latter simulates npm and PyPI operations. See `verification/template.txt` and the three saved report bodies. No release was published during testing.
