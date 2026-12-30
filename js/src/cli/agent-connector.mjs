import { connectorMain } from '../connectors/cli.mjs';

await connectorMain(process.argv.slice(2));
