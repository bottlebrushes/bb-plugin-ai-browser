export interface ModelRequest {
  model: string;
  system: string;
  content: unknown[];
  schema?: unknown;
  timeoutMs?: number;
}
export interface ModelReply {
  output: unknown;
  usage: Record<string, unknown>;
}
export function claudeEnvironment(route: { baseUrl: string; token: string }, home: string, env?: NodeJS.ProcessEnv): Record<string, string>;
export function checkSealed(bin: string): Promise<void>;
export function runClaude(route: { baseUrl: string; token: string }, request: ModelRequest, signal?: AbortSignal, bin?: string): Promise<ModelReply>;
export function ask(
  claude: { baseUrl: string; token: string } | { held: { ask(request: ModelRequest, signal?: AbortSignal): Promise<ModelReply> } },
  request: ModelRequest,
  signal?: AbortSignal,
): Promise<ModelReply>;
export function strictSchema(schema: unknown): unknown;
