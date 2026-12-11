import type { Wire } from './provider.ts';
import type { Message, ToolCall, Usage } from './types.ts';

// Only the fields Chat Completions defines are sent: strict servers reject unknown ones (native, is_error).
const toWire = (m: Message) =>
  m.role === 'assistant'
    ? { role: m.role, content: m.content,
        ...(m.tool_calls ? { tool_calls: m.tool_calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } })) } : {}) }
    : m.role === 'tool'
      ? { role: m.role, tool_call_id: m.tool_call_id, content: m.content }
      : { role: m.role, content: m.content };

// OpenAI Chat Completions: POST {base}/chat/completions. finish_reason already uses the harness vocabulary.
export const openai: Wire = {
  api: 'openai',
  path: '/chat/completions',
  headers: (apiKey) => ({ authorization: `Bearer ${apiKey}` }),
  // max_tokens is not sent: it is optional here and its name differs between servers (max_tokens / max_completion_tokens).
  body: ({ model }, messages, tools) => ({
    model, messages: messages.map(toWire), stream: true, stream_options: { include_usage: true },
    tools: tools.map((t) => ({ type: 'function', function: t })),
  }),
  prepareSuffixSizer(messages, envelopeBytes) {
    // System messages are always retained, so serialize those up front. Other wire
    // messages are visited only as far back as callers request candidate starts.
    const wireBytes = new Map<number, number>();
    const system = messages.flatMap((message, i) => {
      if (message.role !== 'system') return [];
      const bytes = Buffer.byteLength(JSON.stringify(toWire(message)));
      wireBytes.set(i, bytes);
      return [i];
    });
    const systemBytes = system.reduce((total, i) => total + wireBytes.get(i)!, 0);
    const suffixBytes = new Array<number>(messages.length + 1);
    suffixBytes[messages.length] = 0;
    let scannedTo = messages.length;
    return (start) => {
      // Build suffix sums backwards, preserving results for later probes closer to
      // the beginning without touching any earlier messages yet.
      for (let i = scannedTo - 1; i >= start; i--) {
        let bytes = wireBytes.get(i);
        if (bytes === undefined) {
          bytes = Buffer.byteLength(JSON.stringify(toWire(messages[i]!)));
          wireBytes.set(i, bytes);
        }
        suffixBytes[i] = suffixBytes[i + 1]! + bytes;
      }
      scannedTo = Math.min(scannedTo, start);
      const suffixCount = messages.length - start;
      const itemCount = system.length + suffixCount;
      const itemBytes = systemBytes + suffixBytes[start]!;
      // JSON.stringify's empty messages array is already in envelopeBytes; replace its []
      // with the concatenated system prefix and original suffix, including only needed commas.
      return envelopeBytes + itemBytes + Math.max(0, itemCount - 1);
    };
  },
  async read(events, onText, tick) {
    let content = '';
    let finish = 'incomplete'; // stays 'incomplete' if the stream ends without a finish_reason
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
    return { content, tool_calls: calls.filter(Boolean), finish_reason: finish, usage };
  },
};
