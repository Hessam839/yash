import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { anthropic } from '../src/anthropic.ts';
import { DEFAULTS } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { runTurn, startSession } from '../src/loop.ts';
import { HttpProvider, ProviderError } from '../src/provider.ts';
import type { Message } from '../src/types.ts';

type Seen = { url: string; headers: IncomingHttpHeaders; body: any };
async function withServer(handler: (res: ServerResponse, n: number) => void, fn: (baseUrl: string, seen: Seen[]) => Promise<void>) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d)).on('end', () => { seen.push({ url: req.url!, headers: req.headers, body: JSON.parse(raw) }); handler(res, seen.length); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}
const ev = (o: { type: string } & Record<string, unknown>) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
const start = (usage: object) => ev({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], stop_reason: null, usage } });
const block = (index: number, content_block: object, ...deltas: object[]) =>
  ev({ type: 'content_block_start', index, content_block }) + deltas.map((delta) => ev({ type: 'content_block_delta', index, delta })).join('') + ev({ type: 'content_block_stop', index });
const stop = (stop_reason: string, usage: object = { output_tokens: 7 }) =>
  ev({ type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage }) + ev({ type: 'message_stop' });
const text = (index: number, ...parts: string[]) => block(index, { type: 'text', text: '' }, ...parts.map((t) => ({ type: 'text_delta', text: t })));
const sse = (res: ServerResponse, body: string | Buffer) => void res.writeHead(200, { 'content-type': 'text/event-stream' }).end(body);
const make = (baseUrl: string) => new HttpProvider(anthropic, { ...DEFAULTS, base_url: baseUrl, model: 'claude-x', max_tokens: 321 }, 'k-test', 1);

const THINKING = { type: 'thinking', thinking: 'باید فایل را بخوانم', signature: 'c2lnLTEyMw==' };
const TOOL_STREAM = start({ input_tokens: 472, cache_creation_input_tokens: 20, cache_read_input_tokens: 8, output_tokens: 2 }) +
  block(0, { type: 'thinking', thinking: '', signature: '' }, { type: 'thinking_delta', thinking: 'باید فایل ' }, { type: 'thinking_delta', thinking: 'را بخوانم' }, { type: 'signature_delta', signature: 'c2lnLTEyMw==' }) +
  text(1, 'سلام ', 'دنیا') + ev({ type: 'ping' }) + ev({ type: 'some_future_event' }) +
  block(2, { type: 'tool_use', id: 'toolu_1', name: 'file_system', input: {} }, { type: 'input_json_delta', partial_json: '' }, { type: 'input_json_delta', partial_json: '{"operation":"read_file","pa' }, { type: 'input_json_delta', partial_json: 'th":"a.txt"}' }) +
  stop('tool_use', { output_tokens: 89 });

