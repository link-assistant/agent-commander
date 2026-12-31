export type MessageMode = 'prompt' | 'queue' | 'steer';
export type Content = string | Record<string, unknown>[];
export type RequestId = number | string;
export interface SendOptions {
  mode?: MessageMode;
  turnId?: string;
  attachments?: (string | Record<string, unknown>)[];
}
export interface ConnectorEvent {
  type: string;
  native?: unknown;
  text?: string;
  reasoning?: string;
  delta?: boolean;
  usage?: unknown;
  error?: unknown;
  requestId?: RequestId;
  sessionId?: string;
  turnId?: string;
  queued?: number;
  exitCode?: number;
  status?: string;
}
export interface Receipt {
  status: 'unconfirmed' | 'accepted' | 'queued' | 'delivered';
  sessionId?: string;
  turnId?: string;
  requestId?: RequestId;
  queueId?: string;
}
export interface ConnectorInfo {
  tool: string;
  id: string;
  protocol: string;
  input: string;
  output: string | string[];
  transport: string;
  ownership: 'owned' | 'shared';
  capabilities: string[];
  version?: string;
  server?: string | Record<string, unknown>;
  dependency?: string;
  referenceVersion?: string;
}
export class ConnectorError extends Error {
  constructor(code: string, message: string);
  code: string;
}
export interface ConnectorOptions {
  tool?: string;
  connector?: string;
  connectorConfig?: string | Record<string, unknown>;
  configLino?: string | string[];
  configFiles?: string | string[];
  discoverConfig?: boolean;
  trustProjectConfig?: boolean;
  profile?: string;
  protocol?: string;
  transport?: string;
  reasoningEffort?: string;
  thinking?: boolean;
  reasoningSummary?: 'auto' | 'concise' | 'detailed' | 'none';
  serviceTier?: 'default' | 'flex' | 'fast' | 'ultrafast';
  endpoint?: string;
  executable?: string;
  workingDirectory?: string;
  resume?: string;
  taskId?: string;
  required?: string[];
  tokenEnv?: string;
  timeoutMs?: number;
  model?: string;
  readOnly?: boolean;
  planOnly?: boolean;
  approveEach?: boolean;
  onEvent?(event: ConnectorEvent): void | Promise<void>;
  onDisconnect?(error: ConnectorError): void;
  [option: string]: unknown;
}
export interface Connection {
  info: ConnectorInfo;
  sessionId?: string;
  turnId?: string;
  sendMessage(content: Content, options?: SendOptions): Promise<Receipt>;
  waitForCompletion(): Promise<ConnectorEvent>;
  reply(requestId: RequestId, response: unknown): Promise<unknown>;
  interrupt(): Promise<unknown>;
  endInput(): Promise<void>;
  stop(): Promise<ConnectorEvent | undefined>;
  cancel(): Promise<void>;
  detach(): Promise<void>;
  close(): Promise<void>;
}
type MaybeAsync<T> = T | Promise<T>;
export interface Driver {
  sessionId?: string;
  capabilities?: string[];
  send(content: Content, options: SendOptions): MaybeAsync<Receipt>;
  close(): MaybeAsync<void>;
  reply?(requestId: RequestId, response: unknown): MaybeAsync<unknown>;
  interrupt?(): MaybeAsync<unknown>;
  endInput?(): MaybeAsync<void>;
}
export interface Adapter extends Omit<ConnectorInfo, 'tool'> {
  tools: string[];
  needsBinary?: boolean;
  requiresEndpoint?: boolean;
  probe?(
    options: ConnectorOptions
  ): MaybeAsync<Partial<ConnectorInfo> & { available: boolean }>;
  open(
    options: ConnectorOptions & { signal: AbortSignal },
    emit: (event: ConnectorEvent) => void,
    fail: (error: Error) => void
  ): MaybeAsync<Driver>;
}
export function connectAgent(options: ConnectorOptions): Promise<Connection>;
export function listConnectors(tool?: string): ConnectorInfo[];
export function registerConnector(adapter: Adapter): () => void;
export function probeConnector(options: ConnectorOptions): Promise<
  | (ConnectorInfo & { available: true })
  | {
      available: false;
      code: string;
      message: string;
      tool?: string;
      id?: string;
    }
>;
