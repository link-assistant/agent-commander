import { normalizeArguments } from '../notation.mjs';
import { text } from 'node:stream/consumers';
import { conversation } from '../conversation.mjs';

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
