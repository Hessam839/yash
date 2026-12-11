import { CONTEXT_FRAME_BYTES } from './config.ts';
import type { Config } from './config.ts';
import type { Completion, ContextUsage, Message, ModelInfo, Provider, ToolSchema, Usage } from './types.ts';

export class ProviderError extends Error {
  status: number; // 0 = network failure or timeout
  retry: boolean;
  retryAfterMs = 0;

  constructor(status: number, message: string, headers?: Headers) {
    super(message);
    this.status = status;
    const hint = headers?.get('x-should-retry'); // Anthropic sends it; when present it wins
    this.retry = hint ? hint === 'true' : status === 0 || status === 408 || status === 409 || status === 429 || status >= 500;
    const after = Number(headers?.get('retry-after')); // seconds only; an HTTP-date becomes NaN and is ignored
    if (after > 0) this.retryAfterMs = after * 1000;
  }
}

export type Reply = Pick<Completion, 'content' | 'tool_calls' | 'finish_reason' | 'usage' | 'native'>;

// One wire protocol = how to build the request and how to fold the SSE stream into one reply.
export type Wire = {
  api: string;
  path: string; // appended to the base URL
  headers(apiKey: string): Record<string, string>;
  body(config: Config, messages: Message[], tools: ToolSchema[]): unknown;
  prepareSuffixSizer?(messages: Message[], envelopeBytes: number): (start: number) => number;
  // onText: every visible text piece. tick: first output of any other kind (tool arguments, thinking).
  read(events: AsyncIterable<any>, onText: (text: string) => void, tick: () => void): Promise<Reply>;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Yields the JSON of every `data:` line. {stream:true} keeps a multi-byte Persian character split across chunks intact.
async function* sse(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop()!;
    for (const line of lines) {
      const data = line.startsWith('data:') ? line.slice(5).trim() : '';
      if (data && data !== '[DONE]') yield JSON.parse(data);
    }
  }
}

// Streaming HTTP provider. Retry, timeout and SSE framing are shared; the wire decides the protocol.
export class HttpProvider implements Provider {
  get model() { return this.config.model; }
  api: string;
  private inputBudget: number | undefined;
  private readonly outputCap: number;
  private wire: Wire;
  private config: Config;
  private apiKey: string;
  private retryBaseMs: number;

  constructor(wire: Wire, config: Config, apiKey: string, retryBaseMs = 1000) {
    this.wire = wire;
    this.config = config;
    this.outputCap = config.max_tokens;
    this.apiKey = apiKey;
    this.retryBaseMs = retryBaseMs;
    this.api = wire.api;
    const context = this.configuredContext(config.model);
    if (context) this.selectModel({ id: config.model, context });
  }

  private configuredContext(id: string): number | undefined {
    const windows = this.config.model_context_windows;
    return Object.hasOwn(windows, id) ? windows[id] : undefined;
  }

