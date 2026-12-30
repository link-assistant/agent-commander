#!/usr/bin/env node
import '../src/cli-runtime.mjs';
const { normalizeArguments } = await import('../src/notation.mjs');
const { text } = await import('node:stream/consumers');
const { conversation } = await import('../src/conversation.mjs');

try {
  const output = await conversation(
    normalizeArguments(process.argv.slice(2)),
    () => text(process.stdin)
  );
  process.stdout.write(output);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
