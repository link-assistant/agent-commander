import { once } from 'node:events';
import { mkdtemp, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const defaultLimit = 8 * 1024 * 1024;
function limit(value, maximum, fallback) {
  return Number.isSafeInteger(value) && value > 0
    ? Math.min(value, maximum)
    : fallback;
}

// A private directory per pipe prevents collisions and makes incomplete rotations
// recoverable. Publish a new file before retiring the oldest one.
function rotated(options, name, stats) {
  const size = limit(options.fileBytes, 256 * 1024 * 1024, defaultLimit);
  const count = limit(options.files, 32, 3);
  let directory,
    file,
    position = 0;
  async function rotate(offset) {
    await file?.close();
    file = undefined;
    directory ??= await mkdtemp(join(options.directory, 'capture-'));
    const path = join(directory, `${name}-${offset}`);
    file = await (options.openFile ?? open)(path, 'wx', 0o600);
    stats.files.push({ path, offset });
    position = 0;
    if (stats.files.length > count) {
      await unlink(stats.files[0].path);
      stats.files.shift();
    }
  }
  return {
    async write(chunk) {
      let index = 0;
      while (index < chunk.length) {
        if (!file || position === size) {
          await rotate(stats.bytes - chunk.length + index);
        }
        const end = Math.min(chunk.length, index + size - position);
        await file.writeFile(chunk.subarray(index, end));
        position += end - index;
        index = end;
      }
    },
    close: () => file?.close(),
  };
}

export function capturePipe(name, options = {}, callback, display, monitor) {
  const maximum = limit(options.maxBytes, 64 * 1024 * 1024, defaultLimit);
  const stats = {
    bytes: 0,
    offset: 0,
    truncated: false,
    files: [],
    errors: [],
  };
  const storage = options.directory && rotated(options, name, stats);
  const decoder = new StringDecoder('utf8');
  const chunks = [];
  let length = 0;
  function append(chunk) {
    chunks.push(chunk);
    stats.bytes += chunk.length;
    length += chunk.length;
    while (length > maximum) {
      const removed = Math.min(chunks[0].length, length - maximum);
      if (removed === chunks[0].length) {
        chunks.shift();
      } else {
        chunks[0] = chunks[0].subarray(removed);
      }
      length -= removed;
    }
    stats.offset = stats.bytes - length;
    stats.truncated = stats.offset > 0;
  }
  async function attempt(stage, operation) {
    if (stage === 'callback' || !stats.errors.includes(stage)) {
      try {
        await operation();
      } catch {
        if (!stats.errors.includes(stage)) {
          stats.errors.push(stage);
        }
      }
    }
  }
  async function publish(text) {
    if (!text) {
      return;
    }
    monitor?.write(text);
    if (display) {
      await attempt('display', async () => {
        if (!display.write(text)) {
          await once(display, 'drain');
        }
      });
    }
    if (callback) {
      await attempt('callback', () => callback(text));
    }
  }
  async function read(pipe) {
    if (!pipe) {
      return;
    }
    await attempt('read', async () => {
      for await (const chunk of pipe) {
        append(chunk);
        if (storage) {
          await attempt('storage', () => storage.write(chunk));
        }
        await publish(decoder.write(chunk));
      }
      await publish(decoder.end());
    });
    await attempt('close', () => storage?.close());
  }
  function tail() {
    const buffer = Buffer.concat(chunks, length);
    let start = 0;
    while (stats.truncated && (buffer[start] & 192) === 128) {
      start++;
    }
    stats.offset = stats.bytes - length + start;
    return buffer.toString('utf8', start);
  }
  return { read, append, stats, tail };
}

// Keep a bounded replay window for JSON records independently of raw capture.
export class RecordWindow {
  constructor() {
    this.items = [];
    this.sizes = [];
    this.bytes = 0;
    this.dropped = 0;
  }
  push(value) {
    const bytes = Buffer.byteLength(JSON.stringify(value));
    this.bytes += bytes;
    this.items.push(value);
    this.sizes.push(bytes);
    while (this.bytes > defaultLimit || this.items.length > 4096) {
      this.bytes -= this.sizes.shift();
      this.items.shift();
      this.dropped++;
    }
  }
}
