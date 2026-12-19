#!/usr/bin/env node
import { conversation } from '../src/conversation.mjs';

try {
  process.stdout.write(await conversation(process.argv.slice(2)));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
