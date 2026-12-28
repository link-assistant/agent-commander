/**
 * JSON Streaming utilities
 * Support for NDJSON (Newline Delimited JSON) input and output
 */

import { JsonOutputStream } from './output-stream.mjs';
import { JsonInputStream } from './input-stream.mjs';
import { parseNdjsonLine, stringifyNdjsonLine } from './ndjson.mjs';
import { createJsonRecordScanner, parseJsonRecords } from './json-records.mjs';

export {
  createJsonRecordScanner,
  parseJsonRecords,
  JsonOutputStream,
  JsonInputStream,
  parseNdjsonLine,
  stringifyNdjsonLine,
};

/**
 * Create a LiNo line output stream processor. Use format json for native JSON.
 * @param {Object} options - Options
 * @param {Function} [options.onMessage] - Callback for each parsed message
 * @param {Function} [options.onError] - Callback for parse errors
 * @returns {JsonOutputStream} JSON output stream processor
 */
export function createOutputStream(options = {}) {
  return new JsonOutputStream({ format: 'lino', ...options });
}

/**
 * Create a LiNo line input stream. Use format json for native JSON.
 * @param {Object} options - Options
 * @param {boolean} [options.compact] - Use compact JSON (no newlines within messages)
 * @returns {JsonInputStream} JSON input stream
 */
export function createInputStream(options = {}) {
  return new JsonInputStream({ format: 'lino', ...options });
}
