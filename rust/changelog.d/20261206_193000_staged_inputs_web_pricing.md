---
bump: minor
---

### Added

- Per-run staged input files, including extracted PDF text where available.
- Built-in web tool controls and caller-supplied Codex token pricing.

### Fixed

- Reject oversized Claude structured-output schemas before the process starts.
- Update Tokio to 1.54.1 and refresh the lockfile to use the patched Rustix release.
