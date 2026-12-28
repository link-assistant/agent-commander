import { captureTerminal } from 'command-stream';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { stringifyNotation } from './notation.mjs';
import { getTool, isToolSupported } from './tools/index.mjs';
import {
  buildChildEnvironment,
  normalizeExtraArgs,
  normalizeExtraEnv,
} from './tools/shell.mjs';

const READ_ONLY_OPENCODE_PERMISSION =
  '{"edit":"deny","bash":"deny","task":"deny"}';

const mappedModel = (tool, model) => {
  const mapper = tool.modelArg || tool.mapModelToId;
  return model && mapper ? mapper({ model }) : model;
};

const safetyArgs = ({ readOnly, approveEach, skipDefaultSafetyFlags }) => {
  if (readOnly) {
    return ['--sandbox', 'read-only', '--ask-for-approval', 'never'];
  }
  if (approveEach) {
    return ['--ask-for-approval', 'on-request'];
  }
  return skipDefaultSafetyFlags
    ? []
    : ['--dangerously-bypass-approvals-and-sandbox'];
};

const claudeArgs = (options, tool) => {
  const args = [];
  if (options.readOnly) {
    args.push('--permission-mode', 'plan');
  } else if (options.approveEach) {
    args.push('--permission-mode', 'default');
  } else if (!options.skipDefaultSafetyFlags) {
    args.push('--dangerously-skip-permissions');
  }
  if (options.model) {
    args.push('--model', mappedModel(tool, options.model));
  }
  if (options.appendSystemPromptFile) {
    args.push('--append-system-prompt-file', options.appendSystemPromptFile);
  } else if (options.systemPrompt) {
    args.push('--append-system-prompt', options.systemPrompt);
  }
  if (options.resume) {
    args.push('--resume', options.resume);
  }
  args.push('--ax-screen-reader');
  return args;
};

const codexArgs = (options, tool) => {
  const args = safetyArgs(options);
  if (options.model) {
    args.unshift('--model', mappedModel(tool, options.model));
  }
  args.push('--no-alt-screen');
  if (options.resume) {
    args.push('resume', options.resume);
  }
  return args;
};

const opencodeArgs = (options, tool) => {
  const args = ['--mini', '--no-replay'];
  if (options.model) {
    args.push('--model', mappedModel(tool, options.model));
  }
  if (options.resume) {
    args.push('--session', options.resume);
  }
  if (
    !options.readOnly &&
    !options.approveEach &&
    !options.skipDefaultSafetyFlags
  ) {
    args.push('--auto');
  }
  return args;
};

const agentArgs = (options, tool) => {
  const args = [];
  if (options.model) {
    args.push('--model', mappedModel(tool, options.model));
  }
  if (options.readOnly) {
    args.push('--permission-mode', 'readonly');
  } else if (options.planOnly) {
    args.push('--permission-mode', 'plan');
  } else if (options.approveEach) {
    args.push('--permission-mode', 'ask');
  }
  if (options.resume) {
    args.push('--resume', options.resume);
  }
  return args;
};

const geminiArgs = (options, tool) => {
  const args = [];
  if (options.model) {
    args.push('--model', mappedModel(tool, options.model));
  }
  if (options.readOnly) {
    args.push('--approval-mode', 'plan');
  } else if (options.approveEach) {
    args.push('--approval-mode', 'default');
  } else if (!options.skipDefaultSafetyFlags) {
    args.push('--yolo');
  }
  if (options.resume) {
    args.push('--resume', options.resume);
  }
  return args;
};

const qwenArgs = (options, tool) => {
  const args = [];
  if (options.model) {
    args.push('--model', mappedModel(tool, options.model));
  }
  if (options.readOnly) {
    args.push('--read-only');
  }
  if (options.resume) {
    args.push('--resume', options.resume);
  }
  return args;
};

const ARG_BUILDERS = {
  claude: claudeArgs,
  codex: codexArgs,
  opencode: opencodeArgs,
  agent: agentArgs,
  gemini: geminiArgs,
  qwen: qwenArgs,
  pi: ({ model }) => (model ? ['--model', model] : []),
};

const DEFAULT_CAPTURE_GEOMETRY = Object.fromEntries(
  Object.keys(ARG_BUILDERS).map((tool) => [
    tool,
    { cols: 80, aspectRatio: 4 / 3 },
  ])
);

// command-stream owns the standard formats. Keep LiNo frames in memory
// until the capture completes and skip rendering unrequested artifacts.
const ARTIFACTS = {
  svg: ['snapshot', 'recording'],
  gif: ['gif'],
  cast: ['cast'],
  frames: ['frames'],
  transcript: ['transcript'],
};

function selectArtifacts(
  requested = Object.keys(ARTIFACTS),
  frameFormat = 'lino'
) {
  if (!['lino', 'json'].includes(frameFormat)) {
    throw new TypeError('frameFormat must be lino or json');
  }
  const selected = new Set(requested);
  const unknown = [...selected].filter(
    (name) => !Object.hasOwn(ARTIFACTS, name)
  );
  if (unknown.length > 0) {
    throw new TypeError(
      `Unknown terminal artifact type: ${unknown.join(', ')}`
    );
  }
  const lino = frameFormat === 'lino' && selected.delete('frames');
  return { lino, native: [...selected].flatMap((name) => ARTIFACTS[name]) };
}

