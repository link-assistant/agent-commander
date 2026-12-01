"""One-off script used for issue #72: harden rust.yml and js.yml.
Every replacement asserts its expected count so a drift is loud."""
import re, sys, pathlib

def sub(text, old, new, count):
    n = text.count(old)
    if n != count:
        sys.exit(f"expected {count} of {old!r}, found {n}")
    return text.replace(old, new)

DTOLNAY = ("uses: dtolnay/rust-toolchain@683b588c487a69d01f6c6ddf40f036ff682cc2c8 # safely handle action inputs (#187)")
CPR = "uses: peter-evans/create-pull-request@3ffccacd46053766916f087ce41d627c0b8cf2d1 # v8.1.3"
PERMS = "\n# Least privilege: jobs that push or publish ask for more below.\npermissions:\n  contents: read\n"
TIMEOUT_RE = re.compile(r"(?m)^(  [a-z0-9-]+:\n    name: [^\n]+\n)")

def add_timeouts(text, minutes):
    def rep(m):
        job = m.group(0).split(":")[0].strip()
        return m.group(1) + f"    timeout-minutes: {minutes.get(job, 15)}\n"
    return TIMEOUT_RE.sub(rep, text)

root = pathlib.Path(sys.argv[1])

# ---------------- rust.yml ----------------
p = root / ".github/workflows/rust.yml"
t = p.read_text()
t = sub(t, "\nenv:\n  CARGO_TERM_COLOR", PERMS + "\nenv:\n  CARGO_TERM_COLOR", 1)
t = sub(t, "os: [ubuntu-24.04, macos-latest, windows-latest]", "os: [ubuntu-24.04, macos-15, windows-2025]", 1)
t = sub(t, "uses: dtolnay/rust-toolchain@stable", DTOLNAY + "\n        with:\n          toolchain: stable", 5)
# steps that already had a `with:` under dtolnay would now have two; merge them
t = t.replace("toolchain: stable\n        with:\n", "toolchain: stable\n")
t = sub(t, "uses: peter-evans/create-pull-request@v8", CPR, 1)
t = sub(t, 'CHANGED_FILES=$(git diff --name-only origin/${{ github.base_ref }}...HEAD)',
        'CHANGED_FILES=$(git diff --name-only "origin/${BASE_REF}...HEAD")', 1)
t = sub(t, '      - name: Check for changelog fragments\n        working-directory: rust\n        run: |',
        '      - name: Check for changelog fragments\n        working-directory: rust\n        env:\n          BASE_REF: ${{ github.base_ref }}\n        run: |', 1)
t = sub(t, 'run: node ../scripts/rust/version-and-commit.mjs --bump-type "${{ steps.bump_type.outputs.bump_type }}"',
        'env:\n          BUMP_TYPE: ${{ steps.bump_type.outputs.bump_type }}\n        run: node ../scripts/rust/version-and-commit.mjs --bump-type "$BUMP_TYPE"', 1)
t = sub(t, 'run: node ../scripts/rust/version-and-commit.mjs --bump-type "${{ github.event.inputs.bump_type }}" --description "${{ github.event.inputs.description }}"',
        'env:\n          BUMP_TYPE: ${{ github.event.inputs.bump_type }}\n          DESCRIPTION: ${{ github.event.inputs.description }}\n        run: node ../scripts/rust/version-and-commit.mjs --bump-type "$BUMP_TYPE" --description "$DESCRIPTION"', 1)
t = sub(t, '''          RELEASE_VERSION="${{ steps.version.outputs.new_version }}"
          if [ -z "$RELEASE_VERSION" ]; then
            RELEASE_VERSION="${{ steps.current_version.outputs.version }}"
          fi''', '''          RELEASE_VERSION="$NEW_VERSION"
          if [ -z "$RELEASE_VERSION" ]; then
            RELEASE_VERSION="$CURRENT_VERSION"
          fi''', 1)
t = sub(t, '''        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
        working-directory: rust
        run: |
          PACKAGE_NAME=$(grep '^name = ' Cargo.toml | head -1 | sed 's/name = "\\(.*\\)"/\\1/')
          RELEASE_VERSION="$NEW_VERSION"''', '''        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          NEW_VERSION: ${{ steps.version.outputs.new_version }}
          CURRENT_VERSION: ${{ steps.current_version.outputs.version }}
        working-directory: rust
        run: |
          PACKAGE_NAME=$(grep '^name = ' Cargo.toml | head -1 | sed 's/name = "\\(.*\\)"/\\1/')
          RELEASE_VERSION="$NEW_VERSION"''', 1)