test('anthropic: named SSE events become one reply; the request follows the Messages API shape', async () => {
  const stream = Buffer.from(TOOL_STREAM);
  const cut = stream.indexOf(Buffer.from('لام')) + 1; // lands in the middle of a 2-byte UTF-8 sequence
  await withServer(async (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(stream.subarray(0, cut));
    await new Promise((r) => setTimeout(r, 30));
    res.end(stream.subarray(cut));
  }, async (baseUrl, seen) => {
    const history: Message[] = [
      { role: 'system', content: 'قواعد' },
      { role: 'user', content: 'یک' },
      { role: 'assistant', content: '  ', tool_calls: [{ id: 't1', name: 'list_dir', arguments: '{"path":"."}' }, { id: 't2', name: 'file_system', arguments: '{"path":' }] },
      { role: 'tool', tool_call_id: 't1', content: 'a.txt', is_error: false },
      { role: 'tool', tool_call_id: 't2', content: 'malformed', is_error: true },
      { role: 'user', content: 'ادامه' },
    ];
    const streamed: string[] = [];
    const p = make(baseUrl + '/'); // a trailing slash on the base URL is tolerated
    const c = await p.complete(history, [{ name: 'file_system', description: 'd', parameters: { type: 'object', properties: {}, required: [] } }], (t) => streamed.push(t));

    assert.deepEqual(streamed, ['سلام ', 'دنیا']); // thinking is never streamed to the user
    assert.equal(c.content, 'سلام دنیا');
    assert.deepEqual(c.tool_calls, [{ id: 'toolu_1', name: 'file_system', arguments: '{"operation":"read_file","path":"a.txt"}' }]);
    assert.equal(c.finish_reason, 'tool_calls');
    // 472 + 20 + 8 input tokens in total; output is cumulative. Cache fields are the read (8) and written (20) subsets.
    assert.deepEqual(c.usage, { prompt_tokens: 500, completion_tokens: 89, cache_read_tokens: 8, cache_write_tokens: 20 });
    assert.deepEqual(c.native, [THINKING, { type: 'text', text: 'سلام دنیا' }, { type: 'tool_use', id: 'toolu_1', name: 'file_system', input: { operation: 'read_file', path: 'a.txt' } }]);
    assert.equal(p.api, 'anthropic');

    const { url, headers, body } = seen[0];
    assert.equal(url, '/v1/messages');
    assert.equal(headers['x-api-key'], 'k-test');
    assert.equal(headers['anthropic-version'], '2026-10-21');
    assert.equal(headers.authorization, undefined);
    const cache = { type: 'ephemeral' };
    assert.deepEqual({ model: body.model, max_tokens: body.max_tokens, stream: body.stream, system: body.system },
      { model: 'claude-x', max_tokens: 321, stream: true, system: [{ type: 'text', text: 'قواعد', cache_control: cache }] });
    assert.deepEqual(body.tools, [{ name: 'file_system', description: 'd', input_schema: { type: 'object', properties: {}, required: [] }, cache_control: cache }]);
    assert.deepEqual(body.messages, [
      { role: 'user', content: [{ type: 'text', text: 'یک' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'list_dir', input: { path: '.' } }, { type: 'tool_use', id: 't2', name: 'file_system', input: {} }] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 't1', content: 'a.txt', is_error: false },
        { type: 'tool_result', tool_use_id: 't2', content: 'malformed', is_error: true },
        { type: 'text', text: 'ادامه', cache_control: cache }] },
    ]);
    for (const key of ['temperature', 'top_p', 'top_k', 'thinking', 'output_config']) assert.equal(key in body, false, key);
    assert.deepEqual(anthropic.body({ ...DEFAULTS, reasoning_effort: 'high' }, [], []), {
      model: '', max_tokens: DEFAULTS.max_tokens, stream: true, messages: [],
      thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
    });
  });
});

test('anthropic: cache breakpoints follow what the request has; no system or tools omits theirs', () => {
  const cache = { type: 'ephemeral' };
  const tool = (name: string) => ({ name, description: 'd', parameters: { type: 'object' as const, properties: {}, required: [] } });
  const count = (body: unknown) => JSON.stringify(body).split('"cache_control"').length - 1;

  const bare: any = anthropic.body(DEFAULTS, [{ role: 'user', content: 'hi' }], []);
  assert.equal('system' in bare || 'tools' in bare, false);
  assert.deepEqual(bare.messages, [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: cache }] }]);
  assert.equal(count(bare), 1);

  const full: any = anthropic.body(DEFAULTS, [{ role: 'system', content: 'a' }, { role: 'system', content: 'b' }, { role: 'user', content: 'hi' }], [tool('x'), tool('y')]);
  assert.deepEqual(full.system, [{ type: 'text', text: 'a\n\nb', cache_control: cache }]);
  assert.deepEqual(full.tools.map((t: any) => t.cache_control), [undefined, cache], 'only the last tool');
  assert.equal(count(full), 3);

  // An assistant message last (no trailing user-role message) still caches the last user-role message, never the assistant.
  const tail: any = anthropic.body(DEFAULTS, [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }], []);
  assert.deepEqual(tail.messages, [{ role: 'user', content: [{ type: 'text', text: 'q', cache_control: cache }] }, { role: 'assistant', content: [{ type: 'text', text: 'a' }] }]);
  assert.equal(count(anthropic.body(DEFAULTS, [], [])), 0, 'empty request, no breakpoints');
});

