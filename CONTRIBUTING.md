# Contributing to agent-commander

Thank you for your interest in contributing! This document provides guidelines and instructions for contributing to this project.

## Project Structure

This is a multi-language project with both JavaScript/TypeScript and Rust implementations:

```
.
├── .github/workflows/    # GitHub Actions CI/CD
├── js/                   # JavaScript/TypeScript implementation
│   ├── src/              # Source code
│   ├── test/             # Tests
│   ├── examples/         # Usage examples
│   └── .changeset/       # JS changelog fragments
├── rust/                 # Rust implementation
│   ├── src/              # Source code
│   └── changelog.d/      # Rust changelog fragments
├── scripts/              # Shared and language-specific scripts
│   ├── js/               # JS-specific scripts
│   ├── rust/             # Rust-specific scripts
│   └── shared/           # Shared scripts
├── docs/                 # Documentation
├── .pre-commit-config.yaml  # Pre-commit hooks
├── CONTRIBUTING.md       # This file
├── LICENSE               # Unlicense (public domain)
└── README.md             # Project README
```

## Development Setup

### JavaScript/TypeScript

1. **Install Node.js** (22.13 or later required)

2. **Install dependencies**

   ```bash
   cd js
   npm install
   ```

3. **Run quality checks**

   ```bash
   npm run lint           # Run ESLint
   npm run format:check   # Check Prettier formatting
   npm run check:duplication  # Check for code duplication
   npm test               # Run tests
   ```

### Rust

1. **Install Rust**

   Install Rust using rustup (if not already installed):

   ```bash
   curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
   ```

2. **Install development tools**

   ```bash
   rustup component add rustfmt clippy
   ```

3. **Build the project**

   ```bash
   cd rust
   cargo build
   ```

4. **Run quality checks**

   ```bash
   # Format code
   cargo fmt

   # Run Clippy lints
   cargo clippy --all-targets --all-features

   # Check file sizes
   node ../scripts/rust/check-file-size.mjs

   # Run all checks together
   cargo fmt --check && cargo clippy --all-targets --all-features && node ../scripts/rust/check-file-size.mjs
   ```

5. **Run tests**

   ```bash
   cargo test --all-features --verbose
   cargo test --doc --verbose
   ```

### Pre-commit Hooks (Optional but Recommended)

Install the JavaScript dependencies and the pre-commit hooks to run lint, formatting, and Rust checks before committing:

```bash
npm ci --prefix js
pip install pre-commit
pre-commit install
```

## Development Workflow

1. **Create a feature branch**

   ```bash
   git checkout -b feature/my-feature
   ```

2. **Make your changes**

   - Write code following the project's style guidelines
   - Add tests for any new functionality
   - Update documentation as needed

3. **Add a changelog fragment**

   For JavaScript changes:
   ```bash
   # Create a changeset file in js/.changeset/
   cd js && npx changeset
   ```

   For Rust changes:
   ```bash
   # Create a new file in rust/changelog.d/
   touch rust/changelog.d/$(date +%Y%m%d_%H%M%S)_description.md
   ```

   Edit the file with your changes (see rust/changelog.d/README.md for format).

4. **Commit your changes**

   ```bash
   git add .
   git commit -m "feat: add new feature"
   ```

5. **Push and create a Pull Request**

   ```bash
   git push origin feature/my-feature
   ```

## Code Style Guidelines

### JavaScript/TypeScript

- ESLint and Prettier for code quality and formatting
- jscpd for duplicate code detection
- Follow existing patterns in the codebase

### Rust

This project uses:

- **rustfmt** for code formatting
- **Clippy** for linting with pedantic and nursery lints enabled
- File size limit of 1000 lines per file

#### Code Standards

- Follow Rust idioms and best practices
- Use documentation comments (`///`) for all public APIs
- Write tests for all new functionality
- Keep functions focused and reasonably sized
- Keep files under 1000 lines
- Use meaningful variable and function names

## Testing Guidelines

### JavaScript

```bash
cd js
npm test              # Run all tests
bun run test:bun      # Run with Bun
deno test --allow-read --allow-run --allow-env --allow-net --allow-sys=osRelease test/**/*.test.mjs  # Run with Deno
```

### Rust

```bash
cd rust
cargo test --all-features --verbose    # Run all tests
cargo test --doc --verbose             # Run doc tests
cargo test test_name                   # Run specific test
```

## Changelog Management

This project uses fragment-based changelog systems:

### JavaScript (Changesets)