t = sub(t, '''        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
        working-directory: rust
        run: |
          PACKAGE_NAME=$(grep '^name = ' Cargo.toml | head -1 | sed 's/name = "\\(.*\\)"/\\1/')
          node ../scripts/rust/create-github-release.mjs \\
            --release-version "${{ steps.version.outputs.new_version }}" \\''', '''        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          NEW_VERSION: ${{ steps.version.outputs.new_version }}
        working-directory: rust
        run: |
          PACKAGE_NAME=$(grep '^name = ' Cargo.toml | head -1 | sed 's/name = "\\(.*\\)"/\\1/')
          node ../scripts/rust/create-github-release.mjs \\
            --release-version "$NEW_VERSION" \\''', 1)
t = sub(t, '--repository "${{ github.repository }}"', '--repository "$GITHUB_REPOSITORY"', 2)
t = sub(t, '''      - name: Create changelog fragment
        working-directory: rust
        run: |
          BUMP_TYPE="${{ github.event.inputs.bump_type }}"
          DESCRIPTION="${{ github.event.inputs.description }}"
''', '''      - name: Create changelog fragment
        working-directory: rust
        env:
          BUMP_TYPE: ${{ github.event.inputs.bump_type }}
          DESCRIPTION: ${{ github.event.inputs.description }}
        run: |
''', 1)
t = add_timeouts(t, {"detect-changes": 10, "rust-changelog-check": 10, "rust-lint": 20,
                     "rust-test": 30, "rust-build": 30, "rust-release": 30,
                     "manual-release": 30, "changelog-pr": 10})
p.write_text(t)

# ---------------- js.yml ----------------
p = root / ".github/workflows/js.yml"
t = p.read_text()
t = sub(t, "\njobs:\n", PERMS + "\njobs:\n", 1)
t = sub(t, "os: [ubuntu-24.04, macos-latest, windows-latest]", "os: [ubuntu-24.04, macos-15, windows-2025]", 1)
t = sub(t, "uses: oven-sh/setup-bun@v2", "uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0", 1)
t = sub(t, "uses: denoland/setup-deno@v2", "uses: denoland/setup-deno@22d081ff2d3a40755e97629de92e3bcbfa7cf2ed # v2.0.5", 1)
t = sub(t, "uses: peter-evans/create-pull-request@v8", CPR, 1)
t = sub(t, '''        working-directory: js
        run: node ../scripts/js/create-github-release.mjs --release-version "${{ steps.publish.outputs.published_version }}" --repository "${{ github.repository }}"''',
        '''          PUBLISHED_VERSION: ${{ steps.publish.outputs.published_version }}
        working-directory: js
        run: node ../scripts/js/create-github-release.mjs --release-version "$PUBLISHED_VERSION" --repository "$GITHUB_REPOSITORY"''', 2)
t = sub(t, '''        working-directory: js
        run: node ../scripts/js/version-and-commit.mjs --mode instant --bump-type "${{ github.event.inputs.bump_type }}" --description "${{ github.event.inputs.description }}"''',
        '''        working-directory: js
        env:
          BUMP_TYPE: ${{ github.event.inputs.bump_type }}
          DESCRIPTION: ${{ github.event.inputs.description }}
        run: node ../scripts/js/version-and-commit.mjs --mode instant --bump-type "$BUMP_TYPE" --description "$DESCRIPTION"''', 1)
t = sub(t, '''      - name: Create changeset file
        working-directory: js
        run: |
          BUMP_TYPE="${{ github.event.inputs.bump_type }}"
          DESCRIPTION="${{ github.event.inputs.description }}"
''', '''      - name: Create changeset file
        working-directory: js
        env:
          BUMP_TYPE: ${{ github.event.inputs.bump_type }}
          DESCRIPTION: ${{ github.event.inputs.description }}
        run: |
''', 1)
t = add_timeouts(t, {"detect-changes": 10, "js-changeset-check": 10, "js-lint": 15,
                     "js-test": 20, "js-release": 20, "instant-release": 20, "changeset-pr": 10})
p.write_text(t)
print("ok")