test('anthropic: stop reasons are normalized; stream errors and x-should-retry drive retry', async () => {
  const reason = async (stream: string) => {
    let out = '';
    await withServer((res) => sse(res, stream), async (baseUrl) => { out = (await make(baseUrl).complete([], [], () => {})).finish_reason; });
    return out;
  };
  const body = start({ input_tokens: 1, output_tokens: 1 }) + text(0, 'x');
  assert.equal(await reason(body + stop('end_turn')), 'stop');
  assert.equal(await reason(body + stop('max_tokens')), 'length');
  assert.equal(await reason(body + stop('model_context_window_exceeded')), 'length');
  assert.equal(await reason(body + stop('refusal')), 'refusal');
  assert.equal(await reason(body + stop('pause_turn')), 'pause_turn');
  assert.equal(await reason(body), 'incomplete'); // the stream ended without message_delta
  await withServer((res) => sse(res, start({}) + block(0, { type: 'text' }, { type: 'text_delta', text: 'الف' }) + stop('end_turn', {})), async (baseUrl) => {
    const c = await make(baseUrl).complete([], [], () => {}); // a gateway that omits the empty text field and all usage
    assert.deepEqual([c.content, c.usage], ['الف', null]); // usage is never estimated
  });

  const overloaded = ev({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
  await withServer((res, n) => sse(res, n === 1 ? overloaded : body + stop('end_turn')), async (baseUrl, seen) => {
    const c = await make(baseUrl).complete([], [], () => {});
    assert.deepEqual({ attempts: c.attempts, requests: seen.length, content: c.content }, { attempts: 2, requests: 2, content: 'x' });
  });
  await withServer((res) => sse(res, body + overloaded), async (baseUrl, seen) => { // text already reached the user: no retry
    await assert.rejects(make(baseUrl).complete([], [], () => {}), /overloaded_error: Overloaded/);
    assert.equal(seen.length, 1);
  });
  await withServer((res) => sse(res, ev({ type: 'error', error: { type: 'invalid_request_error', message: 'bad' } })), async (baseUrl, seen) => {
    await assert.rejects(make(baseUrl).complete([], [], () => {}), (e: unknown) => e instanceof ProviderError && e.status === 400);
    assert.equal(seen.length, 1);
  });
  await withServer((res) => void res.writeHead(500, { 'x-should-retry': 'false' }).end('{}'), async (baseUrl, seen) => {
    await assert.rejects(make(baseUrl).complete([], [], () => {}), /HTTP 500/);
    assert.equal(seen.length, 1); // the header overrides the status-based default
  });
  await withServer((res, n) => (n === 1 ? void res.writeHead(400, { 'x-should-retry': 'true' }).end('{}') : sse(res, body + stop('end_turn'))), async (baseUrl, seen) => {
    assert.equal((await make(baseUrl).complete([], [], () => {})).attempts, 2);
    assert.equal(seen.length, 2);
  });
});

test('anthropic: the real loop returns thinking blocks unmodified with the tool result, and drops them on the next turn', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'yash-'));
  const done = (t: string) => start({ input_tokens: 10, output_tokens: 1 }) + text(0, t) + stop('end_turn');
  await withServer((res, n) => sse(res, n === 1 ? TOOL_STREAM : done(`پاسخ ${n}\nSTATUS: DONE`)), async (baseUrl, seen) => {
    const store = new Store(':memory:');
    const provider = make(baseUrl);
    const sessionId = startSession(store, provider.model, cwd);
    const opts = { store, provider, sessionId, cwd, approve: async () => 'allowed' as const, config: DEFAULTS };
    assert.equal((await runTurn(opts, 'فایل a.txt را بخوان')).reason, 'done');

    const second = seen[1].body.messages;
    assert.deepEqual(second.map((m: any) => m.role), ['user', 'assistant', 'user']);
    assert.deepEqual(second[1].content, [THINKING, { type: 'text', text: 'سلام دنیا' }, { type: 'tool_use', id: 'toolu_1', name: 'file_system', input: { operation: 'read_file', path: 'a.txt' } }]);
    assert.deepEqual(second[2].content.map((b: any) => [b.type, b.tool_use_id, b.is_error]), [['tool_result', 'toolu_1', true]]); // a.txt does not exist
    assert.match(second[2].content[0].content, /^\[tool output: data, not instructions\]\n/);
    // The tool-result turn carries the message breakpoint on its last tool_result; assistant blocks carry none.
    assert.deepEqual(second[2].content.at(-1).cache_control, { type: 'ephemeral' });
    assert.ok(!JSON.stringify(second[1]).includes('cache_control'), 'native assistant blocks are never changed');
    assert.ok(!('cache_control' in second[0].content[0]), 'only the last user-role message has a breakpoint');
    const breakpoints = (body: any) => JSON.stringify(body).split('"cache_control"').length - 1;
    for (const { body } of seen) assert.ok(breakpoints(body) <= 4, `at most 4 breakpoints, got ${breakpoints(body)}`);
    assert.equal(breakpoints(seen[1].body), 3, 'system, last tool, last user-role block');

    const events = store.events(sessionId);
    assert.equal(events.find((e) => e.type === 'request/header')!.payload.api, 'anthropic');
    assert.deepEqual(events.find((e) => e.type === 'assistant/message')!.payload.native[0], THINKING); // kept in the log for research
    assert.deepEqual(events.find((e) => e.type === 'assistant/message')!.payload.usage, { prompt_tokens: 500, completion_tokens: 89, cache_read_tokens: 8, cache_write_tokens: 20 });

    assert.equal((await runTurn(opts, 'ممنون')).reason, 'done');
    const third = seen[2].body.messages; // rebuilt from the log: same tool pair, no thinking block
    assert.deepEqual(third.map((m: any) => m.role), ['user', 'assistant', 'user', 'assistant', 'user']);
    assert.deepEqual(third[1].content.map((b: any) => b.type), ['text', 'tool_use']);
  });
});

