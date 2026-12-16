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
export type Usage = { prompt_tokens: number; completion_tokens: number };
export type Completion = {
  content: string;
  tool_calls: ToolCall[];
  finish_reason: string; // normalized: 'stop' | 'tool_calls' | 'length'; anything else is the provider's own value
  usage: Usage | null; // null = the provider did not report usage; never estimated
  attempts: number;
  ttft_ms: number | null;
  native?: unknown[];
};
export type ToolSchema = {
  name: string;
  description: string;
  parameters: { type: 'object'; properties: Record<string, { type: string; description: string; enum?: string[]; items?: { type: 'string' } }>; required: string[]; additionalProperties?: boolean };
};
export type ModelInfo = { id: string; context?: number; input?: number; output?: number };
export type ContextUsage = { estimated: number; budget: number; compaction?: 'running' | 'failed' | 'trimmed' };
export interface Provider {
  model: string;
  api: string; // 'openai' | 'anthropic' | 'scripted'; logged with every request
  listModels?(signal: AbortSignal): Promise<ModelInfo[]>;
  selectModel?(model: ModelInfo, effort?: ReasoningEffort): void;
  // Preserve the current user message by reference so the loop can track the active turn after trimming.
  fitContext?(messages: Message[], tools: ToolSchema[], currentTurnStart: number, onUsage?: (usage: ContextUsage) => void, signal?: AbortSignal): Promise<Message[]>;
  complete(messages: Message[], tools: ToolSchema[], onDelta: (text: string) => void, signal?: AbortSignal): Promise<Completion>;
}