  async listModels(signal: AbortSignal): Promise<ModelInfo[]> {
    const url = new URL(this.config.base_url.replace(/\/+$/, '') + '/models');
    const models = new Map<string, ModelInfo>();
    const cursors = new Set<string>();
    const limit = (n: unknown): number | undefined => typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : undefined;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.config.request_timeout_ms)]);
    for (;;) {
      const res = await fetch(url, { headers: this.wire.headers(this.apiKey), signal: deadline, redirect: 'error' });
      if (!res.ok) throw new ProviderError(res.status, `Model list: HTTP ${res.status}`);
      const page = await res.json() as { data?: unknown; has_more?: unknown; last_id?: unknown } | null;
      if (!Array.isArray(page?.data)) throw new Error('Invalid model list');
      for (const m of page.data) {
        if (typeof m?.id !== 'string' || !m.id.trim() || /[\s\p{Cc}]/u.test(m.id)) continue;
        const input = limit(m.max_input_tokens);
        const context = this.configuredContext(m.id) ?? limit(m.context_window) ?? limit(m.context_length) ?? limit(m.max_model_len);
        const output = limit(m.max_output_tokens) ?? limit(m.max_completion_tokens) ?? limit(m.top_provider?.max_completion_tokens);
        models.set(m.id, { id: m.id, context, input, output });
      }
      if (page.has_more !== true) break;
      const cursor = page.last_id ?? page.data.at(-1)?.id;
      if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) throw new Error('Invalid model list pagination');
      cursors.add(cursor);
      url.searchParams.set(this.api === 'anthropic' ? 'after_id' : 'after', cursor);
    }
    return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  selectModel({ id, context, input, output }: ModelInfo): void {
    if ((!context && !input) || context === 1) throw new Error('Context limit unavailable for this model');
    const max_tokens = Math.min(this.outputCap, output ?? Infinity, context ? Math.floor(context / 2) : Infinity);
    this.inputBudget = Math.min(input ?? Infinity, context ? context - max_tokens : Infinity);
    this.config = { ...this.config, model: id, max_tokens };
  }

  private body(messages: Message[], tools: ToolSchema[]): unknown {
    const body = this.wire.body(this.config, messages, tools);
    return this.inputBudget !== undefined && this.api === 'openai'
      ? { ...(body as object), max_completion_tokens: this.config.max_tokens } : body;
  }

  fitContext(messages: Message[], tools: ToolSchema[], currentTurnStart: number, onUsage?: (usage: ContextUsage) => void): Message[] {
    const budget = this.inputBudget;
    // ponytail: budget by wire UTF-8 bytes plus framing allowance; conservative estimate, not a tokenizer.
    // Upgrade to provider token counting when available for the selected model.
    if (budget === undefined) return messages;
    const estimate = (candidate: Message[]) => Buffer.byteLength(JSON.stringify(this.body(candidate, tools))) + 16 * (candidate.length + tools.length + 1);
    const full = estimate(messages);
    if (full <= budget) {
      onUsage?.({ estimated: full, budget });
      return messages;
    }
    const system = messages.filter((m) => m.role === 'system');
    const starts = messages.flatMap((m, i) => m.role === 'user' && i <= currentTurnStart ? [i] : []);
    const suffix = (i: number) => [...system, ...messages.slice(starts[i])];
    // Adapter sizing is intentionally lazy: retain the common full-fit path and only
    // prepare provider-specific candidate sizing after that request has failed.
    const suffixSize = starts.length ? this.wire.prepareSuffixSizer?.(
      messages,
      Buffer.byteLength(JSON.stringify(this.body([], tools))),
    ) : undefined;
    const candidateSize = (i: number) => {
      if (!suffixSize) return estimate(suffix(i));
      const start = starts[i]!;
      return suffixSize(start) + CONTEXT_FRAME_BYTES * (system.length + messages.length - start + tools.length + 1);
    };
    let lo = 0, hi = starts.length - 1;
    let size = candidateSize(hi);
    if (size > budget) {
      onUsage?.({ estimated: size, budget });
      throw new Error('Current turn and tool schemas exceed model context budget');
    }
    // Probe outward from the known fitting newest turn before binary search. A lazy
    // sizer need not visit unrelated old messages when very little history fits.
    if (suffixSize) {
      for (let distance = 1; hi > 0; distance *= 2) {
        const probe = Math.max(0, starts.length - 1 - distance);
        const estimated = candidateSize(probe);
        if (estimated > budget) { lo = probe + 1; break; }
        hi = probe;
        size = estimated;
      }
    }
    // Keep the largest recent suffix that fits, starting at a user message.
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const estimated = candidateSize(mid);
      if (estimated <= budget) { hi = mid; size = estimated; }
      else lo = mid + 1;
    }
    onUsage?.({ estimated: size, budget });
    return suffix(hi);
  }

  async complete(messages: Message[], tools: ToolSchema[], onDelta: (t: string) => void, signal?: AbortSignal): Promise<Completion> {
    for (let attempt = 1; ; attempt++) {
      let streamed = false;
      try {
        const c = await this.once(messages, tools, (t) => { streamed = true; onDelta(t); }, signal);
        return { ...c, attempts: attempt };
      } catch (e) {
        // Never retry after text reached the user (it would print twice) or after the user cancelled.
        if (signal?.aborted || streamed || attempt >= this.config.max_attempts || !(e instanceof ProviderError) || !e.retry) throw e;
        const base = this.retryBaseMs * 2 ** (attempt - 1);
        await sleep(Math.min(60_000, Math.max(base * (0.5 + Math.random() / 2), e.retryAfterMs))); // server Retry-After is a floor
      }
    }
  }

  private async once(messages: Message[], tools: ToolSchema[], onDelta: (t: string) => void, signal?: AbortSignal): Promise<Omit<Completion, 'attempts'>> {
    const started = Date.now();
    const timeout = AbortSignal.timeout(this.config.request_timeout_ms);
    let res: Response;
    try {
      res = await fetch(this.config.base_url.replace(/\/+$/, '') + this.wire.path, {
        method: 'POST',
        redirect: 'error', // Do not forward provider credentials to a redirect target.
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { 'content-type': 'application/json', ...this.wire.headers(this.apiKey) },
        body: JSON.stringify(this.body(messages, tools)),
      });
    } catch (e) {
      throw new ProviderError(0, `network: ${message(e)}`);
    }
    if (!res.ok || !res.body) {
      const body = await res.text(); // a proxy may echo the request: the key must not reach the log through an error
      throw new ProviderError(res.status, `HTTP ${res.status}: ${(this.apiKey ? body.replaceAll(this.apiKey, '[REDACTED]') : body).slice(0, 300)}`, res.headers);
    }

    let ttft: number | null = null;
    const tick = () => { ttft ??= Date.now() - started; };
    try {
      const reply = await this.wire.read(sse(res.body), (t) => { tick(); onDelta(t); }, tick);
      return { ...reply, ttft_ms: ttft };
    } catch (e) {
      throw e instanceof ProviderError ? e : new ProviderError(0, `stream: ${message(e)}`);
    }
  }
}

export type ScriptStep = {
  content?: string;
  tool_calls?: { name: string; arguments: unknown }[]; // a string is sent as-is, so a script can send malformed JSON
  finish_reason?: string;
  usage?: Usage;
  error?: string;
};

// Offline provider: replays a fixed list of replies so the REAL loop, tools and store run without a model.
export class ScriptedProvider implements Provider {
  model = 'scripted';
  api = 'scripted';
  requests: Message[][] = []; // what the loop sent, for assertions
  private steps: ScriptStep[];
  private i = 0;

  constructor(steps: ScriptStep[]) {
    this.steps = steps;
  }

  async complete(messages: Message[], _tools: ToolSchema[], onDelta: (t: string) => void): Promise<Completion> {
    this.requests.push(structuredClone(messages));
    const n = this.i++;
    const step = this.steps[n];
    if (!step) throw new Error(`script exhausted after ${this.steps.length} steps`);
    if (step.error) throw new Error(step.error);
    const content = step.content ?? '';
    for (const part of content.match(/.{1,8}/gsu) ?? []) onDelta(part);
    const tool_calls = (step.tool_calls ?? []).map((c, k) => ({
      id: `call_${n}_${k}`, name: c.name, arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments),
    }));
    return { content, tool_calls, finish_reason: step.finish_reason ?? (tool_calls.length ? 'tool_calls' : 'stop'), usage: step.usage ?? null, attempts: 1, ttft_ms: 0 };
  }
}
