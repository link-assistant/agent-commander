#!/usr/bin/env bun

/**
 * Custom changeset version script that ensures package-lock.json is synchronized
 * with package.json after version bumps.
 *
 * This script:
 * 1. Runs `changeset version` to update package versions
 * 2. Runs `npm install` to synchronize package-lock.json with the new versions
 *
 * Uses link-foundation libraries:
 * - use-m: Dynamic package loading without package.json dependencies
 * - command-stream: Modern shell command execution with streaming support
 */

import { readdirSync } from 'fs';

import { checked } from '../shared/checked-command.mjs';

// Load use-m dynamically
const { use } = eval(
  await (await fetch('https://unpkg.com/use-m/use.js')).text()
);

// Import command-stream for shell command execution
const { $ } = await use('command-stream');

try {
  console.log('Running changeset version...');
  await checked($`npx changeset version`, 'changeset version');

  // `changeset version` deletes every changeset it applied. A leftover one
  // means the run stopped half-way and would be released again (issue #72).
  const leftover = readdirSync('.changeset').filter(
    (file) => file.endsWith('.md') && file !== 'README.md'
  );
  if (leftover.length > 0) {
    throw new Error(
      `changeset version left changesets behind: ${leftover.join(', ')}`
    );
  }

  console.log('\nSynchronizing package-lock.json...');
  await checked(
    $`npm install --package-lock-only`,
    'npm install --package-lock-only'
  );

  console.log('\n✅ Version bump complete with synchronized package-lock.json');
} catch (error) {
  console.error('Error during version bump:', error.message);
  if (process.env.DEBUG) {
    console.error('Stack trace:', error.stack);
  }
  process.exit(1);
}
