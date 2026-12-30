#!/usr/bin/env node
import '../src/cli-runtime.mjs';
const { connectorMain } = await import('../src/connectors/cli.mjs');

await connectorMain(process.argv.slice(2));
