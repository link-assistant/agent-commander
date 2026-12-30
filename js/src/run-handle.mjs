import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { URL } from 'node:url';

/** Start or control an explicitly owned local process. No command or input in argv. */
export async function durableRun(request) {
  if (!['linux', 'darwin'].includes(process.platform)) {
    throw new Error('Requires macOS or Linux');
  }
  const parts = await Promise.all(
    ['monitor_os', 'monitor_timeline', 'run_handle'].map((name) =>
      readFile(new URL(`./${name}.py`, import.meta.url), 'utf8')
    )
  );
  const worker = parts.join('\n');
  const payload = JSON.stringify(request);
  return new Promise((resolve, reject) => {
    const child = spawn(
      'python3',
      [
        '-I',
        '-c',
        `import sys;exec(sys.stdin.buffer.read(${Buffer.byteLength(worker)}))`,
      ],
      { stdio: ['pipe', 'pipe', 'ignore'] }
    );
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.stdin.end(worker + payload);
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      output += chunk;
    });
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error('Unavailable or unverified run handle'));
        return;
      }
      try {
        resolve(JSON.parse(output));
      } catch (error) {
        reject(error);
      }
    });
  });
}
