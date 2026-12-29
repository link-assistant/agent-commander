#!/usr/bin/env node
// Run in js/. Both release jobs must verify the archive after this step,
// even for a resumed release or a conflict with a staged version.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { packageMetadata, readRegistry } from '../shared/registry.mjs';

function upload() {
  return spawnSync('npm', ['run', 'changeset:publish'], { encoding: 'utf8' });
}

export async function publishToNpm(
  { name, version },
  { request = fetch, publish = upload, pause = delay } = {}
) {
  const label = name + '@' + version;
  for (let attempt = 1; ; attempt++) {
    // An exact version GET avoids printing an expected npm view E404 as a
    // release error. No other failed lookup authorizes an upload.
    try {
      await readRegistry(
        'js',
        (signal) => packageMetadata('js', name, version, request, signal),
        { pause }
      );
      console.log(label + ' is already listed. Checking the public archive.');
      return;
    } catch (error) {
      if (error.status !== 404) throw error;
    }

    console.log(`Uploading ${label} (attempt ${attempt})`);
    const { status, error, stdout, stderr } = publish();
    if (error) throw error;
    const output = [stdout, stderr].join('\n').trim();
    if (
      /\bEPUBLISHCONFLICT\b|cannot publish over (?:the )?previously (?:published|staged) version/i.test(
        output
      )
    ) {
      console.log('npm reported a duplicate. Checking the public archive.');
      return;
    }
    if (
      status === 0 &&
      !/npm error code E|packages failed to publish/i.test(output)
    ) {
      console.log(output);
      return;
    }
    // Retry connection failures only. A lost response may mean npm already
    // accepted the write, so do not blindly submit it again.
    const lostResponse = output.match(/\b(?:ECONNRESET|ETIMEDOUT)\b/);
    if (lostResponse) {
      console.log(
        `Upload outcome unknown (${lostResponse[0]}). Checking the public archive.`
      );
      return;
    }
    if (
      attempt >= 3 ||
      !/\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED)\b/.test(output)
    ) {
      throw new Error(`Upload of ${label} failed (exit ${status}): ${output}`);
    }
    console.log('Could not connect to npm. Rechecking the version in 10s.');
    await pause(10000);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await publishToNpm(JSON.parse(readFileSync('package.json', 'utf8')));
}
