import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { geminiTool } from '../../js/src/tools/index.mjs';

export function runGemini(env, run = spawnSync) {
  const options = {
    model: env.TEST_MODEL || 'flash',
    prompt: env.TEST_PROMPT || 'Say hello.',
    json: true,
    yolo: false,
  };
  const args = geminiTool.buildArgs(options);
  const verbose = env.VERBOSE === 'true';
  if (verbose) {
    console.log(geminiTool.buildCommand(options));
  }
  const { error, status, stdout, stderr } = run('gemini', args, {
    encoding: 'utf8',
    timeout: 60000,
    killSignal: 'SIGKILL',
  });
  if (error) throw error;
  if (verbose) console.log(stdout, stderr);
  if (status !== 0) throw new Error('Gemini failed with status ' + status);
  const output = { output: stdout };
  const events = geminiTool.parseOutput(output);
  const last = events.at(-1);
  if (geminiTool.detectErrors(output).hasError ||
      last?.type !== 'result' || last.status !== 'success') {
    throw new Error('Expected a successful Gemini result with no errors');
  }
  console.log('Gemini usage', geminiTool.extractUsage(output));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runGemini(process.env);
}
