import { resolve } from 'node:path';
import { escapeArg, escapeSingleQuotes } from './tools/shell.mjs';

export function validateDockerOptions({
  dockerImage,
  dockerNetwork,
  dockerMemory,
  dockerCpus,
  dockerArgs = [],
}) {
  if (
    typeof dockerImage !== 'string' ||
    !dockerImage.trim() ||
    dockerImage.startsWith('-')
  ) {
    throw new Error(
      'dockerImage (--docker-image) is required for docker isolation'
    );
  }
  for (const [name, value] of Object.entries({
    dockerNetwork,
    dockerMemory,
    dockerCpus,
  })) {
    if (
      value !== undefined &&
      !(
        (typeof value === 'string' && value.trim()) ||
        (name === 'dockerCpus' && Number.isFinite(value) && value > 0)
      )
    ) {
      throw new Error(`${name} must have a value`);
    }
  }
  if (
    !Array.isArray(dockerArgs) ||
    dockerArgs.some((arg) => typeof arg !== 'string')
  ) {
    throw new Error('dockerArgs (--docker-arg) must be an array of strings');
  }
}

function workspaceMount({ readOnly, inputDirectory }, workingDirectory) {
  return readOnly && inputDirectory
    ? []
    : ['-v', `${workingDirectory}:${workingDirectory}`];
}

export function buildDockerCommand(baseCommand, options) {
  validateDockerOptions(options);
  const {
    containerName = `agent-${Date.now()}`,
    detached,
    streamInput,
    dockerTty,
    dockerImage,
    dockerNetwork,
    dockerMemory,
    dockerCpus,
    dockerArgs = [],
    dockerKeepContainer,
    dockerCidFile,
    envNames,
  } = options;
  const workingDirectory = resolve(options.workingDirectory);
  const args = ['run', '--init', '--entrypoint', 'bash'];
  if (!dockerKeepContainer) {
    args.push('--rm');
  }
  if (detached) {
    args.push('-d');
  }
  if (!detached && streamInput) {
    args.push('-i');
  }
  // Docker rejects -it when stdin is piped from the controller.
  if (!detached && !streamInput && dockerTty) {
    args.push('-t');
  }
  args.push(
    '--name',
    containerName,
    '-w',
    workingDirectory,
    ...workspaceMount(options, workingDirectory)
  );
  for (const [flag, value] of [
    ['--network', dockerNetwork],
    ['--memory', dockerMemory],
    ['--cpus', dockerCpus],
    ['--cidfile', dockerCidFile],
  ]) {
    if (value !== undefined) {
      args.push(flag, String(value));
    }
  }
  for (const name of envNames) {
    args.push('-e', name);
  }
  for (const file of new Set(options.files.filter(Boolean))) {
    const path = resolve(workingDirectory, file);
    args.push('-v', `${path}:${path}:ro`);
  }
  args.push(...dockerArgs, '--', dockerImage, '-c');
  return `docker ${args.map(escapeArg).join(' ')} '${escapeSingleQuotes(baseCommand)}'`;
}
