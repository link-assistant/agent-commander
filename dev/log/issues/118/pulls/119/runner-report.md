### Description

An intermittent resolution failure affected both the Actions cache service and Cargo on a hosted Intel Mac. This happened after runner allocation, independently of the ARM queue delay in #15291. Could you check whether this worker had a resolver or connectivity problem?

### Platforms affected

- [x] GitHub Actions - Standard Runners

### Runner images affected

- [x] macOS 26

### Image version and build link

macos-26-intel, 20261215.0952.1, macOS 26.7.3 (25G342). [Job 162486942129](https://github.com/link-assistant/agent-commander/actions/runs/52506887630/job/162486942129), December 29, 2026, 12:25–12:30 UTC. The matrix display name shows the original ARM job. The requested label and setup log identify the actual retry image.

### Is it regression?

Unknown. The same workflow on the preceding main revision [ran successfully on macos-26-intel](https://github.com/link-assistant/agent-commander/actions/runs/52493006244/attempts/3).

### Expected behavior

Resolve the cache service and index.crates.io so dependency installation can finish.

### Actual behavior

At 12:27:00 UTC actions/cache reported GetCacheEntryDownloadURL ENOTFOUND (job log line 435). npm ci subsequently succeeded. At 12:28:17, 12:28:48 and 12:29:22 Cargo warned that it could not resolve index.crates.io. At 12:30:13 it exhausted retries fetching config.json and exited 101 before compilation (lines 487–503). Linux and Windows passed with the same lockfile.

### Repro steps

The original job is linked above. Here is a smaller workflow to exercise both paths on a fresh hosted worker. The issue is intermittent and may require multiple allocations.

```yaml
name: macOS cache and registry check
on: workflow_dispatch
permissions:
  contents: read
jobs:
  fetch:
    runs-on: macos-26-intel
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v7
        with:
          repository: link-assistant/agent-commander
          ref: a06f76d0c5b2613507f420174da3bf277292d664
          persist-credentials: false
      - uses: actions/cache/restore@v6
        with:
          path: ~/.cargo/registry
          key: macos-dns-probe-${{ github.run_id }}
      - run: cargo fetch --locked --manifest-path rust/Cargo.toml
```

### Workaround and suggested fix

Rerun only the affected job on a fresh worker after checking that no tests ran. A warm registry cache can also avoid some requests. Consider checking resolver readiness before registering the runner, using a bounded lookup of the cache endpoint and an external package registry, recording only success/error category and latency. Quarantine workers with persistent failures or route this to the hosted network team if it is outside image provisioning.
