#!/usr/bin/env node

/**
 * Bump version in Cargo.toml and commit changes
 * Used by the CI/CD pipeline for releases
 *
 * Usage: node scripts/version-and-commit.mjs --bump-type <major|minor|patch> [--description <desc>]
 *
 * Uses link-foundation libraries:
 * - use-m: Dynamic package loading without package.json dependencies
 * - command-stream: Modern shell command execution with streaming support
 * - lino-arguments: Unified configuration from CLI args, env vars, and .lenv files
 */

import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  readdirSync,
  existsSync,
  unlinkSync,
} from "fs";
import { join } from "path";
import {
  fetchCratesVersions,
  selectRustReleaseVersion,
} from "./release-registry.mjs";
import { hasStagedChanges } from "./staged-changes.mjs";
import {
  assertReleaseMetadata,
  commitRelease,
  prepareReleaseGit,
  resumePushedRelease,
} from "../shared/release-git.mjs";

import { checked } from "../shared/checked-command.mjs";

// Load use-m dynamically
const { use } = eval(
  await (await fetch("https://unpkg.com/use-m/use.js")).text(),
);

// Import link-foundation libraries
const { $ } = await use("command-stream");
const { makeConfig } = await use("lino-arguments");

// Parse CLI arguments
const config = makeConfig({
  yargs: ({ yargs, getenv }) =>
    yargs
      .option("bump-type", {
        type: "string",
        default: getenv("BUMP_TYPE", ""),
        describe: "Version bump type: major, minor, or patch",
        choices: ["major", "minor", "patch"],
      })
      .option("description", {
        type: "string",
        default: getenv("DESCRIPTION", ""),
        describe: "Release description",
      }),
});

const { bumpType, description } = config;

if (!bumpType || !["major", "minor", "patch"].includes(bumpType)) {
  console.error(
    "Usage: node scripts/version-and-commit.mjs --bump-type <major|minor|patch> [--description <desc>]",
  );
  process.exit(1);
}

/**
 * Append to GitHub Actions output file
 * @param {string} key
 * @param {string} value
 */
function setOutput(key, value) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile) {
    appendFileSync(outputFile, `${key}=${value}\n`);
  }
  // Also log for visibility
  console.log(`::set-output name=${key}::${value}`);
}

/**
 * Get current version from Cargo.toml
 * @returns {{major: number, minor: number, patch: number}}
 */
function getCurrentVersion() {
  const cargoToml = readFileSync("Cargo.toml", "utf-8");
  const match = cargoToml.match(/^version\s*=\s*"(\d+)\.(\d+)\.(\d+)"/m);

  if (!match) {
    console.error("Error: Could not parse version from Cargo.toml");
    process.exit(1);
  }

  return {
    major: parseInt(match[1], 10),
    minor: parseInt(match[2], 10),
    patch: parseInt(match[3], 10),
  };
}

/**
 * Get package name from Cargo.toml
 * @returns {string}
 */
function getPackageName() {
  const cargoToml = readFileSync("Cargo.toml", "utf-8");
  const match = cargoToml.match(/^name\s*=\s*"([^"]+)"/m);

  if (!match) {
    console.error("Error: Could not parse package name from Cargo.toml");
    process.exit(1);
  }

  return match[1];
}

/**
 * Calculate new version based on bump type
 * @param {{major: number, minor: number, patch: number}} current
 * @param {string} bumpType
 * @returns {string}
 */
function calculateNewVersion(current, bumpType) {
  const { major, minor, patch } = current;

  switch (bumpType) {
    case "major":
      return `${major + 1}.0.0`;
    case "minor":
      return `${major}.${minor + 1}.0`;
    case "patch":
      return `${major}.${minor}.${patch + 1}`;
    default:
      throw new Error(`Invalid bump type: ${bumpType}`);
  }
}

/**
 * Update version in Cargo.toml
 * @param {string} newVersion
 */
