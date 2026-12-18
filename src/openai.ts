import { attachmentText } from './attachments.ts';
import { inferFinish, type Wire } from './provider.ts';
import type { Message, ToolCall, Usage } from './types.ts';

// Only the fields Chat Completions defines are sent: strict servers reject unknown ones (native, is_error).
const toWire = (m: Message) =>
  m.role === 'assistant'
    ? { role: m.role, content: m.content,
        ...(m.tool_calls ? { tool_calls: m.tool_calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } })) } : {}) }
    : m.role === 'tool'
      ? { role: m.role, tool_call_id: m.tool_call_id, content: m.content }
      : m.role === 'user' && m.attachment
        ? { role: m.role, content: [{ type: 'text', text: m.content }, { type: 'text', text: attachmentText(m.attachment) },
            ...(m.attachment.kind === 'image' ? [{ type: 'image_url', image_url: { url: `data:${m.attachment.mime};base64,${Buffer.from(m.attachment.data, 'hex').toString('base64')}` } }] : [])] }
        : { role: m.role, content: m.content };

// OpenAI Chat Completions: POST {base}/chat/completions. finish_reason already uses the harness vocabulary.
export const openai: Wire = {
  api: 'openai',
  path: '/chat/completions',
  headers: (apiKey) => ({ authorization: `Bearer ${apiKey}` }),
  // max_tokens is not sent: it is optional here and its name differs between servers (max_tokens / max_completion_tokens).
  body: ({ model, reasoning_effort }, messages, tools) => ({
    model, messages: messages.map(toWire), stream: true, stream_options: { include_usage: true },
    ...(reasoning_effort ? { reasoning_effort } : {}),
    ...(tools.length ? { tools: tools.map((t) => ({ type: 'function', function: t })) } : {}),
  }),
  async read(events, onText, tick, ended) {
    let content = '';
    let finish = ''; // none yet: inferred after [DONE], otherwise 'incomplete'
    let usage: Usage | null = null;
    const calls: ToolCall[] = [];
    for await (const ev of events) {
      if (ev.usage) usage = { prompt_tokens: ev.usage.prompt_tokens ?? 0, completion_tokens: ev.usage.completion_tokens ?? 0 };
      const choice = ev.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finish = choice.finish_reason;
      const delta = choice.delta ?? {};
      if (delta.content) {
        content += delta.content;
        onText(delta.content);
      }
      for (const tc of delta.tool_calls ?? []) {
        tick();
        const call = (calls[tc.index ?? 0] ??= { id: '', name: '', arguments: '' });
        if (tc.id) call.id = tc.id;
        if (tc.function?.name) call.name += tc.function.name;
        if (tc.function?.arguments) call.arguments += tc.function.arguments;
      }
    }
    const tool_calls = calls.filter(Boolean);
    // A gateway may end with [DONE] and never send finish_reason. Without [DONE] the stream was cut.
    if (!finish) finish = ended() === 'done' ? inferFinish(content, tool_calls) : 'incomplete';
    return { content, tool_calls, finish_reason: finish, usage };
  },
};