The JS package uses [Changesets](https://github.com/changesets/changesets):

```bash
cd js
npx changeset  # Create a new changeset interactively
```

### Rust (Changelog Fragments)

The Rust package uses a custom fragment system similar to [Scriv](https://scriv.readthedocs.io/):

```bash
# Create a fragment
touch rust/changelog.d/$(date +%Y%m%d_%H%M%S)_description.md
```

Fragment format:
```markdown
---
bump: patch
---

### Fixed
- Description of bug fix
```

See `rust/changelog.d/README.md` for detailed instructions.

## Pull Request Process

1. Ensure all tests pass locally
2. Update documentation if needed
3. Add a changelog fragment for user-facing changes
4. Ensure the PR description clearly describes the changes
5. Link any related issues in the PR description
6. Wait for CI checks to pass
7. Address any review feedback

Pushes to a pull request run lint and Linux tests for affected packages. Mark the pull request ready for review to run the full platform and runtime matrices, including Docker integration and the Rust release build. To run the full matrices for a new revision, mark the pull request ready again or dispatch the JavaScript and Rust workflows with the default `checks` mode on that branch. The `checks` mode has no release jobs.

CI scans pull request commits for secrets and audits both package lockfiles on a weekly schedule. Rust package and shared changes also run the lockfile audit before tests. Fix advisory warnings in the dependency graph. CI uses the committed lockfile.

A workflow job must declare a timeout of at most 30 minutes. Validate job timeouts locally with `ruby scripts/shared/check-workflow-jobs.rb .github/workflows`.

Node and Bun default to 30 seconds per test in the package scripts. Give independent CLI scenarios separate tests so they never share a startup deadline. Set `CLI_TEST_DEBUG=1` to print discovery timings without configuration values. Run `bash experiments/issue-118-slow-cli.sh` from the repository root to simulate slow startup under Bun’s original five-second limit.

The runner recovery workflow retries failed jobs at most twice. GitHub must confirm runner acquisition failure and all other jobs must have succeeded or been skipped. The three JavaScript suites share one macOS worker. Node and Deno use the npm install, then Bun installs its own dependencies. Linux and Windows run each runtime separately.

Both packages start on `macos-15`. Automated retries use `macos-26-intel` and then `macos-15-intel`. This tries a different image and architecture after a capacity failure. The matrix name shows the primary label. Check the job’s requested labels to see the actual runner. Manual retries keep the original image. If GitHub confirms another missed allocation on the last automatic attempt, recovery posts a notice with the command to retry the failed jobs when capacity returns. Check that the revision is still current before retrying a release. Enable runner debug logging or set `GITHUB_API_DEBUG=1` locally to trace API requests and requested runner labels.

Leave package versions to the release workflow. Add a new note with a description and a major, minor or patch bump. Validate pending notes from the repository root with `node scripts/shared/release-fragments.mjs js` or `node scripts/shared/release-fragments.mjs rust`.

A planned release checks publishing access before the full matrix starts. npm uses trusted publishing. For crates.io, CI uses `CARGO_REGISTRY_TOKEN` or `CARGO_TOKEN` when configured. To use trusted publishing, register `rust.yml` with crates.io and set the repository variable `CRATES_IO_TRUSTED_PUBLISHING=true` or remove both tokens. The scope probe sends metadata without a crate archive. CI checks package size before uploading. Pull-request runs and the manual `checks` mode skip release credentials.

Both automatic and instant releases verify the public registry entry and the downloaded archive before creating the GitHub release. The check compares the name, version and registry checksum and rejects yanked crates. Registry propagation can take several minutes. CI retries anonymous reads for up to 25 minutes on npm and 10 minutes on crates.io. A failed lookup never triggers another upload.

To diagnose a delay, check out the release commit and run `node ../scripts/shared/package-check.mjs verify js` from `js/` or `node ../scripts/shared/package-check.mjs verify rust` from `rust/`. Set `PACKAGE_CHECK_DEBUG=1` to log the public URLs and HTTP status codes. Once the download succeeds, rerun the failed release job to resume the original version.

A placeholder-only pull request skips package jobs. A placeholder commit on a branch with earlier code changes still uses the fast tier so pending or failing checks on that code cannot disappear. On `main`, package selection compares the current tree with the last successful ancestor for each workflow. If a green ancestor cannot be verified, both packages are selected. Releases for affected packages require the full checks.

## Release Process

This project uses automated releases through GitHub Actions:

### JavaScript

- Releases are triggered automatically when changesets are merged to main
- Or manually via workflow dispatch

### Rust

- Releases are triggered automatically when changelog fragments are merged to main
- Version bumping is determined by the bump type in changelog fragments
- Releases include GitHub release creation and crates.io publishing

## Getting Help

- Open an issue for bugs or feature requests
- Use discussions for questions and general help
- Check existing issues and PRs before creating new ones

## Code of Conduct

- Be respectful and inclusive
- Provide constructive feedback
- Focus on what is best for the community
- Show empathy towards other community members

Thank you for contributing!
