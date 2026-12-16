#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { URL, fileURLToPath } from 'node:url';
const script = fileURLToPath(new URL('../src/monitor.py', import.meta.url));
const result = spawnSync('python3', ['-I', script, ...process.argv.slice(2)], {
  stdio: 'inherit',
});
if (result.error) {
  console.error(result.error.message);
}
process.exitCode = result.status ?? 1;
