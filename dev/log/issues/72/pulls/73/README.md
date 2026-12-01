# Issue #72 / PR #73: false positives, false negatives, warnings and errors in CI/CD

Issue: https://github.com/link-assistant/agent-commander/issues/72
Pull request: https://github.com/link-assistant/agent-commander/pull/73

## Files in this directory

| File                          | Content                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------- |
| `issue-72.json`, `pr-73.json` | Issue and pull request as fetched with `gh` at the start of the work                  |
| `runs.json`                   | The recent workflow runs of the repository (all branches)                             |
| `ci-logs/run-*.log.gz`        | Full logs of every failed run and of both runs of the release push `4961ca2`          |
| `ci-logs/jobs-*.json`         | Job lists of the same runs (`runner_name`, `steps`, `conclusion`)                     |
| `annotations-summary.txt`     | Every check annotation of the runs, counted                                           |
| `*-before.txt`                | actionlint, zizmor and ESLint on `main` (`6ebe4a2`) before this PR                    |
| `*-after.txt`                 | actionlint, zizmor, ESLint, shellcheck and `npm audit` on this branch after the fixes |

## Requirements

| #   | Requirement (issue #72)                                                           | Where it is met                                                              |
| --- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 1   | Find and fix every false positive, false negative, warning and error in CI/CD     | Sections "Root causes" and "Before / after" below                            |
| 2   | Investigate the failed Rust run 46487138734 and the "passing" JS run 46487138748  | Root causes 1 and 2                                                          |
| 3   | Compare all workflows and scripts with the JS, Rust and Python pipeline templates | Section "Template comparison"                                                |
| 4   | Report a template issue when a template shares a problem                          | link-foundation/python-ai-driven-development-pipeline-template#180           |
| 5   | Follow hive-mind `docs/CI-CD-BEST-PRACTICES.md`                                   | Pinned runners, timeouts, permissions, `npm ci`, audit, linting of workflows |
| 6   | Collect logs and a deep case study in `./dev/log/issues/72/pulls/73`              | This directory                                                               |
| 7   | Add debug output, off by default                                                  | `CHECKED_COMMAND_DEBUG`, `GITHUB_API_DEBUG`                                  |
| 8   | Apply each fix everywhere it applies                                              | Every workflow, every release script, both lockfile consumers (npm, Deno)    |

## Timeline (UTC)

- 2026-11-29 18:24: push `94c6d6f` to `main`. Both pipelines succeed.
- 2026-11-30 16:05 to 16:24, branch `issue-70-be93c255d99f`:
  - Runs 46457769728 and 46457769943 fail because the `macos-latest` jobs were never acquired (`runner_name: null`, 0 steps, conclusion `cancelled`).
  - Runs 46460600454 and 46460601199 fail for real:
    - `rust/src/lib.rs` had 1011 lines, over the 1000-line limit.
    - The bun tests on Windows failed. `ea8235c` fixed them.
  - Both real failures are true positives and were fixed on that branch.
