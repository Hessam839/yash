import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULTS, type Config } from '../src/config.ts';
import { openai } from '../src/openai.ts';
import { HttpProvider, ProviderError } from '../src/provider.ts';

async function withServer(handler: (res: ServerResponse, n: number, body: any) => void, fn: (baseUrl: string, bodies: any[]) => Promise<void>) {
  const bodies: any[] = [];
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d)).on('end', () => { bodies.push(JSON.parse(raw)); handler(res, bodies.length, bodies.at(-1)); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`, bodies);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}
const make = (baseUrl: string, extra: Partial<Config> = {}) => new HttpProvider(openai, { ...DEFAULTS, base_url: baseUrl, model: 'm', ...extra }, 'k', 1);
const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const delta = (d: unknown, finish_reason: string | null = null) => sse({ choices: [{ index: 0, delta: d, finish_reason }] });

test('provider: completion requests disallow redirects', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: unknown, _init?: RequestInit) =>
    new Response(delta({ content: 'ok' }, 'stop'), { headers: { 'content-type': 'text/event-stream' } }));
  const reply = await make('https://example.invalid/v1').complete([], [], () => {});
  assert.equal(reply.content, 'ok');
  assert.equal(fetch.mock.calls[0].arguments[1]?.redirect, 'error');
});

test('provider: SSE stream with a Persian character split across chunks, tool-call fragments and usage', async () => {
  const stream = Buffer.from(
    delta({ content: 'سلام ' }) + delta({ content: 'دنیا' }) +
    delta({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"pa' } }] }) +
    delta({ tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }] }) +
    delta({}, 'tool_calls') + sse({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 5 } }) + 'data: [DONE]\n\n');
  const cut = stream.indexOf(Buffer.from('لام')) + 1; // lands in the middle of a 2-byte UTF-8 sequence
  await withServer(async (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(stream.subarray(0, cut));
    await new Promise((r) => setTimeout(r, 30));
    res.end(stream.subarray(cut));
  }, async (baseUrl, bodies) => {
    const seen: string[] = [];
    const p = make(baseUrl);
    const c = await p.complete([
      { role: 'assistant', content: '', tool_calls: [{ id: 'c0', name: 'list_dir', arguments: '{}' }], native: [{ type: 'thinking' }] },
      { role: 'tool', tool_call_id: 'c0', content: 'a.txt', is_error: false },
    ], [], (t) => seen.push(t));
    assert.equal(c.content, 'سلام دنیا');
    assert.deepEqual(seen, ['سلام ', 'دنیا']);
    assert.deepEqual(c.tool_calls, [{ id: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' }]);
    assert.equal(c.finish_reason, 'tool_calls');
    assert.deepEqual(c.usage, { prompt_tokens: 11, completion_tokens: 5 });
    assert.equal(c.attempts, 1);
    assert.equal(typeof c.ttft_ms, 'number');
    assert.deepEqual([bodies[0].stream, bodies[0].model, 'max_tokens' in bodies[0]], [true, 'm', false]);
    assert.equal(p.api, 'openai');
    // harness-only fields (native, is_error) never reach a Chat Completions server
    assert.deepEqual(bodies[0].messages, [
      { role: 'assistant', content: '', tool_calls: [{ id: 'c0', type: 'function', function: { name: 'list_dir', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c0', content: 'a.txt' },
    ]);
  });
});

test('provider: retries 500, never retries 401, and a cut stream is "incomplete"', async () => {
  await withServer((res, n) => {
    if (n === 1) return void res.writeHead(500).end('boom');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(delta({ content: 'ok' }, 'stop'));
  }, async (baseUrl, bodies) => {
    const c = await make(baseUrl).complete([], [], () => {});
    assert.equal(c.attempts, 2);
    assert.equal(c.usage, null);
    assert.equal(bodies.length, 2);
  });
  await withServer((res) => void res.writeHead(503).end('down'), async (baseUrl, bodies) => {
    await assert.rejects(make(baseUrl, { max_attempts: 2 }).complete([], [], () => {}), /HTTP 503/);
    assert.equal(bodies.length, 2); // max_attempts comes from the config
  });
  await withServer((res) => void res.writeHead(400).end('x'.repeat(5_000_000)), async (baseUrl) => {
    const err = await make(baseUrl, { max_attempts: 1 }).complete([], [], () => {}).catch((e: unknown) => e);
    assert.ok(err instanceof ProviderError && err.message.length < 400, 'error body must be capped');
  });
  await withServer((res) => void res.writeHead(401).end('no'), async (baseUrl, bodies) => {
    const p = make(baseUrl);
    await assert.rejects(p.complete([], [], () => {}), (e: unknown) => e instanceof ProviderError && e.status === 401);
    assert.equal(bodies.length, 1);
  });
  await withServer((res) => void res.writeHead(403).end('bad key sk-secret-123 sent'), async (baseUrl) => {
    const p = new HttpProvider(openai, { ...DEFAULTS, base_url: baseUrl, model: 'm' }, 'sk-secret-123', 1);
    await assert.rejects(p.complete([], [], () => {}), (e: unknown) => e instanceof ProviderError && !e.message.includes('sk-secret-123') && e.message.includes('[REDACTED]'));
  });
  await withServer((res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(delta({ content: 'نیمه' }));
  }, async (baseUrl) => {
    const c = await make(baseUrl).complete([], [], () => {});
    assert.equal(c.finish_reason, 'incomplete');
  });
});

// One raw body per request; returns the completion.
async function reply(body: string | Buffer, wire = openai) {
  let out: Awaited<ReturnType<HttpProvider['complete']>> | undefined;
  await withServer((res) => void res.writeHead(200, { 'content-type': 'text/event-stream' }).end(body), async (baseUrl) => {
    out = await new HttpProvider(wire, { ...DEFAULTS, base_url: baseUrl, model: 'm' }, 'k', 1).complete([], [], () => {});
  });
  return out!;
}
const DONE = 'data: [DONE]\n\n';
const call = (id: string, name: string, args: string) => delta({ tool_calls: [{ index: 0, id, function: { name, arguments: args } }] });

test('provider: stream end — a last line without newline, [DONE] without finish_reason, EOF, and CRLF framing', async () => {
  // The final finish_reason chunk has no trailing newline.
  const last = await reply(delta({ content: 'hi' }) + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}`);
  assert.deepEqual([last.content, last.finish_reason, last.stream_end], ['hi', 'stop', 'eof']);

  const text = await reply(delta({ content: 'done' }) + DONE);
  assert.deepEqual([text.finish_reason, text.stream_end], ['stop', 'done']);

  const tool = await reply(call('c1', 'read_file', '{"path":"a"}') + DONE);
  assert.deepEqual([tool.finish_reason, tool.tool_calls], ['tool_calls', [{ id: 'c1', name: 'read_file', arguments: '{"path":"a"}' }]]);
  for (const bad of [call('c1', 'read_file', '{"path":'), call('c1', 'read_file', '[1]'), call('', 'read_file', '{}'), call('c1', '', '{}')])
    assert.equal((await reply(delta({ content: 'x' }) + bad + DONE)).finish_reason, 'incomplete', bad);
  assert.equal((await reply(DONE)).finish_reason, 'incomplete', 'nothing at all');

  const cut = await reply(delta({ content: 'half' }));
  assert.deepEqual([cut.finish_reason, cut.stream_end], ['incomplete', 'eof']);

  const crlf = (delta({ content: 'a' }) + delta({ content: 'b' }, 'stop') + DONE).replaceAll('\n', '\r\n');
  const r = await reply(crlf);
  assert.deepEqual([r.content, r.finish_reason, r.stream_end], ['ab', 'stop', 'done']);
  const cr = await reply((delta({ content: 'c' }) + DONE).replaceAll('\n', '\r'));
  assert.deepEqual([cr.content, cr.finish_reason], ['c', 'stop']);

  // \r\n split across chunks: the \r is held until the next chunk.
  await withServer(async (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'z' }, finish_reason: 'stop' }] })}\r`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    res.end('\n\r\n' + DONE);
  }, async (baseUrl) => {
    const c = await make(baseUrl).complete([], [], () => {});
    assert.deepEqual([c.content, c.finish_reason, c.stream_end], ['z', 'stop', 'done']);
  });

  await withServer((res) => void res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: {not json\n\n'), async (baseUrl) => {
    await assert.rejects(make(baseUrl, { max_attempts: 1 }).complete([], [], () => {}), (e: unknown) => e instanceof ProviderError && /^stream:/.test(e.message));
  });
});

test('provider: an Anthropic stream with message_stop but no stop_reason is complete', async () => {
  const { anthropic } = await import('../src/anthropic.ts');
  const ev = (o: { type: string } & Record<string, unknown>) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
  const text = ev({ type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 1 } } }) +
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) +
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } }) + ev({ type: 'content_block_stop', index: 0 });
  const stopped = await reply(text + ev({ type: 'message_stop' }), anthropic);
  assert.deepEqual([stopped.content, stopped.finish_reason, stopped.stream_end], ['hi', 'stop', 'done']);
  const tool = ev({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'file_system', input: {} } }) +
    ev({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"operation":"list_dir","path":"."}' } }) + ev({ type: 'content_block_stop', index: 1 });
  assert.equal((await reply(text + tool + ev({ type: 'message_stop' }), anthropic)).finish_reason, 'tool_calls');
  const cut = await reply(text, anthropic);
  assert.deepEqual([cut.finish_reason, cut.stream_end], ['incomplete', 'eof']);
});
