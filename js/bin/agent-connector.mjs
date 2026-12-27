#!/usr/bin/env node
import { connectorMain } from '../src/connectors/cli.mjs';

await connectorMain(process.argv.slice(2));
