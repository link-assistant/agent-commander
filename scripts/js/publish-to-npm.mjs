#!/usr/bin/env bun

/**
 * Publish to npm using OIDC trusted publishing
 * Usage: node scripts/publish-to-npm.mjs
 *
 * Uses link-foundation libraries:
 * - use-m: Dynamic package loading without package.json dependencies
 * - command-stream: Modern shell command execution with streaming support
 */

import { readFileSync, appendFileSync } from 'fs';

const PACKAGE_NAME = 'agent-commander';

import { checked, exitCodeOf } from '../shared/checked-command.mjs';

// Load use-m dynamically
const { use } = eval(
  await (await fetch('https://unpkg.com/use-m/use.js')).text()
);

// Import link-foundation libraries
const { $ } = await use('command-stream');
const MAX_RETRIES = 3;
const RETRY_DELAY = 10000; // 10 seconds

/**
 * Sleep for specified milliseconds
 * @param {number} ms
 */
function sleep(ms) {
  return new Promise((resolve) => globalThis.setTimeout(resolve, ms));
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
}

async function main() {
  try {
    // Get current version
    const packageJson = JSON.parse(readFileSync('./package.json', 'utf8'));
    const currentVersion = packageJson.version;
    console.log(`Current version to publish: ${currentVersion}`);

    // Check if this version is already published on npm
    console.log(
      `Checking if version ${currentVersion} is already published...`
    );
    const checkResult =
      await $`npm view "${PACKAGE_NAME}@${currentVersion}" version --json --prefer-online`.run(
        {
          capture: true,
        }
      );

    if (exitCodeOf(checkResult) === 0) {
      console.log(`Version ${currentVersion} is already published to npm`);
      setOutput('published', 'true');
      setOutput('published_version', currentVersion);
      setOutput('already_published', 'true');
      return;
    }
    if (!/\bE404\b/.test(`${checkResult.stdout}\n${checkResult.stderr}`)) {
      throw new Error(
        `Could not determine whether ${PACKAGE_NAME}@${currentVersion} is published: ${checkResult.stderr || checkResult.stdout || 'npm view returned no details'}`
      );
    }
    console.log(`Version ${currentVersion} is absent from npm.`);

    // Publish to npm using OIDC trusted publishing with retry logic
    for (let i = 1; i <= MAX_RETRIES; i++) {
      console.log(`Publish attempt ${i} of ${MAX_RETRIES}...`);
      try {
        await checked(
          $`npm run changeset:publish`,
          'npm run changeset:publish'
        );
        setOutput('published', 'true');
        setOutput('published_version', currentVersion);
        console.log(
          `\u2705 Published ${PACKAGE_NAME}@${currentVersion} to npm`
        );
        return;
      } catch (error) {
        if (/\bE413\b/.test(error.message)) throw error;
        if (i < MAX_RETRIES) {
          console.log(
            `Publish failed: ${error.message}, waiting ${RETRY_DELAY / 1000}s before retry...`
          );
          await sleep(RETRY_DELAY);
        }
      }
    }

    console.error(`\u274C Failed to publish after ${MAX_RETRIES} attempts`);
    process.exit(1);
  } catch (error) {
    console.error('Error:', error.message);
    process.exit(1);
  }
}

main();
