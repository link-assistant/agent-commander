#!/usr/bin/env node
// Standalone single-changeset check. CI validates the checked-out merge tree
// with the same parser and allows several independent release notes.
import { execFileSync } from 'node:child_process';
import { validate } from '../shared/release-fragments.mjs';

const env = process.env;
const head = env.GITHUB_HEAD_SHA || env.HEAD_SHA || 'HEAD';
let base = env.GITHUB_BASE_SHA || env.BASE_SHA;
process.chdir(execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim());
if (!base && env.GITHUB_BASE_REF) {
  base = execFileSync('git', ['merge-base', 'origin/' + env.GITHUB_BASE_REF, head], {
    encoding: 'utf8',
  }).trim();
}
if (!base && env.GITHUB_EVENT_NAME === 'pull_request') throw new Error('Missing PR base');
validate('js', base, head, true);
