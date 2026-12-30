#!/usr/bin/env node
import '../src/cli-runtime.mjs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { URL, fileURLToPath } from 'node:url';
const { normalizeArguments, parseNotation, stringifyNotation } =
  await import('../src/notation.mjs');

const script = fileURLToPath(new URL('../src/monitor.py', import.meta.url));
const args = normalizeArguments(process.argv.slice(2));
const child = spawn('python3', ['-I', script, '--host-notation', ...args], {
  stdio: ['pipe', 'pipe', 'inherit'],
});
const exited = new Promise((resolve) => {
  child.once('error', (error) => {
    console.error(error.message);
    resolve(1);
  });
  child.once('close', resolve);
});
// Read each request as it arrives so --watch can reread the session file
// on every snapshot without caching or writing converted files.
child.stdin.on('error', () => child.stdin.destroy());
const marker = '@notation ';
for await (const line of createInterface({ input: child.stdout })) {
  if (!line.startsWith(marker)) {
    console.log(line);
    continue;
  }
  let reply;
  try {
    const { op, data } = JSON.parse(line.slice(marker.length));
    reply = {
      value: op === 'parse' ? parseNotation(data) : stringifyNotation(data),
    };
  } catch (error) {
    reply = { error: error.message };
  }
  child.stdin.write(`${JSON.stringify(reply)}\n`);
}
process.exitCode = (await exited) ?? 1;
