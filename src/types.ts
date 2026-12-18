// Shared contracts. Types only: Node strips them at load time, so no enums and no parameter properties.
import type { ReasoningEffort } from './config.ts';

export type ToolCall = { id: string; name: string; arguments: string };
export type Attachment = { name: string } & (
  { kind: 'text'; text: string } | { kind: 'image'; mime: 'image/jpeg' | 'image/png'; data: string }
);
export type Message =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string; attachment?: Attachment }
  // native: the provider's own content blocks for this reply (Anthropic thinking + signature). Opaque; sent back unmodified.
  | { role: 'assistant'; content: string; tool_calls?: ToolCall[]; native?: unknown[] }
  | { role: 'tool'; tool_call_id: string; content: string; is_error: boolean };
// prompt_tokens counts every input token, cached or not; the cache fields are the subsets read from and written to the prompt cache.
export type Usage = { prompt_tokens: number; completion_tokens: number; cache_read_tokens?: number; cache_write_tokens?: number };
export type Completion = {
  content: string;
  tool_calls: ToolCall[];
  finish_reason: string; // normalized: 'stop' | 'tool_calls' | 'length'; anything else is the provider's own value
  usage: Usage | null; // null = the provider did not report usage; never estimated
  attempts: number;
  ttft_ms: number | null;
  native?: unknown[];
  stream_end?: 'done' | 'eof'; // how the HTTP stream ended; undefined for providers without a stream
};
export type ToolSchema = {
  name: string;
  description: string;
  parameters: { type: 'object'; properties: Record<string, { type: string; description: string; enum?: string[]; items?: Record<string, unknown> }>; required: string[]; additionalProperties?: boolean };
};
export type ModelInfo = { id: string; context?: number; input?: number; output?: number };
// calibrated: the estimate was scaled by the session's learned token/byte ratio (absent means raw wire bytes).
export type ContextUsage = { estimated: number; budget: number; compaction?: 'running' | 'failed' | 'trimmed'; calibrated?: boolean };
export interface Provider {
  model: string;
  api: string; // 'openai' | 'anthropic' | 'scripted'; logged with every request
  listModels?(signal: AbortSignal): Promise<ModelInfo[]>;
  selectModel?(model: ModelInfo, effort?: ReasoningEffort): void;
  // Preserve the current user message by reference so the loop can track the active turn after trimming.
  fitContext?(messages: Message[], tools: ToolSchema[], currentTurnStart: number, onUsage?: (usage: ContextUsage) => void, signal?: AbortSignal): Promise<Message[]>;
  complete(messages: Message[], tools: ToolSchema[], onDelta: (text: string) => void, signal?: AbortSignal): Promise<Completion>;
}