const launchEnvironment = ({ extraEnv, env, inheritEnv, tool, readOnly }) => {
  const entries = [
    // Interactive clients such as Codex refuse to start their TUI when the
    // parent process inherited TERM=dumb (common in CI).
    ['TERM', 'xterm-256color'],
    ...normalizeExtraEnv(extraEnv),
  ];
  if (tool === 'opencode' && readOnly) {
    entries.push(['OPENCODE_PERMISSION', READ_ONLY_OPENCODE_PERMISSION]);
  }
  return buildChildEnvironment({ extraEnv: entries, env, inheritEnv });
};

/**
 * Build an argv-based interactive launch without a shell or headless flags.
 */
export const buildAgentTuiLaunch = (options) => {
  const {
    tool: toolName,
    workingDirectory,
    executable,
    prefixArgs = [],
    extraArgs = [],
  } = options;
  if (!isToolSupported({ toolName })) {
    throw new Error(`Unsupported TUI tool: ${toolName}`);
  }
  if (!workingDirectory) {
    throw new Error('workingDirectory is required');
  }

  const tool = getTool({ toolName });
  const args = ARG_BUILDERS[toolName](options, tool);
  return {
    file: executable ?? tool.executable,
    args: [
      ...normalizeExtraArgs(prefixArgs),
      ...args,
      ...normalizeExtraArgs(extraArgs),
    ],
    cwd: workingDirectory,
    env: launchEnvironment({
      extraEnv: options.extraEnv,
      env: options.env,
      inheritEnv: options.inheritEnv,
      tool: toolName,
      readOnly: options.readOnly,
    }),
  };
};

const messageEvent = (line) => {
  const match = line.match(/^(?:[│┃>›❯•*]\s*)?(user|assistant):\s*(.*)$/i);
  if (!match) {
    return undefined;
  }
  return {
    type: 'message',
    role: match[1].toLowerCase(),
    content: match[2],
  };
};

const toolCallEvent = (line) => {
  const match = line.match(
    /^(?:[│┃>›❯•*]\s*)?tool[_ ]call:\s*([A-Za-z0-9_.-]+)(?:\s+(.*))?$/i
  );
  if (!match) {
    return undefined;
  }
  return {
    type: 'tool_call',
    name: match[1],
    input: match[2] ?? '',
  };
};

/**
 * Extract a stable cross-client message/tool-call stream from TUI text.
 */
export const normalizeTuiTranscript = (transcript) => {
  const events = [];
  for (const rawLine of transcript.split('\n')) {
    const line = rawLine.trim();
    const event = messageEvent(line) ?? toolCallEvent(line);
    if (event) {
      events.push(event);
    }
  }
  return events;
};

/**
 * Capture and drive an agent's real interactive terminal interface.
 */
export const captureAgentTui = async (options) => {
  const { tool, systemPrompt } = options;
  // Keep the Claude system prompt off argv (issue #60): pass it as a 0600
  // file that is removed when the capture ends.
  const systemPromptDir =
    tool === 'claude' && systemPrompt && !options.appendSystemPromptFile
      ? await mkdtemp(join(tmpdir(), 'agent-commander-tui-'))
      : null;
  const launchOptions = { ...options };
  if (systemPromptDir) {
    launchOptions.appendSystemPromptFile = join(
      systemPromptDir,
      'append-system-prompt.txt'
    );
    await writeFile(launchOptions.appendSystemPromptFile, systemPrompt, {
      mode: 0o600,
    });
  }
  try {
    return await runTuiCapture(launchOptions);
  } finally {
    if (systemPromptDir) {
      await rm(systemPromptDir, { recursive: true, force: true });
    }
  }
};

const runTuiCapture = async (options) => {
  const {
    tool,
    prompt,
    systemPrompt,
    promptAfter,
    promptKey = 'ENTER',
    startupInteractions = [],
    interactions = [],
    cols = DEFAULT_CAPTURE_GEOMETRY[tool]?.cols ?? 80,
    rows,
    aspectRatio = DEFAULT_CAPTURE_GEOMETRY[tool]?.aspectRatio ?? 4 / 3,
    settleMilliseconds,
    frameMode,
    recording,
    stopMarker,
    stopMarkerGraceMilliseconds,
    timeoutMilliseconds,
    artifactDirectory,
    artifactOptions,
    artifacts,
    onTrace,
  } = options;
  const launch = buildAgentTuiLaunch(options);
  const combinedPrompt =
    systemPrompt && tool !== 'claude'
      ? `${systemPrompt}\n\n${prompt ?? ''}`
      : prompt;
  const promptInteraction = combinedPrompt
    ? [{ after: promptAfter, text: combinedPrompt, key: promptKey }]
    : [];
  const selected = selectArtifacts(artifacts, options.frameFormat);
  const capture = await captureTerminal({
    ...launch,
    cols,
    rows,
    aspectRatio,
    settleMilliseconds,
    frameMode,
    recording,
    interactions: [
      ...startupInteractions,
      ...promptInteraction,
      ...interactions,
    ],
    stopMarker,
    stopMarkerGraceMilliseconds,
    timeoutMilliseconds,
    artifactDirectory,
    artifactOptions,
    artifacts: selected.native,
    onTrace,
  });
  if (selected.lino) {
    await writeLinoFrames(artifactDirectory, capture.frames);
  }
  return {
    ...capture,
    tool,
    events: normalizeTuiTranscript(capture.transcript),
  };
};

async function writeLinoFrames(artifactDirectory, frames) {
  if (artifactDirectory) {
    await writeFile(
      join(artifactDirectory, 'frames.lino'),
      `${stringifyNotation(frames, true)}\n`,
      { mode: 0o600 }
    );
  }
}
