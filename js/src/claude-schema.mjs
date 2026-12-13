import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import { compactJsonSchema } from './compact-json-schema.mjs';

// Linux with 4 KiB pages reserves one byte of MAX_ARG_STRLEN for the NUL.
const MAX_SCHEMA_BYTES = 128 * 1024 - 1;

function assertClaudeSchemaSize(bytes, originalBytes = bytes) {
  if (bytes > MAX_SCHEMA_BYTES) {
    const error = new RangeError(
      `Claude --json-schema is ${originalBytes} bytes before compaction and ${bytes} bytes after compaction and must be at most ${MAX_SCHEMA_BYTES} UTF-8 bytes. Reduce repeated schema definitions with $defs/$ref or use a tool that accepts a schema file directly.`
    );
    error.code = 'json_schema_too_large';
    throw error;
  }
}

export function checkClaudeSchemaArg(schema) {
  const originalBytes = Buffer.byteLength(schema);
  if (originalBytes <= MAX_SCHEMA_BYTES) {
    return schema;
  }
  const compact = compactSchemaText(schema);
  assertClaudeSchemaSize(Buffer.byteLength(compact), originalBytes);
  return compact;
}

function compactSchemaText(text) {
  let schema;
  try {
    schema = JSON.parse(text);
  } catch {
    return text;
  }
  return JSON.stringify(compactJsonSchema(schema));
}

function claudeSchemaFileSize(path, allowMissing) {
  const stats = statSync(path, { throwIfNoEntry: !allowMissing });
  if (!stats) {
    return 0;
  }
  if (!stats.isFile()) {
    throw new TypeError('Claude jsonSchemaFile must be a regular file');
  }
  if (stats.size <= MAX_SCHEMA_BYTES) {
    return stats.size;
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
    return size;
  } finally {
    closeSync(file);
  }
}

export function checkClaudeSchemaFile(path, { allowMissing = false } = {}) {
  assertClaudeSchemaSize(claudeSchemaFileSize(path, allowMissing));
}

// Only real runs can stage a private replacement of a caller-owned file.
export function compactClaudeSchemaFile(path) {
  const originalBytes = claudeSchemaFileSize(path, false);
  if (originalBytes <= MAX_SCHEMA_BYTES) {
    return;
  }
  const text = readFileSync(path, 'utf8');
  const compact = compactSchemaText(text);
  const bytes = compact === text ? originalBytes : Buffer.byteLength(compact);
  assertClaudeSchemaSize(bytes, originalBytes);
  return compact;
}