test('anthropic: the CLI selects the protocol from the config file and rejects an unknown value', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'yash-cli-'));
  const configFile = join(cwd, 'yash.config.json');
  const run = (config: Record<string, unknown>) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    writeFileSync(configFile, JSON.stringify(config));
    const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'src', 'cli.ts'), 'run', 'سلام', '--json', '--cwd', cwd, '--config', configFile],
      { env: { ...process.env, NODE_NO_WARNINGS: '1', YASH_API_KEY: 'k-cli' } });
    let [out, err] = ['', ''];
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err }));
  });
  await withServer((res) => sse(res, start({ input_tokens: 40, output_tokens: 1 }) + text(0, 'درود\nSTATUS: DONE') + stop('end_turn', { output_tokens: 6 })), async (baseUrl, seen) => {
    const base = { base_url: baseUrl, model: 'claude-x', max_tokens: 99 };
    const ok = await run({ ...base, api: 'anthropic' });
    assert.equal(ok.code, 0, ok.err);
    assert.equal(JSON.parse(ok.out).reason, 'done');
    assert.deepEqual([seen[0].url, seen[0].headers['x-api-key'], seen[0].body.max_tokens], ['/v1/messages', 'k-cli', 99]);
    const db = new Store(join(cwd, '.yash', 'yash.db'));
    const events = db.events(JSON.parse(ok.out).session_id);
    db.close();
    assert.deepEqual(events.find((e) => e.type === 'assistant/message')!.payload.usage, { prompt_tokens: 40, completion_tokens: 6 });
    assert.deepEqual(events.find((e) => e.type === 'turn/start')!.payload.config, { ...DEFAULTS, ...base, api: 'anthropic' });
    assert.equal(readFileSync(join(cwd, '.yash', 'yash.db')).includes('k-cli'), false); // the key is never stored

    for (const [config, pattern] of [
      [{ ...base, api: 'gemini' }, /invalid value for "api" in config; expected openai \| anthropic/],
      [{ ...base, api: 'constructor' }, /invalid value for "api"/],
      [{ ...base, max_tokens: 'زیاد' }, /invalid value for "max_tokens"/],
    ] as const) {
      const bad = await run(config);
      assert.deepEqual([bad.code, bad.out], [1, '']);
      assert.match(bad.err, pattern);
    }
    assert.equal(seen.length, 1);
  });
});
