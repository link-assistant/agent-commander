/** Configuration and per-call overrides accepted by the controller. */
export interface ConfigOptions {
  tool?: string;
  workingDirectory?: string;
  configFiles?: string | string[];
  configLino?: string | string[];
  discoverConfig?: boolean;
  trustProjectConfig?: boolean;
  profile?: string;
  connector?: string;
  connectorConfig?: string | Record<string, unknown>;
  protocol?: string;
  transport?: string;
  endpoint?: string;
  sandbox?: boolean | 'read-only' | 'workspace-write' | 'danger-full-access';
  approvalMode?: 'never' | 'on-request' | 'on-failure' | 'untrusted';
  prompt?: string;
  promptFile?: string;
  systemPrompt?: string;
  model?: string;
  reasoningEffort?: string;
  reasoningSummary?: 'auto' | 'concise' | 'detailed' | 'none';
  serviceTier?: 'default' | 'flex' | 'fast' | 'ultrafast';
  maxOutputTokens?: number;
  temperature?: number;
  readOnly?: boolean;
  planOnly?: boolean;
  approveEach?: boolean;
  webAccess?: boolean;
  liveInput?: boolean;
  json?: boolean;
  resultLino?: boolean;
  resultJson?: boolean;
  resume?: string;
  timeoutMs?: number;
  closeTimeoutMs?: number;
  backgroundWaitMs?: number;
  mcpConfig?: string | object;
  strictMcpConfig?: boolean;
  jsonSchema?: string | object;
  additionalDirectories?: string | string[];
  attachments?: string | string[];
  inputFiles?: string[];
  gateway?: {
    baseUrl?: string;
    router?: string;
    tokenEnv?: string;
    standaloneWebSearch?: boolean;
  };
  isolation?: 'none' | 'screen' | 'docker';
  screenName?: string;
  containerName?: string;
  dockerImage?: string;
  dockerNetwork?: string;
  dockerMemory?: string;
  dockerCpus?: string | number;
  dockerArgs?: string[];
  dockerKeepContainer?: boolean;
  handleSignals?: boolean;
  failFastOnAuthError?: boolean;
  toolOptions?: Record<string, unknown>;
  toolOverrides?: Record<string, unknown>;
  onPermissionRequest?: (
    request: Record<string, unknown>
  ) => Promise<'once' | 'always' | 'reject'>;
}

export interface AgentOptions extends ConfigOptions {
  tool: string;
  workingDirectory: string;
}

export interface EffectiveConfig {
  values: Record<string, string | number | boolean | string[]>;
  sources: Record<string, { source: string; line: number }>;
}

export interface AgentResult {
  exitCode: number | null;
  sessionId?: string | null;
  output: { plain: string; parsed: unknown[] | null };
  metadata: { success: boolean; [key: string]: unknown };
  [key: string]: unknown;
}

export interface Controller {
  start(options?: {
    attached?: boolean;
    detached?: boolean;
    dryRun?: boolean;
    timeoutMs?: number;
    closeTimeoutMs?: number;
    signalHandlers?: boolean;
    onMessage?: (message: unknown) => void;
    onOutput?: (chunk: { type: 'stdout' | 'stderr'; data: string }) => void;
  }): Promise<void>;
  stop(options?: {
    dryRun?: boolean;
    closeTimeoutMs?: number;
    backgroundWaitMs?: number;
  }): Promise<AgentResult>;
  cancel(): Promise<AgentResult>;
  sendMessage(content: string | object[]): boolean;
  interrupt(): boolean;
  endInput(): void;
  getMessages(): object[];
  getSessionId(): string | null;
  getToolConfig(): object | null;
}

export function parseNotation(text: string): unknown;
export function stringifyNotation(value: unknown, pretty?: boolean): string;
export function normalizeArguments(argv: string[]): string[];
export function checkConfig(path: string): { valid: true };
export function inspectConfig(
  options: ConfigOptions & { tool: string }
): EffectiveConfig;
export function agent(options: AgentOptions): Controller;
export function createConfigScope(options?: ConfigOptions): {
  agent(options?: ConfigOptions): Controller;
  inspectConfig(options?: ConfigOptions): EffectiveConfig;
};
