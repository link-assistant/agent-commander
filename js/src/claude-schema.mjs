import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { Buffer } from 'node:buffer';

// Linux with 4 KiB pages reserves one byte of MAX_ARG_STRLEN for the NUL.
const MAX_SCHEMA_BYTES = 128 * 1024 - 1;

export function assertClaudeSchemaSize(bytes) {
  if (bytes > MAX_SCHEMA_BYTES) {
    const error = new RangeError(
      `Claude --json-schema is ${bytes} bytes and must be at most ${MAX_SCHEMA_BYTES} UTF-8 bytes. Reduce repeated schema definitions with $defs/$ref or use a tool that accepts a schema file directly.`
    );
    error.code = 'json_schema_too_large';
    throw error;
  }
}

export function checkClaudeSchemaArg(schema) {
  assertClaudeSchemaSize(Buffer.byteLength(schema));
  return schema;
}

export function checkClaudeSchemaFile(path, { allowMissing = false } = {}) {
  const stats = statSync(path, { throwIfNoEntry: !allowMissing });
  if (!stats) {
    return;
  }
  if (!stats.isFile()) {
    throw new TypeError('Claude jsonSchemaFile must be a regular file');
  }
  if (stats.size <= MAX_SCHEMA_BYTES) {
    return;
  }
  const file = openSync(path, 'r');
  try {
    // Bash command substitution strips trailing line feeds from the argument.
    let size = stats.size;
    const buffer = Buffer.alloc(4096);
    while (size > MAX_SCHEMA_BYTES) {
      const offset = Math.max(0, size - buffer.length);
      const count = readSync(file, buffer, 0, size - offset, offset);
      const last = buffer
        .subarray(0, count)
        .findLastIndex((byte) => byte !== 10);
      size = offset + last + 1;
      if (last !== -1) {
        break;
      }
    }
    assertClaudeSchemaSize(size);
  } finally {
    closeSync(file);
  }
}
