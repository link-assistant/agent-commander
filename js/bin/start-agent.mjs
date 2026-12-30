#!/usr/bin/env node
import { version } from '../src/cli-runtime.mjs';

/**
 * start-agent CLI command
 * Start an agent with specified configuration
 */

const { runResult } = await import('../src/run-result.mjs');
const { AgentController } = await import('../src/agent-controller.mjs');
const { checkConfig, resolveConfig } = await import('../src/config/index.mjs');
const { parseStartAgentArgs, showStartAgentHelp, validateStartAgentOptions } =
  await import('../src/cli-parser.mjs');
const { normalizeArguments, parseNotation, stringifyNotation } =
  await import('../src/notation.mjs');

function report(value, json) {
  console.log(json ? JSON.stringify(value) : stringifyNotation(value));
}

/**
 * Build a per-command approval consumer bridge over the process's own stdio.
 *
 * The agent controller normalizes each native permission request and hands it
 * to `onPermissionRequest`. Here we emit that normalized request to stdout as
 * a LiNo line (or NDJSON with --json) and wait for the consumer to reply on stdin with a matching
 * `{ "type": "permission_response", "id": <id>, "decision": "once|always|reject" }`
 * frame. The decision is resolved back to the controller, which forwards it to
 * the native CLI's stdin in the correct wire format.
 *
 * @returns {Function} async (normalizedRequest) => 'once' | 'always' | 'reject'
 */
function createStdioApprovalBridge(json) {
  const pending = new Map();
  let buffer = '';

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      let message;
      try {
        message = parseNotation(line);
      } catch {
        // Ignore unrelated stdin lines, as in the legacy NDJSON bridge.
        continue;
      }
      if (
        message &&
        message.type === 'permission_response' &&
        message.id !== null &&
        message.id !== undefined &&
        pending.has(message.id)
      ) {
        const resolve = pending.get(message.id);
        pending.delete(message.id);
        resolve(message.decision);
      }
    }
  });

  return (request) =>
    new Promise((resolve) => {
      pending.set(request.id, resolve);
      // `raw` carries the unnormalized native frame; omit it from the relayed
      // event so the consumer sees a clean, tool-agnostic request.
      const relayed = { ...request };
      delete relayed.raw;
      report(relayed, json);
    });
}

function collectingResult({ resultJson, resultLino }) {
  return resultJson || resultLino;
}

function reportResult(result, options) {
  if (collectingResult(options)) {
    const response = runResult(result);
    report(response, options.resultJson);
    if (!response.success) {
      return result.errorType === 'timeout' ? 124 : result.exitCode || 1;
    }
  }
  if (result.errorType === 'timeout') {
    console.error(result.metadata.errorMessage);
    return 124;
  }
  return result.metadata.terminatedAfterResult && result.metadata.success
    ? 0
    : (result.exitCode ?? 1);
}

function explicitConnector(args) {
  return args.some(
    (arg, index) =>
      !['--tool-arg', '--docker-arg'].includes(args[index - 1]) &&
      arg !== '--connector=cli' &&
      !(arg === '--connector' && args[index + 1] === 'cli') &&
      /^--(connector|connector-config|connector-stdio|list-connectors|probe-connector)(=|$)/.test(
        arg
      )
  );
}

function startOptions(args) {
  // A connector selected in a settings file validates its own host flags.
  let unknown;
  const parsed = parseStartAgentArgs(args, true, (error) => {
    unknown ??= error;
  });
  if (
    unknown &&
    !(
      parsed.tool &&
      parsed.workingDirectory &&
      !parsed.showConfig &&
      !parsed.checkConfig &&
      !parsed.help &&
      resolveConfig(parsed, 'cli').useConnectorHost
    )
  ) {
    throw unknown;
  }
  return parsed;
}

async function main() {
  const args = normalizeArguments(process.argv.slice(2));
  if (explicitConnector(args)) {
    const { connectorMain } = await import('../src/connectors/cli.mjs');
    return connectorMain(args);
  }
  const parsed = startOptions(args);

  if (parsed.version) {
    console.log(version);
    return;
  }

  // Show help if requested
  if (parsed.help) {
    showStartAgentHelp();
    process.exit(0);
  }

  if (parsed.checkConfig) {
    report(checkConfig(parsed.checkConfig), parsed.format === 'json');
    return;
  }
  if (parsed.showConfig) {
    if (!parsed.tool) {
      throw new Error('--tool is required');
    }
    report(resolveConfig(parsed, 'cli', true), parsed.format === 'json');
    return;
  }
  return launch(args, resolveConfig(parsed, 'cli'));
}

async function launch(args, options) {
  if (options.useConnectorHost) {
    const { connectorMain } = await import('../src/connectors/cli.mjs');
    return connectorMain(args);
  }
  // Validate options
  const validation = validateStartAgentOptions(options);
  if (!validation.valid) {
    console.error('Error: Invalid options\n');
    validation.errors.forEach((error) => console.error(`  - ${error}`));
    console.error('\nRun "start-agent --help" for usage information.');
    process.exit(1);
  }

  try {
    // When per-command approval is requested, bridge the relay to this
    // process's stdio so an external consumer can approve/reject each command.
    const onPermissionRequest = options.approveEach
      ? createStdioApprovalBridge(options.format === 'json')
      : undefined;

    // Create agent controller
    const agentController = new AgentController({
      ...options,
      onPermissionRequest,
    });

    // Start the agent
    await agentController.start({
      dryRun: options.dryRun,
      detached: options.detached,
      attached:
        (options.attached ?? !options.detached) && !collectingResult(options),
      timeoutMs: options.timeoutMs,
      closeTimeoutMs: options.closeTimeoutMs,
    });

    // Exit with the agent's exit code
    if (!options.detached && !options.dryRun) {
      const result = await agentController.stop();
      process.exitCode = reportResult(result, options);
    }
  } catch (error) {
    console.error('Error:', error.message);
    process.exitCode = 1;
  } finally {
    if (options.approveEach) {
      process.stdin.pause();
    }
  }
}

main().catch((error) => {
  console.error('Error:', error.message);
  process.exitCode = 1;
});
