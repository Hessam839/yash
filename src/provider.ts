import type { Config } from './config.ts';
import type { Completion, Message, Provider, ToolSchema, Usage } from './types.ts';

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
  model: string;
  api: string;
  private wire: Wire;
  private config: Config;
  private apiKey: string;
  private retryBaseMs: number;

  constructor(wire: Wire, config: Config, apiKey: string, retryBaseMs = 1000) {
    this.wire = wire;
    this.config = config;
    this.apiKey = apiKey;
    this.retryBaseMs = retryBaseMs;
    this.model = config.model;
    this.api = wire.api;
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
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { 'content-type': 'application/json', ...this.wire.headers(this.apiKey) },
        body: JSON.stringify(this.wire.body(this.config, messages, tools)),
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
