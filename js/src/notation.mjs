import { decode, encode, encodeLine } from 'lino-objects-codec';
import { toKebabCase } from 'lino-arguments/pure';

/** Read a Links Notation object or a legacy JSON document. */
export function parseNotation(text) {
  const notation = text.trim();
  if (/^[{[]/.test(notation)) {
    return JSON.parse(notation);
  }
  if (!notation) {
    throw new Error('Expected a Links Notation value');
  }
  return decode({ notation, rejectDuplicateKeys: true, maxDepth: 64 });
}

/** Single-line records are safe for streams. Use pretty for documents. */
export function stringifyNotation(value, pretty = false) {
  return (pretty ? encode : encodeLine)({ obj: value });
}

function appendOptions(result, args) {
  for (const [key, value] of Object.entries(args)) {
    const name = toKebabCase(key);
    if (!/^[a-z][a-z0-9-]*$/.test(name)) {
      throw new Error('Invalid --args-lino key');
    }
    for (const item of name === 'sessions' ? [value] : [value].flat()) {
      if (typeof item === 'boolean') {
        result.push(item ? `--${name}` : `--no-${name}`);
      } else if (item !== null && item !== undefined) {
        const raw =
          typeof item === 'object' ? stringifyNotation(item) : String(item);
        if (!raw || raw.startsWith('--')) {
          result.push(`--${name}=${raw}`);
        } else {
          result.push(`--${name}`, raw);
        }
      }
    }
  }
}

/**
 * Only expand a leading argument document. In particular, never interpret a
 * prompt or a forwarded native argument as a second set of commander flags.
 */
export function normalizeArguments(argv) {
  const first = argv[0];
  const inline = first?.startsWith('--args-lino=');
  const named = first === '--args-lino';
  if (!named && !inline && !first?.trimStart().startsWith('(')) {
    return argv;
  }
  const text = named ? argv[1] : first.replace(/^--args-lino=/, '');
  let args;
  try {
    args = parseNotation(text);
  } catch {
    throw new Error('Invalid --args-lino document');
  }
  const result = [];
  if (Array.isArray(args) && args.every((v) => typeof v === 'string')) {
    result.push(...args);
  } else if (args && typeof args === 'object' && !Array.isArray(args)) {
    appendOptions(result, args);
  } else {
    throw new Error(
      '--args-lino requires an object or a list of argument strings'
    );
  }
  return [...result, ...argv.slice(named ? 2 : 1)];
}
