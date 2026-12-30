import { RecordWindow } from '../capture.mjs';
import { configure } from './registry.mjs';
import { connectAgent } from './session.mjs';
import { ConnectorError } from './diagnostics.mjs';

/** Compatibility surface for callers opting into connector events via agent(). */
export function connectorController(options) {
  const events = new RecordWindow();
  let connection;
  const current = () => {
    if (!connection) {
      throw new ConnectorError('idle', 'Call start() first');
    }
    return connection;
  };
  return {
    async start({ onMessage, timeoutMs, detached, dryRun } = {}) {
      if (connection || detached || dryRun) {
        throw new ConnectorError(
          'unsupported',
          'Connect once in attached mode. Use probeConnector for diagnostics.'
        );
      }
      const resolved = configure({
        ...options,
        timeoutMs: timeoutMs ?? options.timeoutMs,
        onEvent(event) {
          events.push(event);
          onMessage?.(event);
          return options.onEvent?.(event);
        },
      });
      connection = await connectAgent(resolved);
      try {
        if (resolved.prompt !== undefined || resolved.promptFile) {
          await connection.sendMessage(resolved.prompt ?? '', {
            attachments: resolved.attachments,
          });
        }
        return connection;
      } catch (error) {
        await connection.close();
        throw error;
      }
    },
    sendMessage: (...args) => current().sendMessage(...args),
    interrupt: () => current().interrupt(),
    reply: (...args) => current().reply(...args),
    endInput: () => current().endInput(),
    stop: () => current().stop(),
    cancel: () => current().cancel(),
    detach: () => current().detach(),
    getSessionId: () => connection?.sessionId,
    getMessages: () => events.items.slice(),
    getDroppedRecords: () => events.dropped,
    getToolConfig: () => connection?.info,
  };
}