- 2026-11-30 18:41: push `4961ca2` (merge of PR #71) to `main`.
  - **Rust CI/CD 46487138734 fails.** `Rust Test (macos-latest)` was not acquired: "The job was not acquired by Runner of type hosted even after multiple attempts". Nothing reran it, so `Rust Build`, `Rust Release` and `Rust Instant Release` were skipped and the Rust release of that push never happened.
  - **JavaScript CI/CD 46487138748 "succeeds".** In `JS Release`, `changeset version` died with `Error: spawn deno ENOENT` (`ci-logs/run-46487138748.log.gz` line 9024, read with `zcat`). The script carried on regardless and committed a half-applied version bump. That is a false negative.
- 2026-12-01 06:59: issue #72 is opened.

## Root causes

### 1. A job without a runner fails the run, and nothing retries it (Rust run 46487138734)

GitHub sometimes never assigns a hosted runner, which happens most often for macOS. The job then has no runner, no steps and conclusion `cancelled` or `failure`. No code ran, but the run fails and every job that `needs:` it is skipped.

Contributing factors:

- The matrix used the floating `macos-latest`, `windows-latest` and `ubuntu-latest` labels.
- No job had `timeout-minutes`.

Fixes:

- Port of the JS template's rerun:
  - `.github/workflows/rerun-unacquired.yml`
  - `scripts/shared/rerun-unacquired.mjs`
  - `scripts/shared/github-api.mjs`
  - test: `js/test/rerun-unacquired.test.mjs`
- When a watched workflow fails and every failed job is unacquired, the rerun job reruns the failed jobs. It does this at most up to attempt 3, and never when a job ran steps and failed.
- Runners are pinned to `ubuntu-24.04`, `macos-15` and `windows-2025`.
- Every job has a `timeout-minutes`.

### 2. Release scripts ignored command failures (JS run 46487138748, a false negative)

Two defects combined:

1. **`changeset version` spawned `deno`.**
   - changesets 3 with `format: "auto"` formats with Deno when a `deno.json` exists.
   - `js/deno.json` exists, but the release job has no Deno, hence `spawn deno ENOENT`.
   - Fix: `"format": "prettier"` in `js/.changeset/config.json`. The JS template does the same.
2. **command-stream resolves on a non-zero exit.**
   - command-stream's `errexit` is off by default, so `await $\`npx changeset version\`` never throws.
   - The release script went on to commit and push a half-applied bump.
   - The changesets it left behind caused the duplicated `js/CHANGELOG.md` entries of 0.13 to 0.15.
   - Fixes:
     - `scripts/shared/checked-command.mjs` (`checked()`, `assertCommandSucceeded()`) now wraps every release-script command whose failure must stop the release.
     - `detect-code-changes` no longer swallows `git` errors.
     - The changelog was de-duplicated with `experiments/dedupe-js-changelog.py`.
     - Dead `format-github-release.mjs` and the stale changeset were removed.
   - Test: `js/test/checked-command.test.mjs` replays the result shape of the failed run.

### 3. Checks that only warned (false positives of a green run)

- **Missing changeset or changelog fragment**: the check only printed a warning. It also counted a changeset already on `main`. Now:
  - It counts only files the PR _adds_ (`git diff --diff-filter=A origin/$BASE...HEAD`) and fails when there are none.
  - The Rust check applies only when `rust/src`, `rust/tests` or `Cargo.toml` changed.
- **ESLint**: 32 warnings (complexity, unused variables, `require-await`) never failed lint. The complex functions were split, so there are 0 warnings, and `npm run lint` runs `eslint . --max-warnings 0`.
- **npm audit**: the release log reported "9 vulnerabilities (2 critical)" and nothing failed.
  - `npm audit fix` resolved the minimatch and @humanfs advisories.
  - `cross-spawn@7.0.6` (GHSA-ghv9-86vm-4v8m) is pinned exactly by command-stream 2.x and 3.0. Upstream tracks it as link-foundation/command-stream#242. An `overrides` entry replaces it with `^7.1.2`.
  - The lint job now runs `npm audit --audit-level=high`.
- **`npm install` in CI** let the lockfile drift silently. Every job now uses `npm ci`.

### 4. Warnings printed on every run

| Warning                                                                                       | Cause                                                                                                                                                    | Fix                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `npm warn install-scripts node-pty@1.1.0 ... not yet covered by allowScripts` (every npm job) | npm 11 wants an explicit decision for every install script                                                                                               | `"allowScripts": { "node-pty@1.1.0": true }` in `js/package.json`. Unlike the template, which denies it, this package **needs** the PTY: `captureAgentTui` loads it, and denying it made 14 TUI tests fail locally |
| Deno `Ignored build scripts for packages: npm:node-pty@1.1.0` (every Deno job)                | With `"nodeModulesDir": "none"` Deno cannot run lifecycle scripts, and it does not read npm's `allowScripts`                                             | `"allowScripts": { "deny": ["npm:node-pty@1.1.0"] }` in `js/deno.json`. The PTY tests are already skipped under Deno                                                                                               |
| Deno `Unsupported compiler options ... allowJs`                                               | Deno 2 always accepts JS                                                                                                                                 | Removed `compilerOptions.allowJs`                                                                                                                                                                                  |
| git `hint: Using 'master' as the name for the initial branch` (29 times)                      | checkout runs `git init` without a default branch                                                                                                        | `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0`/`GIT_CONFIG_VALUE_0` set `init.defaultBranch=main` in every workflow                                                                                                         |
| actionlint: 27 shellcheck findings                                                            | unquoted `$GITHUB_OUTPUT`, unbraced variables, `echo >> file` sequences                                                                                  | Fixed in the workflows; actionlint now reports 0                                                                                                                                                                   |
| zizmor: 141 findings (63 high)                                                                | unpinned third-party actions, `${{ }}` expanded inside `run:`, credentials persisted, no top-level `permissions`, unscoped npm fallbacks in the E2E jobs | Hash pins under `.github/zizmor.yml`; values passed through `env:`; `persist-credentials: false` except in the four jobs that push; `permissions: contents: read`; only the official `@google/gemini-cli`          |

`js/test/install-scripts.test.mjs` checks that `package.json` and `deno.json` decide on every install script in the lockfile. Without the two fixes, it fails.

### 5. Nothing linted the workflows themselves

`.github/workflows/workflows.yml` now runs three linters on every change to `.github/**` or shell scripts:

- actionlint 1.7.12, pinned by digest
- shellcheck-py 0.11.0.1
- zizmor 1.30.1

## Before / after

| Check                           | Before (`main` 6ebe4a2)                                   | After (this branch)                      |
| ------------------------------- | --------------------------------------------------------- | ---------------------------------------- |
| actionlint                      | 27 findings                                               | 0 (`actionlint-after.txt`)               |
| zizmor (`--min-confidence low`) | 141 findings: 63 high, 17 medium, 25 low, 6 informational | 0 (`zizmor-after.txt`)                   |
| shellcheck on `*.sh`            | not run in CI                                             | 0, run in CI                             |
| ESLint                          | 32 warnings, exit 0                                       | 0 warnings with `--max-warnings 0`       |
| `npm audit`                     | 9 vulnerabilities (2 critical), not run as a gate         | 0, gate at `high`                        |
| npm / Deno install warnings     | on every JS job                                           | none                                     |
| Tests                           | node 482, bun 482, deno 445 + 22 ignored                  | node 485, bun 485, deno 448 + 22 ignored |

## Template comparison

The templates were checked at:

| Template                                       | Commit                 |
| ---------------------------------------------- | ---------------------- |
| js-ai-driven-development-pipeline-template     | `8e72538` (2026-11-21) |
| rust-ai-driven-development-pipeline-template   | `1d29f55` (2026-11-23) |
| python-ai-driven-development-pipeline-template | `7a05d05` (2026-11-22) |

| Problem found here                         | JS template                    | Rust template                                      | Python template                                                            |
| ------------------------------------------ | ------------------------------ | -------------------------------------------------- | -------------------------------------------------------------------------- |
| Unacquired jobs never rerun                | has `rerun-unacquired.yml`     | has `rerun-infrastructure-failures.yml`            | **missing**, reported as python-template#180                               |
| changesets `format: auto` spawns Deno      | `format: prettier`             | n/a                                                | n/a                                                                        |
| Command failures ignored by command-stream | checked                        | n/a (rust-script helpers check `status.success()`) | n/a (`subprocess.run` with `check=True` or an explicit `returncode` check) |
| Missing changeset only warns               | `validate-changeset.mjs` fails | fragment check fails                               | n/a                                                                        |
| Lint warnings never fail                   | `--max-warnings 0`             | `-D warnings`                                      | ruff has no warning level                                                  |
| Floating runner labels, no timeouts        | pinned, timeouts               | pinned, timeouts                                   | pinned, timeouts                                                           |
| Workflows not linted                       | `workflows.yml`                | `workflows.yml`                                    | `workflows.yml`                                                            |
| npm audit not a gate                       | `security.yml` npm-audit       | n/a                                                | audits the action's npm lock                                               |
| node-pty `allowScripts`                    | denies (not needed there)      | n/a                                                | n/a                                                                        |

The JS template runs `macos-15` and the Rust template `macos-26`. This repository follows the JS template (`macos-15`) for both languages, so both pipelines use one macOS image. Neither label is wrong, so nothing was reported.

## Libraries and tools that help

- [actionlint](https://github.com/rhysd/actionlint): type-checks workflow expressions and runs shellcheck on `run:` blocks.
- [zizmor](https://github.com/zizmorcore/zizmor): static security analysis of workflows (template injection, credential persistence, unpinned actions, excessive permissions).
- [shellcheck-py](https://pypi.org/project/shellcheck-py/): a pinned shellcheck binary installed through pip.
- `npm audit`, the `overrides` field, and the `allowScripts` field of npm 11.
- `command-stream`'s `errexit` (`set -e` semantics) as an alternative to `checked()`.

## Debug output (off by default)

| Variable                  | Effect                                                         |
| ------------------------- | -------------------------------------------------------------- |
| `CHECKED_COMMAND_DEBUG=1` | Logs the exit status of every command wrapped with `checked()` |
| `GITHUB_API_DEBUG=1`      | Logs every GitHub API request of `rerun-unacquired.mjs`        |
