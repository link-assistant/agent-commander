import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import {
  normalizeAdditionalDirectories,
  normalizeAttachments,
} from './tools/launch-options.mjs';
import { readPdfText } from './pdf-text.mjs';

const IMAGE_EXTENSIONS = new Set(['.gif', '.jpeg', '.jpg', '.png', '.webp']);

function uniqueName(names, base) {
  let name = base;
  for (let suffix = 2; names.has(name.toLowerCase()); suffix++) {
    name = `${suffix}-${base}`;
  }
  names.add(name.toLowerCase());
  return name;
}

export function normalizeInputFiles(value) {
  if (value === undefined) {
    return [];
  }
  if (
    !Array.isArray(value) ||
    value.some(
      (file) => typeof file !== 'string' || !file.trim() || file.includes('\0')
    )
  ) {
    throw new TypeError('inputFiles must be an array of non-empty file paths');
  }
  return value;
}

export async function planInputFiles(workingDirectory, inputFiles) {
  const names = new Set();
  const files = [];
  for (const file of inputFiles) {
    const source = resolve(workingDirectory, file);
    if (!(await stat(source)).isFile()) {
      throw new Error(`inputFiles expects regular files: ${file}`);
    }
    files.push({ source, name: uniqueName(names, basename(source)) });
  }
  for (const file of files) {
    if (extname(file.name).toLowerCase() === '.pdf') {
      file.textName = uniqueName(names, `${file.name}.txt`);
    }
  }
  return files;
}

export async function stageInputFiles(workingDirectory, files) {
  const parent = await mkdtemp(resolve(workingDirectory, '.agent-commander-'));
  try {
    const directory = join(parent, 'inputs');
    await mkdir(directory, { mode: 0o700 });
    for (const file of files) {
      const path = join(directory, file.name);
      await copyFile(file.source, path);
      await chmod(path, 0o400);
      if (file.textName) {
        const text = await readPdfText(path);
        if (text) {
          await writeFile(join(directory, file.textName), text, {
            mode: 0o400,
            flag: 'wx',
          });
        } else {
          delete file.textName;
        }
      }
    }
    await chmod(directory, 0o500);
    return parent;
  } catch (error) {
    await removeInputFiles(parent);
    throw error;
  }
}

export async function removeInputFiles(parent) {
  const directory = join(parent, 'inputs');
  const entries = await readdir(directory).catch((error) => {
    if (error.code === 'ENOENT') {
      return [];
    }
    throw error;
  });
  if (process.platform === 'win32') {
    for (const entry of entries) {
      await chmod(join(directory, entry), 0o600);
    }
  }
  await chmod(directory, 0o700).catch((error) => {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  });
  await rm(parent, { recursive: true, force: true });
}

export function inputFileOptions(tool, options, directory, files) {
  const paths = files.map(({ name }) => join(directory, name));
  if (tool === 'opencode' || tool === 'codex') {
    const attachments =
      tool === 'opencode'
        ? paths
        : paths.filter((file) =>
            IMAGE_EXTENSIONS.has(extname(file).toLowerCase())
          );
    options.attachments = [
      ...normalizeAttachments(options.attachments),
      ...attachments,
    ];
  }
  if (tool === 'claude') {
    options.additionalDirectories = [
      ...normalizeAdditionalDirectories(options.additionalDirectories),
      directory,
    ];
  }
  options.inputDirectory = directory;
  const entries = paths.map((path, i) => {
    const name = files[i].textName;
    const text = name
      ? ` (PDF text: ${JSON.stringify(join(directory, name))})`
      : '';
    return `- ${JSON.stringify(path)}${text}`;
  });
  return `Read-only input files for this run:\n${entries.join('\n')}`;
}
