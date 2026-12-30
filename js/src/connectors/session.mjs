import { connectorOutcome } from '../completion.mjs';
import { monitorRecord } from '../monitor-record.mjs';
import { ConnectorError, deadline, diagnostic } from './diagnostics.mjs';
import { requireFeatures, selectConnector } from './registry.mjs';

const closed = () => new ConnectorError('disconnected', 'Connector is closed');
const unsupported = (message) => new ConnectorError('unsupported', message);

/** A connection does not retain a transcript. Supply onEvent for streaming or recording. */
class Session {
  #driver;
  #monitor;
  #options;
  #abort;
  #closing;
  #failure;
  #pending;
  #ended = false;
  #sent = false;
  #complete;
  #reject;
  #resolve;
  #timer;

  constructor({ options, abort, info }) {
    this.#options = options;
    this.#abort = abort;
    this.info = info;
    this.sessionId = options.resume;
    // In-process SDKs and shared transports belong to the client host. An
    // owned native adapter replaces that identity before receiving events.
    options.observeProcess = (pid) => {
      this.#monitor?.close();
      this.#monitor = monitorRecord(options.tool, pid, true);
    };
  }

  #emit = (event) => {
    if (this.#closing) {
      return;
    }
    if (event.type === 'complete') {
      event = {
        ...event,
        outcome: connectorOutcome(this.#options.tool, event),
      };
    }
    this.sessionId = event.sessionId ?? this.sessionId;
    if (this.info.id !== 'queue') {
      this.#monitor ??= monitorRecord(this.#options.tool, process.pid);
      // The connector's Codex resume token is a thread identifier.
      this.#monitor?.publish(
        this.#options.tool === 'codex'
          ? { ...event, threadId: event.sessionId, sessionId: undefined }
          : event
      );
    }
    this.turnId = event.turnId ?? this.turnId;
    if (event.type === 'complete' && !event.queued) {
      this.#complete = event;
      clearTimeout(this.#timer);
      this.#resolve?.(event);
      this.#pending = undefined;
      this.turnId = undefined;
    }
    try {
      Promise.resolve(this.#options.onEvent?.(event)).catch(this.#fail);
    } catch (error) {
      this.#fail(error);
    }
  };

  #fail = (error) => {
    if (!this.#closing) {
      this.#failure = diagnostic(error, this.#options);
      this.close().catch(() => {});
      Promise.resolve()
        .then(() => this.#options.onDisconnect?.(this.#failure))
        .catch(() => {});
    }
  };

  async open(adapter) {
    const options = this.#options;
    try {
      const opening = Promise.resolve(
        adapter.open(options, this.#emit, this.#fail)
      );
      this.#driver = await deadline(
        () => opening,
        options.timeoutMs,
        () => {
          this.#abort.abort();
          opening.then((driver) => driver.close()).catch(() => {});
        }
      );
      if (this.#failure) {
        await this.#driver.close();
        throw this.#failure;
      }
      this.sessionId = this.#driver.sessionId ?? this.sessionId;
      if (this.#driver.sessionId && this.#driver.sessionId !== options.resume) {
        this.#monitor ??= monitorRecord(options.tool, process.pid);
        this.#monitor?.publish(
          options.tool === 'codex'
            ? { threadId: this.#driver.sessionId }
            : { sessionId: this.#driver.sessionId }
        );
      }
      this.info = {
        ...this.info,
        version: this.#driver.version ?? this.info.version,
        server: this.#driver.server ?? this.info.server,
        capabilities: this.#driver.capabilities ?? this.info.capabilities,
      };
      requireFeatures(options, this.info.capabilities);
      return this;
    } catch (error) {
      await this.close().catch(() => {});
      throw this.#failure ?? diagnostic(error, options);
    }
  }

  #check(capability) {
    if (this.#failure || this.#closing) {
      throw this.#failure ?? closed();
    }
    if (!this.info.capabilities.includes(capability)) {
      throw unsupported(
        `${this.info.tool}/${this.info.id} lacks ${capability}. Available: ${this.info.capabilities.join(', ')}`
      );
    }
  }

  async #call(action) {
    try {
      return await deadline(action, this.#options.timeoutMs);
    } catch (error) {
      if (error.code === 'timeout') {
        this.#fail(error);
      }
      // A startup diagnostic can close the session while a send is still
      // awaiting spawn or stdin. Preserve the error that triggered teardown.
      throw this.#failure ?? diagnostic(error, this.#options);
    }
  }

  #begin() {
    this.#complete = undefined;
    this.#pending = new Promise((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
    // Event-only consumers need never await completion.
    this.#pending.catch(() => {});
    this.#timer = setTimeout(
      () =>
        this.#fail(
          new ConnectorError(
            'timeout',
            'Turn deadline exceeded. Delivery may be unconfirmed.'
          )
        ),
      this.#options.timeoutMs
    );
  }

  #validate(mode, attachments) {
    if (!['prompt', 'queue', 'steer'].includes(mode)) {
      throw unsupported('Expected prompt, queue or steer');
    }
    this.#check(mode);
    if (attachments !== undefined && !Array.isArray(attachments)) {
      throw unsupported('Provide attachments as an array');
    }
    if (attachments?.length) {
      this.#check('attachments');
    }
    if (this.#ended) {
      throw closed();
    }
    if (mode === 'prompt' && this.#sent) {
      this.#check('successive');
      if (this.#pending && this.info.id !== 'pty') {
        throw unsupported(
          'Turn in progress. Wait for completion or explicitly queue or steer.'
        );
      }
    }
  }

  async sendMessage(content, options = {}) {
    const { mode = 'prompt', attachments } = options;
    this.#validate(mode, attachments);
    const started = !this.#pending && mode !== 'steer';
    if (started) {
      this.#begin();
    }
    const sent = this.#sent;
    this.#sent = true;
    try {
      const receipt = await this.#call(() =>
        this.#driver.send(content, { ...options, mode })
      );
      this.sessionId = receipt.sessionId ?? this.sessionId;
      if (this.#pending) {
        this.turnId = receipt.turnId ?? this.turnId;
      }
      return receipt;
    } catch (error) {
      if (started) {
        clearTimeout(this.#timer);
        this.#reject(error);
        this.#pending = undefined;
        if (['unsupported', 'invalid'].includes(error.code)) {
          this.#sent = sent;
        } else {
          // Delivery may have succeeded. Do not submit the same input again.
          this.#ended = true;
        }
      }
      throw error;
    }
  }

  async waitForCompletion() {
    if (this.#pending || this.#complete) {
      return await (this.#pending ?? this.#complete);
    }
    throw this.#failure ?? new ConnectorError('idle', 'No active turn');
  }

  async interrupt() {
    this.#check('interrupt');
    return await this.#call(() => this.#driver.interrupt());
  }

  async reply(requestId, response) {
    this.#check('reply');
    return await this.#call(() => this.#driver.reply(requestId, response));
  }

  async endInput() {
    if (!this.#ended) {
      this.#ended = true;
      await this.#call(() => this.#driver.endInput?.());
    }
  }

  async stop() {
    try {
      await this.endInput();
      if (this.#pending || this.#complete) {
        return await this.waitForCompletion();
      }
    } finally {
      await this.close();
    }
  }

  async cancel() {
    try {
      if (this.#pending && this.info.capabilities.includes('interrupt')) {
        await this.interrupt();
      }
    } finally {
      await this.close();
    }
  }

  async detach() {
    if (this.info.ownership !== 'shared') {
      throw unsupported(
        'Cannot detach from an owned process. Use close() for termination.'
      );
    }
    await this.close();
  }

  close() {
    if (!this.#closing) {
      clearTimeout(this.#timer);
      this.#monitor?.close();
      this.#reject?.(this.#failure ?? closed());
      this.#closing = Promise.resolve().then(async () => {
        this.#abort.abort();
        await this.#driver?.close();
      });
    }
    return this.#closing;
  }
}

/** Explicit connector API. No prompt is implicitly submitted during connect or resume. */
export async function connectAgent(options) {
  const selected = await selectConnector({ ...options, probeOnly: false });
  return await new Session(selected).open(selected.adapter);
}
