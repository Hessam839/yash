import { attachmentText } from './attachments.ts';
import { ProviderError, inferFinish, type Wire } from './provider.ts';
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
  if (m.role === 'user') return [{ type: 'text', text: m.content },
    ...(m.attachment ? [{ type: 'text', text: attachmentText(m.attachment) }] : []),
    ...(m.attachment?.kind === 'image' ? [{ type: 'image', source: { type: 'base64', media_type: m.attachment.mime,
      data: Buffer.from(m.attachment.data, 'hex').toString('base64') } }] : [])];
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

// Prompt caching: one ephemeral breakpoint each on the last system block, the last tool, and the last block of the last
// user-role message (its tool results included). At most 3 of Anthropic's 4. Assistant blocks (Message.native) are never touched.
// ponytail: always on, no config toggle; add one if a gateway rejects cache_control.
const CACHE = { type: 'ephemeral' } as const;
function cachedMessages(messages: Message[]) {
  const out = toWire(messages);
  const last = out.findLast((m) => m.role === 'user');
  if (last?.content.length) last.content[last.content.length - 1] = { ...last.content.at(-1), cache_control: CACHE }; // a copy: history stays as is
  return out;
}

// Anthropic Messages API: POST {base}/messages with named SSE events.
export const anthropic: Wire = {
  api: 'anthropic',
  path: '/messages',
  headers: (apiKey) => ({ 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION }),
  body: ({ model, max_tokens, reasoning_effort }, messages, tools) => {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    return {
      model, max_tokens, stream: true,
      ...(reasoning_effort ? { thinking: { type: 'adaptive' }, output_config: { effort: reasoning_effort } } : {}),
      ...(system ? { system: [{ type: 'text', text: system, cache_control: CACHE }] } : {}),
      messages: cachedMessages(messages),
      ...(tools.length ? { tools: tools.map((t, i) => ({ name: t.name, description: t.description, input_schema: t.parameters,
        ...(i === tools.length - 1 ? { cache_control: CACHE } : {}) })) } : {}),
    };
  },
  async read(events, onText, tick) {
    const blocks: any[] = [];
    const json: string[] = []; // partial tool input per block index
    let usage: Record<string, number | null> = {};
    let stop = '';
    let stopped = false; // message_stop arrived: the stream ended cleanly
    for await (const ev of events) {
      if (ev.type === 'error') throw new ProviderError(RETRYABLE.test(ev.error?.type) ? 529 : 400, `${ev.error?.type}: ${ev.error?.message}`);
      if (ev.type === 'message_stop') stopped = true;
      else if (ev.type === 'message_start') usage = { ...ev.message?.usage };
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
    const content = blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('');
    return {
      content,
      tool_calls,
      // A gateway may send message_stop without any stop_reason; without message_stop the stream was cut.
      finish_reason: FINISH[stop] ?? (stop || (stopped ? inferFinish(content, tool_calls) : 'incomplete')),
      stream_end: stopped ? 'done' : 'eof',
      usage: 'input_tokens' in usage
        ? { prompt_tokens: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0), completion_tokens: usage.output_tokens ?? 0,
          ...(typeof usage.cache_read_input_tokens === 'number' ? { cache_read_tokens: usage.cache_read_input_tokens } : {}),
          ...(typeof usage.cache_creation_input_tokens === 'number' ? { cache_write_tokens: usage.cache_creation_input_tokens } : {}) }
        : null,
      // Thinking blocks and their signatures must return unmodified with the tool results of the same turn.
      native: blocks.filter((b) => b && (b.type !== 'text' || b.text.trim())),
    };
  },
};
