import { supportsCodexFlags } from '../codex-flags.mjs';
import { execFile } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import { isAbsolute, delimiter, resolve } from 'node:path';
import { URL } from 'node:url';
import { parseToolVersion } from '../tool-version.mjs';

export class ConnectorError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ConnectorError';
    this.code = code;
  }
}

export function redact(text, options = {}) {
  let safe = String(text);
  const credentials = Object.entries(options.env ?? {})
    .filter(([key]) => /TOKEN|SECRET|PASSWORD|API_KEY|AUTHORIZATION/i.test(key))
    .map(([, value]) => value);
  for (const value of [
    options.token,
    options.diagnosticPrompt,
    options.diagnosticSystemPrompt,
    ...credentials,
  ]) {
    if (value && safe.includes(value)) {
      safe = safe.replaceAll(value, '[redacted]');
    }
  }
  return safe
    .replace(/(https?:\/\/|wss?:\/\/)[^\s/]+@/gi, '$1[redacted]@')
    .replace(/((?:bearer|basic)\s+)[^\s",]+/gi, '$1[redacted]')
    .replace(
      /((?:token|password|api[_-]?key|secret)["']?\s*[:=]\s*["']?)[^"\s,&]+/gi,
      '$1[redacted]'
    );
}

export function diagnostic(error, options) {
  const code = error?.code ?? error?.cause?.code;
  const message = redact(error?.message ?? error, {
    ...options,
    diagnosticPrompt: options?.prompt,
    diagnosticSystemPrompt: options?.systemPrompt,
  });
  if (message.includes('PTY support is unavailable')) {
    return new ConnectorError('dependency', message);
  }
  if (code === 'ENOENT') {
    return new ConnectorError('missing', message);
  }
  if (
    [
      'ECONNREFUSED',
      'ECONNRESET',
      'ENOTFOUND',
      'EHOSTUNREACH',
      'ETIMEDOUT',
    ].includes(code)
  ) {
    return new ConnectorError('unreachable', message);
  }
  if (
    /\b(401|403|unauthorized|forbidden|authentication required)\b/i.test(
      message
    )
  ) {
    return new ConnectorError('auth', message);
  }
  return new ConnectorError(code || 'protocol', message);
}

export function validateEndpoint(endpoint) {
  if (isAbsolute(endpoint)) {
    return;
  }
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new ConnectorError(
      'endpoint',
      'Expected an explicit HTTP(S), WS(S) or Unix endpoint'
    );
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ConnectorError(
      'endpoint',
      'Credentials, query and fragment are not permitted in endpoint URLs. Use tokenEnv.'
    );
  }
  if (url.protocol === 'unix:' && !url.host && isAbsolute(url.pathname)) {
    return;
  }
  if (['wss:', 'https:'].includes(url.protocol)) {
    return;
  }
  if (
    ['ws:', 'http:'].includes(url.protocol) &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  ) {
    return;
  }
  throw new ConnectorError(
    'endpoint',
    'Use TLS for remote connections or a loopback tunnel'
  );
}

export async function deadline(action, timeoutMs, abort) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new ConnectorError(
          'timeout',
          'Connector deadline exceeded. Delivery may be unconfirmed.'
        )
      );
      abort?.();
    }, timeoutMs);
  });
  try {
    return await Promise.race([timeout, Promise.resolve().then(action)]);
  } finally {
    clearTimeout(timer);
  }
}

// No shell, no interactive input, no login or automatic installation.
function inspect(options, args) {
  const { executable, workingDirectory: cwd, env, timeoutMs, signal } = options;
  return new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      args,
      {
        cwd,
        env,
        signal,
        timeout: Math.min(timeoutMs, 10000),
        killSignal: 'SIGKILL',
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error && (typeof error.code === 'string' || error.killed)) {
          reject(
            error.killed
              ? new ConnectorError(
                  'timeout',
                  `Probe timed out for ${executable}`
                )
              : error
          );
        } else {
          resolve(`${stdout}\n${stderr}`);
        }
      }
    );
    child.stdin?.end();
  });
}

export async function inspectBinary(options, adapter) {
  if (adapter.skipHelp) {
    return checkExecutable(options);
  }
  if (!(adapter.needsBinary ?? adapter.transport === 'stdio')) {
    return;
  }
  const version = await inspect(options, ['--version']);
  options.version = parseToolVersion(version);
  options.nativeCodexFlags =
    options.tool === 'codex' && supportsCodexFlags(version);
  options.help = await inspect(options, ['--help']);
  options.subHelp = '';
  const name = { codex: 'exec', opencode: 'run' }[options.tool];
  if (name && !adapter.executables?.[options.tool]) {
    options.subHelp = await inspect(options, [name, '--help']);
  }
}

// Some bridges do not implement --help and would start a protocol session.
async function checkExecutable({ executable, env, workingDirectory }) {
  const paths = /[\\/]/.test(executable)
    ? ['.']
    : (env.PATH ?? '').split(delimiter);
  const extensions = process.platform === 'win32' ? ['', '.exe', '.cmd'] : [''];
  for (const path of paths) {
    for (const extension of extensions) {
      try {
        await access(
          resolve(workingDirectory, path, executable + extension),
          constants.X_OK
        );
        return;
      } catch {
        // Keep searching the child's path.
      }
    }
  }
  throw new ConnectorError('missing', `Missing executable: ${executable}`);
}
