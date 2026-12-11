import { ProviderError, type Wire } from './provider.ts';
import type { Message, ToolCall } from './types.ts';

export const ANTHROPIC_VERSION = '2026-10-21';

const FINISH: Record<string, string> = { end_turn: 'stop', stop_sequence: 'stop', tool_use: 'tool_calls', max_tokens: 'length', model_context_window_exceeded: 'length' };
const RETRYABLE = /^(overloaded_error|rate_limit_error|api_error|timeout_error)$/;

// tool_use.input must be a JSON object, even when the model's arguments were malformed.
function input(json: string): Record<string, unknown> {
  try {
    const v = JSON.parse(json);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

// Messages API shape: roles alternate, so neighbours with the same role are merged into one message.
// That puts every tool_result of a step in one user message, with any following text after them.
function blocksFor(m: Message): unknown[] {
  if (m.role === 'user') return [{ type: 'text', text: m.content }];
  if (m.role === 'tool') return [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content, is_error: m.is_error }];
  if (m.role === 'assistant') return m.native ?? [
    ...(m.content.trim() ? [{ type: 'text', text: m.content }] : []), // empty text blocks are rejected
    ...(m.tool_calls ?? []).map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: input(c.arguments) })),
  ];
  return [];
}

function toWire(messages: Message[]) {
  const out: { role: 'user' | 'assistant'; content: any[] }[] = [];
  const push = (role: 'user' | 'assistant', blocks: unknown[]) => {
    if (!blocks.length) return;
    const last = out.at(-1);
    if (last?.role === role) last.content.push(...blocks);
    else out.push({ role, content: [...blocks] });
  };
  for (const m of messages) {
    if (m.role === 'user' || m.role === 'tool') push('user', blocksFor(m));
    else if (m.role === 'assistant') push('assistant', blocksFor(m));
  }
  return out;
}

// Anthropic Messages API: POST {base}/messages with named SSE events.
export const anthropic: Wire = {
  api: 'anthropic',
  path: '/messages',
  headers: (apiKey) => ({ 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION }),
  // `thinking` is not sent: the model default applies, and several current models reject "disabled".
  body: ({ model, max_tokens }, messages, tools) => ({
    model, max_tokens, stream: true,
    system: messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n'),
    messages: toWire(messages),
    tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })),
  }),
  prepareSuffixSizer(messages, envelopeBytes) {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const systemBytes = Buffer.byteLength(JSON.stringify(system)) - 2; // envelope serializes system as an empty string
    const wrappers = {
      user: Buffer.byteLength(JSON.stringify({ role: 'user', content: [] })),
      assistant: Buffer.byteLength(JSON.stringify({ role: 'assistant', content: [] })),
    };
    const suffixSystemBytes = new Array<number>(messages.length + 1);
    suffixSystemBytes[messages.length] = 0;
    const sizes = new Array<number>(messages.length + 1);
    sizes[messages.length] = 0;
    let scannedTo = messages.length;
    let nextRole: 'user' | 'assistant' | undefined;
    let messageBytes = 0;
    let systemBytesInSuffix = 0;
    const systemSeparatorBytes = Buffer.byteLength(JSON.stringify('\n\n')) - 2;
    return (start: number) => {
      while (scannedTo > start) {
        const i = --scannedTo;
        const m = messages[i]!;
        if (m.role === 'system') {
          systemBytesInSuffix += Buffer.byteLength(JSON.stringify(m.content)) - 2 + systemSeparatorBytes;
        }
        suffixSystemBytes[i] = systemBytesInSuffix;
        const role = m.role === 'tool' ? 'user' : m.role;
        if (role !== 'user' && role !== 'assistant') { sizes[i] = messageBytes; continue; }
        const encoded = Array.from(blocksFor(m), (b) => JSON.stringify(b) ?? 'null');
        if (!encoded.length) { sizes[i] = messageBytes; continue; }
        const contentBytes = encoded.reduce((n, s) => n + Buffer.byteLength(s), 0) + encoded.length - 1;
        if (role === nextRole) {
          messageBytes += contentBytes + 1;
        } else {
          messageBytes += wrappers[role] + contentBytes;
          if (nextRole !== undefined) messageBytes += 1;
          nextRole = role;
        }
        sizes[i] = messageBytes;
      }
      return envelopeBytes + systemBytes + suffixSystemBytes[start]! + sizes[start]!;
    };
  },
  async read(events, onText, tick) {
    const blocks: any[] = [];
    const json: string[] = []; // partial tool input per block index
    let usage: Record<string, number | null> = {};
    let stop = '';
    for await (const ev of events) {
      if (ev.type === 'error') throw new ProviderError(RETRYABLE.test(ev.error?.type) ? 529 : 400, `${ev.error?.type}: ${ev.error?.message}`);
      if (ev.type === 'message_start') usage = { ...ev.message?.usage };
      else if (ev.type === 'message_delta') { // its usage is cumulative, so the latest value wins
        usage = { ...usage, ...ev.usage };
        stop = ev.delta?.stop_reason ?? stop;
      } else if (ev.type === 'content_block_start') {
        blocks[ev.index] = { ...ev.content_block };
        json[ev.index] = '';
      } else if (ev.type === 'content_block_delta') {
        const block = blocks[ev.index];
        const d = ev.delta ?? {};
        if (d.type === 'text_delta') {
          block.text = (block.text ?? '') + d.text; // some gateways omit the empty field in content_block_start
          onText(d.text);
        } else {
          tick();
          if (d.type === 'input_json_delta') json[ev.index] += d.partial_json;
          else if (d.type === 'thinking_delta') block.thinking = (block.thinking ?? '') + d.thinking;
          else if (d.type === 'signature_delta') block.signature = (block.signature ?? '') + d.signature;
        }
      } // ping, content_block_stop, message_stop and future event types need no action
    }
    const tool_calls: ToolCall[] = [];
    blocks.forEach((b, i) => {
      if (b?.type !== 'tool_use') return;
      tool_calls.push({ id: b.id, name: b.name, arguments: json[i] || JSON.stringify(b.input ?? {}) });
      if (json[i]) b.input = input(json[i]);
    });
    return {
      content: blocks.filter((b) => b?.type === 'text').map((b) => b.text).join(''),
      tool_calls,
      finish_reason: FINISH[stop] ?? (stop || 'incomplete'),
      usage: 'input_tokens' in usage
        ? { prompt_tokens: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0), completion_tokens: usage.output_tokens ?? 0 }
        : null,
      // Thinking blocks and their signatures must return unmodified with the tool results of the same turn.
      native: blocks.filter((b) => b && (b.type !== 'text' || b.text.trim())),
    };
  },
};
