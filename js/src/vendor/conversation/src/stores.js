import { execFileSync } from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';
import { importJsonl } from './conversation.js';

export function importStore(path, format, sessionId = '') {
  if (!['opencode', 'agent'].includes(format)) {
    throw new Error('Expected an OpenCode or Agent store');
  }
  const reader = fileURLToPath(
    new URL('../rust/src/stores.py', import.meta.url)
  );
  const text = execFileSync(
    process.platform === 'win32' ? 'python' : 'python3',
    ['-I', reader, path, sessionId],
    {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  return importJsonl(text, format);
}
