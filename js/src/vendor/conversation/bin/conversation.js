#!/usr/bin/env node

import { readFileSync, statSync, realpathSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import {
  decodeXml,
  decodeYaml,
  encodeXml,
  encodeYaml,
  decodeBinary,
  decodeLino,
  encodeBinary,
  encodeLino,
  exportJsonl,
  exportSession,
  importJsonl,
  importStore,
  replay,
  ontology,
  messages,
  records,
  validateConversation,
} from '../src/conversation.js';

function usage() {
  return [
    'Usage:',
    '  conversation import <agent> <source> <archive> [--session ID]',
    '  conversation export session <archive> <session.json>',
    '  conversation export <agent|original> <archive> <session.jsonl>',
    '  conversation convert <agent> <agent|original> <source> <output.jsonl>',
    '  conversation transcode <archive> <archive>',
    '  conversation inspect <archive>',
    '  conversation replay <archive> [--until MESSAGE_ID]',
    '  conversation ontology <archive>',
    'Agents: codex, claude, opencode, agent, gemini, qwen, antigravity (agy)',
    'Archives: .json, .yaml, .yml, .xml, .lino, .bin',
    '',
    'Add --force to replace an existing output file.',
  ].join('\n');
}

function readGraph(path) {
  const extension = extname(path).toLowerCase();
  if (extension === '.bin') {
    return decodeBinary(readFileSync(path));
  }
  if (extension === '.lino') {
    return decodeLino(readFileSync(path, 'utf8'));
  }
  if (extension === '.yaml' || extension === '.yml') {
    return decodeYaml(readFileSync(path, 'utf8'));
  }
  if (extension === '.xml') {
    return decodeXml(readFileSync(path, 'utf8'));
  }
  if (extension === '.json') {
    const graph = JSON.parse(readFileSync(path, 'utf8'));
    validateConversation(graph);
    return graph;
  }
  throw new Error(`Unsupported archive extension: ${extension}`);
}

function archiveBytes(graph, path) {
  const extension = extname(path).toLowerCase();
  if (extension === '.bin') {
    return encodeBinary(graph);
  }
  if (extension === '.lino') {
    return `${encodeLino(graph)}\n`;
  }
  if (extension === '.yaml' || extension === '.yml') {
    return encodeYaml(graph);
  }
  if (extension === '.xml') {
    return encodeXml(graph);
  }
  if (extension === '.json') {
    return `${JSON.stringify(graph, null, 2)}\n`;
  }
  throw new Error(`Unsupported archive extension: ${extension}`);
}

function writeOutput(path, data, force) {
  writeFileSync(path, data, { flag: force ? 'w' : 'wx' });
}

function readSource(format, path, session) {
  if (
    session !== undefined ||
    statSync(path).isDirectory() ||
    /\.(db|sqlite|sqlite3)$/i.test(path)
  ) {
    return importStore(path, format, session);
  }
  return importJsonl(readFileSync(path, 'utf8'), format);
}

function project(args, stdout) {
  const [command, path, flag, id] = args;
  if (
    command === 'replay' &&
    (args.length === 2 || (args.length === 4 && flag === '--until'))
  ) {
    stdout(replay(readGraph(path), id).trimEnd());
    return true;
  }
  if (command === 'ontology' && args.length === 2) {
    stdout(ontology(readGraph(path)).trimEnd());
    return true;
  }
  return false;
}

function executeCommand(args, force, stdout) {
  const [command, first, second, third, fourth] = args;
  if (
    command === 'import' &&
    (args.length === 4 || (fourth === '--session' && args.length === 6))
  ) {
    const graph = readSource(first, second, args[5]);
    writeOutput(third, archiveBytes(graph, third), force);
    return true;
  }
  if (command === 'export' && args.length === 4) {
    const graph = readGraph(second);
    writeOutput(
      third,
      first === 'session' ? exportSession(graph) : exportJsonl(graph, first),
      force
    );
    return true;
  }
  if (command === 'convert' && args.length === 5) {
    const graph = readSource(first, third);
    writeOutput(fourth, exportJsonl(graph, second), force);
    return true;
  }
  if (command === 'transcode' && args.length === 3) {
    writeOutput(second, archiveBytes(readGraph(first), second), force);
    return true;
  }
  if (command === 'inspect' && args.length === 2) {
    const graph = readGraph(first);
    stdout(
      JSON.stringify({
        id: graph.nodes.find((node) => node.type === 'conversation').id,
        records: records(graph).length,
        messages: messages(graph).length,
      })
    );
    return true;
  }
  return project(args, stdout);
}

export function runCli(
  argv,
  { stdout = console.log, stderr = console.error } = {}
) {
  try {
    if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
      stdout(usage());
      return 0;
    }
    if (argv[0] === '--version' || argv[0] === '-v') {
      const packageJson = JSON.parse(
        readFileSync(new URL('../package.json', import.meta.url), 'utf8')
      );
      stdout(packageJson.version);
      return 0;
    }
    const force = argv.at(-1) === '--force';
    const args = force ? argv.slice(0, -1) : argv;
    if (executeCommand(args, force, stdout)) {
      return 0;
    }
    stderr(usage());
    return 1;
  } catch (error) {
    stderr(error.message);
    return 1;
  }
}

function isCliEntryPoint() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isCliEntryPoint()) {
  process.exitCode = runCli(process.argv.slice(2));
}
