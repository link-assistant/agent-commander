// Keep this module parseable on older Node releases. Load the CLI dependency
// graph with dynamic import only after the engine check has run.
import { existsSync, readFileSync } from 'fs';
import { URL } from 'url';

const manifest = new URL('../package.json', import.meta.url);
const { engines, version } = JSON.parse(
  readFileSync(
    existsSync(manifest)
      ? manifest
      : new URL('../../package.json', import.meta.url)
  )
);
export { version };

function meetsMinimum(actual, range) {
  const required = range.replace(/^>=/, '').split('.').map(Number);
  const parts = actual.slice(1).split('.').map(Number);
  for (let i = 0; i < required.length; i++) {
    if (parts[i] !== required[i]) {
      return parts[i] > required[i];
    }
  }
  return true;
}

if (
  !process.versions.bun &&
  !process.versions.deno &&
  !meetsMinimum(process.version, engines.node)
) {
  console.error(
    `agent-commander requires Node ${engines.node} (found ${process.version}). Please upgrade Node.`
  );
  process.exit(1);
}
