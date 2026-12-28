import { guardOptions, openPeer, unsupported } from './rpc-client.mjs';
import { codex, openQueue, queueArgs, threadOptions } from './rpc-codex.mjs';
import { acp } from './rpc-acp.mjs';
import { mcp } from './rpc-mcp.mjs';
import { pi } from './rpc-pi.mjs';

const live = [
  'prompt',
  'successive',
  'interrupt',
  'reply',
  'resume',
  'attachments',
  'partial',
];
const controls = [...live, 'queue', 'steer'];
const permissions = ['readOnly', 'approveEach', 'planOnly', 'sandboxMode'];

function requireCommand(options, command) {
  if (!new RegExp(`^\\s*${command}\\s`, 'm').test(options.help)) {
    unsupported(`${options.tool} help does not advertise ${command}`);
  }
  return [command];
}

function acpArgs(options) {
  guardOptions(options, permissions);
  switch (options.tool) {
    case 'codex':
    case 'claude':
      return [];
    case 'qwen':
    case 'gemini':
      for (const flag of ['--acp', '--experimental-acp']) {
        if (options.help?.includes(flag)) {
          return [flag];
        }
      }
      unsupported('Installed CLI lacks --acp and --experimental-acp');
      return [];
    default:
      return requireCommand(options, 'acp');
  }
}

function piArgs(options) {
  guardOptions(options, permissions);
  if (!options.help?.includes('--mode') || !/\brpc\b/i.test(options.help)) {
    unsupported('Installed Pi lacks --mode rpc');
  }
  const args = ['--mode', 'rpc'];
  if (options.resume) {
    args.push('--session', options.resume);
  }
  if (options.model) {
    args.push('--model', options.model);
  }
  return args;
}

function mcpArgs(options) {
  guardOptions(options, ['planOnly', 'approveEach']);
  if (options.tool === 'claude') {
    guardOptions(options, ['readOnly', 'sandboxMode', 'resume']);
    if (options.mcpTool === 'SendMessage') {
      if (!options.recipient) {
        unsupported('SendMessage requires an explicit recipient');
      }
      guardOptions(options, ['model']);
    } else if (
      options.recipient ||
      (options.mcpTool && options.mcpTool !== 'Agent')
    ) {
      unsupported('Choose Agent or SendMessage with a recipient');
    }
    return [...requireCommand(options, 'mcp'), 'serve'];
  }
  guardOptions(options, ['recipient', 'mcpTool']);
  if (options.resume) {
    guardOptions(options, ['model', 'readOnly', 'sandboxMode']);
  }
  return requireCommand(options, 'mcp-server');
}

function rpcAdapter(metadata, argsFor, initialize) {
  const { transport = 'stdio', capabilities = live } = metadata;
  const remote = transport !== 'stdio';
  return {
    input: remote ? 'json' : 'jsonl',
    output: remote ? 'json' : 'jsonl',
    ownership: remote ? 'shared' : 'owned',
    transport,
    capabilities,
    ...metadata,
    async probe(options) {
      const args = argsFor(options);
      if (remote && options.probeOnly) {
        const peer = await openPeer(options, args, () => {});
        try {
          const { result } = await peer.submit('initialize', {
            clientInfo: { name: 'agent_commander', version: '1.0.0' },
          });
          return { available: true, server: result?.userAgent };
        } finally {
          await peer.close();
        }
      }
      return { available: true };
    },
    async open(options, emit, fail) {
      const peer = await openPeer(options, argsFor(options), fail);
      try {
        const driver = await initialize({
          peer,
          options,
          emit,
          fail,
          capabilities,
        });
        return { ...driver, close: peer.close };
      } catch (error) {
        await peer.close();
        throw error;
      }
    },
  };
}

function appServer(id, transport) {
  const argsFor = (options) => {
    threadOptions(options);
    if (transport !== 'stdio') {
      return null;
    }
    const args = requireCommand(options, 'app-server');
    if (options.maxConcurrentThreads !== undefined) {
      args.push(
        '-c',
        `agents.max_concurrent_threads_per_session=${options.maxConcurrentThreads}`
      );
    }
    return args;
  };
  return rpcAdapter(
    {
      id,
      tools: ['codex'],
      protocol: 'codex-app-server-v2',
      transport,
      capabilities: controls,
    },
    argsFor,
    codex
  );
}

const bridge = (tool, executable, dependency) =>
  rpcAdapter(
    {
      id: 'acp',
      tools: [tool],
      protocol: 'acp-v1',
      executables: { [tool]: executable },
      dependency,
      skipHelp: true,
    },
    acpArgs,
    acp
  );

export const adapters = [
  appServer('app-server', 'stdio'),
  appServer('app-server-unix', 'unix'),
  appServer('app-server-ws', 'websocket'),
  {
    id: 'queue',
    tools: ['codex'],
    protocol: 'codex-queue',
    transport: 'cli',
    input: 'text',
    output: 'text',
    ownership: 'shared',
    needsBinary: true,
    capabilities: ['prompt', 'queue', 'resume'],
    probe(options) {
      requireCommand(options, 'queue');
      queueArgs(options);
      return { available: true };
    },
    open: openQueue,
  },
  rpcAdapter(
    { id: 'rpc', tools: ['pi'], protocol: 'pi-rpc', capabilities: controls },
    piArgs,
    pi
  ),
  rpcAdapter(
    {
      id: 'acp',
      tools: ['gemini', 'qwen', 'opencode', 'agy', 'antigravity'],
      executables: { antigravity: 'agy' },
      protocol: 'acp-v1',
    },
    acpArgs,
    acp
  ),
  bridge('codex', 'codex-acp', '@zed-industries/codex-acp@0.16.0'),
  bridge(
    'claude',
    'claude-agent-acp',
    '@agentclientprotocol/claude-agent-acp@0.120.1'
  ),
  rpcAdapter(
    {
      id: 'mcp',
      tools: ['codex'],
      protocol: 'mcp',
      capabilities: ['prompt', 'successive', 'reply', 'resume'],
    },
    mcpArgs,
    mcp
  ),
  rpcAdapter(
    {
      id: 'mcp',
      tools: ['claude'],
      protocol: 'mcp',
      capabilities: ['prompt', 'successive', 'reply'],
    },
    mcpArgs,
    mcp
  ),
];