function updateCargoToml(newVersion) {
  let cargoToml = readFileSync("Cargo.toml", "utf-8");
  cargoToml = cargoToml.replace(
    /^(version\s*=\s*")[^"]+(")/m,
    `$1${newVersion}$2`,
  );
  writeFileSync("Cargo.toml", cargoToml, "utf-8");
  console.log(`Updated Cargo.toml to version ${newVersion}`);
}

/**
 * List Rust release tags that already exist locally.
 * @returns {Promise<string[]>}
 */
async function listRustReleaseTags() {
  const result = await checked(
    $`git tag --list "rust_*"`.run({ capture: true }),
    "git tag --list",
  );
  return result.stdout
    .split(/\r?\n/)
    .map((tag) => tag.trim())
    .filter(Boolean);
}

/**
 * Build the language-specific release tag for a Rust package version.
 * @param {string} version
 * @returns {string}
 */
function releaseTag(version) {
  return `rust_${version}`;
}

/**
 * Strip frontmatter from markdown content
 * @param {string} content - Markdown content potentially with frontmatter
 * @returns {string} - Content without frontmatter
 */
function stripFrontmatter(content) {
  const frontmatterMatch = content.match(
    /^---\s*\n[\s\S]*?\n---\s*\n([\s\S]*)$/,
  );
  if (frontmatterMatch) {
    return frontmatterMatch[1].trim();
  }
  return content.trim();
}

/**
 * Collect changelog fragments and update CHANGELOG.md
 * @param {string} version
 */
function collectChangelog(version) {
  const changelogDir = "changelog.d";
  const changelogFile = "CHANGELOG.md";
  const insertMarker = "<!-- changelog-insert-here -->";

  if (!existsSync(changelogDir)) {
    return;
  }

  const files = readdirSync(changelogDir)
    .filter((f) => f.endsWith(".md") && f !== "README.md")
    .sort();

  if (files.length === 0) {
    return;
  }

  const fragments = files
    .sort()
    .map((f) => {
      const rawContent = readFileSync(join(changelogDir, f), "utf-8");
      // Strip frontmatter (which contains bump type metadata)
      return stripFrontmatter(rawContent);
    })
    .filter(Boolean)
    .join("\n\n");

  if (!fragments) {
    return;
  }

  const dateStr = new Date().toISOString().split("T")[0];
  const newEntry = `\n## [${version}] - ${dateStr}\n\n${fragments}\n`;

  if (existsSync(changelogFile)) {
    let content = readFileSync(changelogFile, "utf-8");

    if (content.includes(insertMarker)) {
      content = content.replace(insertMarker, `${insertMarker}${newEntry}`);
    } else {
      const lines = content.split("\n");
      let insertIndex = -1;

      for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith("## [")) {
          insertIndex = i;
          break;
        }
      }

      if (insertIndex >= 0) {
        lines.splice(insertIndex, 0, newEntry);
        content = lines.join("\n");
      } else {
        content += newEntry;
      }
    }

    writeFileSync(changelogFile, content, "utf-8");
  } else {
    const content = `# Changelog

All notable changes to the Rust package will be documented in this file.

${insertMarker}
${newEntry}
`;
    writeFileSync(changelogFile, content, "utf-8");
  }

  console.log(`Collected ${files.length} changelog fragment(s)`);

  for (const file of files) {
    unlinkSync(join(changelogDir, file));
    console.log(`Removed ${join(changelogDir, file)}`);
  }
}

async function main() {
  try {
    // Configure git
    await checked(
      $`git config user.name "github-actions[bot]"`,
      "git config user.name",
    );
    await checked(
      $`git config user.email "github-actions[bot]@users.noreply.github.com"`,
      "git config user.email",
    );

    if (resumePushedRelease("rust")) {
      const { major, minor, patch } = getCurrentVersion();
      setOutput("already_released", "true");
      setOutput("new_version", `${major}.${minor}.${patch}`);
      return;
    }
    const pushRelease = prepareReleaseGit("rust");
    const current = getCurrentVersion();
    const packageName = getPackageName();

    const existingTags = await listRustReleaseTags();
    const publishedVersions = await fetchCratesVersions(packageName);
    const requestedVersion = calculateNewVersion(current, bumpType);
    const newVersion = selectRustReleaseVersion({
      currentVersion: current,
      bumpType,
      publishedVersions,
      existingTags,
    });
    const tag = releaseTag(newVersion);

    if (newVersion !== requestedVersion) {
      console.log(
        `Requested Rust release version ${requestedVersion} is unavailable; using ${newVersion}`,
      );
    }

    // Update version in Cargo.toml
    updateCargoToml(newVersion);

    // Collect changelog fragments
    collectChangelog(newVersion);

    // Stage Cargo.toml, collected changelog, and removed fragments
    await checked($`git add Cargo.toml CHANGELOG.md changelog.d`, "git add");
    assertReleaseMetadata("rust");

    // command-stream returns non-zero exit codes instead of throwing. Exit 1
    // from `git diff --quiet` means that the staged release commit is needed.
    if (!(await hasStagedChanges($))) {
      console.log("No changes to commit");
      setOutput("version_committed", "false");
      setOutput("new_version", newVersion);
      return;
    }

    // Commit changes
    const commitMsg = description
      ? `chore: release v${newVersion}\n\n${description}`
      : `chore: release v${newVersion}`;
    commitRelease("rust", commitMsg);
    console.log(`Committed version ${newVersion}`);

    // Create tag
    const tagMsg = description
      ? `[Rust] v${newVersion}\n\n${description}`
      : `[Rust] v${newVersion}`;
    pushRelease(tag, tagMsg);
    console.log(`Pushed changes and tag ${tag}`);

    setOutput("version_committed", "true");
    setOutput("new_version", newVersion);
  } catch (error) {
    console.error("Error:", error.message);
    process.exit(1);
  }
}

main();
