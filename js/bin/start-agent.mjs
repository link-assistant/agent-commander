#!/usr/bin/env node

/**
 * start-agent CLI command
 * Start an agent with specified configuration
 */

import { runResult } from '../src/run-result.mjs';
import { AgentController } from '../src/agent-controller.mjs';
import { checkConfig, resolveConfig } from '../src/config/index.mjs';
import {
  parseStartAgentArgs,
  showStartAgentHelp,
  validateStartAgentOptions,
} from '../src/cli-parser.mjs';
import {
  parseNdjsonLine,
  stringifyNdjsonLine,
} from '../src/streaming/ndjson.mjs';

/**
 * Build a per-command approval consumer bridge over the process's own stdio.
 *
 * The agent controller normalizes each native permission request and hands it
 * to `onPermissionRequest`. Here we emit that normalized request to stdout as
 * an NDJSON line and wait for the consumer to reply on stdin with a matching
 * `{ "type": "permission_response", "id": <id>, "decision": "once|always|reject" }`
 * frame. The decision is resolved back to the controller, which forwards it to
 * the native CLI's stdin in the correct wire format.
 *
 * @returns {Function} async (normalizedRequest) => 'once' | 'always' | 'reject'
 */
function createStdioApprovalBridge() {
  const pending = new Map();
  let buffer = '';

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      const message = parseNdjsonLine({ line });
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
      process.stdout.write(stringifyNdjsonLine({ value: relayed }));
    });
}

function reportResult(result, resultJson) {
  if (resultJson) {
    const response = runResult(result);
    console.log(JSON.stringify(response));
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

async function main() {
  const args = process.argv.slice(2);
  if (
    args.some(
      (arg, index) =>
        !['--tool-arg', '--docker-arg'].includes(args[index - 1]) &&
        /^--(connector|connector-config|connector-stdio|list-connectors|probe-connector)(=|$)/.test(
          arg
        )
    )
  ) {
    const { connectorMain } = await import('../src/connectors/cli.mjs');
    return connectorMain(args);
  }
  const parsed = parseStartAgentArgs(args, true);

  // Show help if requested
  if (parsed.help) {
    showStartAgentHelp();
    process.exit(0);
  }

  if (parsed.checkConfig) {
    console.log(JSON.stringify(checkConfig(parsed.checkConfig)));
    return;
  }
  if (parsed.showConfig) {
    if (!parsed.tool) {
      throw new Error('--tool is required');
    }
    console.log(JSON.stringify(resolveConfig(parsed, 'cli', true)));
    return;
  }
  const options = resolveConfig(parsed, 'cli');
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
      ? createStdioApprovalBridge()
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
      attached: (options.attached ?? !options.detached) && !options.resultJson,
      timeoutMs: options.timeoutMs,
      closeTimeoutMs: options.closeTimeoutMs,
    });

    // Exit with the agent's exit code
    if (!options.detached && !options.dryRun) {
      const result = await agentController.stop();
      process.exitCode = reportResult(result, options.resultJson);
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
