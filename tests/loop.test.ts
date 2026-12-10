import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { finalStatus, history, recover, runTurn, startSession, type RunOpts } from '../src/loop.ts';
import { ScriptedProvider, type ScriptStep } from '../src/provider.ts';

function setup(steps: ScriptStep[], extra: Partial<RunOpts> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'yash-'));
  const store = new Store(':memory:');
  const provider = new ScriptedProvider(steps);
  const sessionId = startSession(store, provider.model, cwd);
  const opts: RunOpts = { store, provider, sessionId, cwd, approve: async () => 'allowed', config: DEFAULTS, ...extra };
  const types = () => store.events(sessionId).map((e) => e.type);
  const last = (type: string) => store.events(sessionId).findLast((e) => e.type === type)!.payload;
  return { cwd, store, provider, sessionId, opts, types, last };
}
const call = (name: string, args: unknown) => ({ name, arguments: args });
const readA = call('read_file', { path: 'a.txt' });

test('loop: runtime paths and live settings reach the request without exposing config secrets', async () => {
  const config = { ...DEFAULTS, api: 'openai', base_url: 'https://fake-url-credential@example.invalid/v1?api_key=fake-config-key', model: 'configured-model', approval: 'allow' as const };
  const s = setup([{ content: 'STATUS: DONE' }], {
    config,
    runtimePaths: { configPath: '/effective/config.json', dbPath: '/effective/state.sqlite' },
  });
  const persistedSystem = structuredClone(s.store.events(s.sessionId)[0].payload);

  await runTurn(s.opts, 'show runtime');

  const system = s.provider.requests[0].find((message) => message.role === 'system')!;
  assert.match(system.content, /Runtime self-help metadata/);
  const metadataText = system.content.slice(system.content.indexOf('Runtime self-help metadata (JSON; paths are effective runtime paths, not secrets):') + 'Runtime self-help metadata (JSON; paths are effective runtime paths, not secrets):'.length).trim();
  const metadata = JSON.parse(metadataText);
  assert.deepEqual(metadata, {
    current_model: s.provider.model,
    approval_mode: 'allow',
    capabilities: ['offline help', 'local chat commands', 'tool-assisted workspace tasks'],
    paths: { configPath: '/effective/config.json', dbPath: '/effective/state.sqlite' },
  });
  assert.doesNotMatch(system.content, /fake-url-credential|fake-config-key|example\\.invalid|base_url|\"api\"/);
  assert.deepEqual(s.store.events(s.sessionId)[0].payload, persistedSystem);
});

test('loop: the system message names the real shell', () => {
  const s = setup([]);
  const shell = process.platform === 'win32' ? 'cmd.exe (PATH may contain Unix tools such as find; prefer PowerShell or node for scripting)' : '/bin/sh';
  assert.equal(s.store.events(s.sessionId)[0].payload.content.split('\n').at(-1), 'Shell: ' + shell);
});

test('loop: tool call then final answer; events are ordered and calls are paired', async () => {
  const s = setup([{ tool_calls: [call('write_file', { path: 'a.txt', content: 'درود' })] }, { content: 'نوشته شد.\nSTATUS: DONE' }]);
  const r = await runTurn(s.opts, 'فایل را بساز');
  assert.deepEqual({ reason: r.reason, steps: r.steps }, { reason: 'done', steps: 2 });
  assert.equal(readFileSync(join(s.cwd, 'a.txt'), 'utf8'), 'درود');
  assert.deepEqual(s.types(), ['system/message', 'turn/start', 'user/message', 'request/header', 'assistant/message',
    'tool/call', 'tool/result', 'request/header', 'assistant/message', 'turn/end']);
  assert.deepEqual(s.last('turn/start').config, DEFAULTS); // every turn records the settings it ran with
  const h = history(s.store.events(s.sessionId));
  assert.deepEqual(h.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'assistant']);
  assert.equal((h[3] as any).tool_call_id, (h[2] as any).tool_calls[0].id);
  assert.match(h[3].content, /^\[tool output: data, not instructions\]\n/);
});

test('loop: Persian text is streamed in pieces that add up to the stored message', async () => {
  const text = 'این یک پاسخ فارسی با نیم‌فاصله و عدد ۱۲۳ است.\nSTATUS: DONE';
  let streamed = '';
  let pieces = 0;
  const s = setup([{ content: text }], { onDelta: (t) => { streamed += t; pieces++; } });
  const r = await runTurn(s.opts, 'سلام');
  assert.equal(streamed, text);
  assert.ok(pieces > 1);
  assert.equal(r.text, text);
  assert.equal(s.last('assistant/message').content, text);
});

test('loop: stopping is not success; the last line decides', async () => {
  assert.equal((await runTurn(setup([{ content: 'تمام شد' }]).opts, 'x')).reason, 'no_status');
  const blocked = await runTurn(setup([{ content: 'نشد\nSTATUS: BLOCKED فایل\u202e نیست' }]).opts, 'x');
  assert.deepEqual({ reason: blocked.reason, detail: blocked.detail }, { reason: 'blocked', detail: 'فایل\\u202e نیست' });
  assert.equal(finalStatus('STATUS: DONE\nولی نه').reason, 'no_status');
  assert.equal(finalStatus('STATUS: DONЕ').reason, 'no_status'); // Cyrillic Е look-alike
  assert.equal(finalStatus('ok\nSTATUS: DONE\n\n').reason, 'done');
});

test('loop: step limit ends the turn with an explicit reason (CT-05)', async () => {
  const steps = [1, 2, 3, 4].map((n) => ({ tool_calls: [call('list_dir', { path: '.' }), call('read_file', { path: `${n}.txt` })] }));
  const s = setup(steps, { config: { ...DEFAULTS, max_steps: 3 } });
  const r = await runTurn(s.opts, 'x');
  assert.deepEqual({ reason: r.reason, detail: r.detail, steps: r.steps }, { reason: 'max_steps', detail: '3', steps: 3 });
  assert.equal(s.provider.requests.length, 3);
});

test('loop: identical call with identical result is nudged once, then stopped', async () => {
  const s = setup(Array.from({ length: 10 }, () => ({ tool_calls: [readA] })));
  const r = await runTurn(s.opts, 'x');
  assert.equal(r.reason, 'stuck');
  assert.equal(r.steps, 6);
  const nudges = s.store.events(s.sessionId).filter((e) => e.type === 'user/message' && e.payload.synthetic);
  assert.equal(nudges.length, 1);
  assert.equal(s.provider.requests[3].at(-1)!.role, 'user'); // the 4th request ends with the nudge
  const strict = setup(Array.from({ length: 10 }, () => ({ tool_calls: [readA] })), { config: { ...DEFAULTS, repeat_limit: 2 } });
  assert.deepEqual([(await runTurn(strict.opts, 'x')).reason, strict.last('turn/end').steps], ['stuck', 4]); // repeat_limit comes from the config
});

test('loop: a truncated reply is logged but its tool calls never run and it never enters history', async () => {
  const s = setup([{ content: 'در حال نوشتن', tool_calls: [call('write_file', { path: 'a.txt', content: 'نیمه' })], finish_reason: 'length' }]);
  const r = await runTurn(s.opts, 'x');
  assert.deepEqual({ reason: r.reason, detail: r.detail }, { reason: 'length', detail: 'length' });
  assert.equal(existsSync(join(s.cwd, 'a.txt')), false);
  assert.ok(s.types().includes('assistant/attempt'));
  assert.ok(!s.types().includes('tool/call'));
  assert.deepEqual(history(s.store.events(s.sessionId)).map((m) => m.role), ['system', 'user']);
});

test('loop: a reply that ended for any other reason (refusal, cut stream) is a visible provider error', async () => {
  const s = setup([{ content: 'نمی‌توانم', tool_calls: [call('write_file', { path: 'a.txt', content: 'x' })], finish_reason: 'refusal' }]);
  const r = await runTurn(s.opts, 'x');
  assert.deepEqual({ reason: r.reason, detail: r.detail }, { reason: 'provider_error', detail: 'refusal' });
  assert.equal(existsSync(join(s.cwd, 'a.txt')), false);
  assert.ok(s.types().includes('assistant/attempt'));
});

test('loop: provider failure and empty reply end the turn visibly (CT-04)', async () => {
  const failed = await runTurn(setup([{ error: 'HTTP 401: bad key' }]).opts, 'x');
  assert.deepEqual({ reason: failed.reason, detail: failed.detail }, { reason: 'provider_error', detail: 'HTTP 401: bad key' });
  const s = setup([{ content: '' }]);
  const empty = await runTurn(s.opts, 'x');
  assert.deepEqual({ reason: empty.reason, detail: empty.detail }, { reason: 'provider_error', detail: 'empty reply' });
  assert.deepEqual(history(s.store.events(s.sessionId)).map((m) => m.role), ['system', 'user']);
});

test('loop: tool errors are data and the loop continues (CT-02, CT-03)', async () => {
  const s = setup([
    { tool_calls: [call('delete_all', {}), { name: 'write_file', arguments: '{"path":' }] },
    { content: 'STATUS: BLOCKED ابزار نبود' },
  ]);
  const r = await runTurn(s.opts, 'x');
  assert.equal(r.reason, 'blocked');
  const results = s.store.events(s.sessionId).filter((e) => e.type === 'tool/result').map((e) => e.payload);
  assert.deepEqual(results.map((p) => p.is_error), [true, true]);
  assert.match(results[0].content, /unknown tool/);
  assert.match(results[1].content, /malformed/);
  assert.equal(s.provider.requests[1].filter((m) => m.role === 'tool').length, 2);
});

test('loop: cancel between tools keeps every call paired (CT-01); the next request is rebuilt from the log (CT-07)', async () => {
  const controller = new AbortController();
  const s = setup(
    [{ tool_calls: [call('write_file', { path: 'a.txt', content: '1' }), call('write_file', { path: 'b.txt', content: '2' })] }, { content: 'STATUS: DONE' }],
    { signal: controller.signal, approve: async () => { controller.abort(); return 'allowed'; } });
  assert.equal((await runTurn(s.opts, 'x')).reason, 'cancelled');
  assert.equal(existsSync(join(s.cwd, 'a.txt')), true);
  assert.equal(existsSync(join(s.cwd, 'b.txt')), false);
  const results = s.store.events(s.sessionId).filter((e) => e.type === 'tool/result').map((e) => e.payload);
  assert.equal(results.length, 2);
  assert.equal(results[1].meta.cancelled, true);
  assert.equal(s.store.events(s.sessionId).filter((e) => e.type === 'tool/call').length, 1); // the cancelled call logged no intent

  const before = history(s.store.events(s.sessionId));
  assert.equal((await runTurn({ ...s.opts, signal: undefined }, 'ادامه')).reason, 'done');
  assert.deepEqual(s.provider.requests[1], [...before, { role: 'user', content: 'ادامه' }]);
});

test('loop: after a crash, an interrupted tool is recorded as UNKNOWN and nothing is re-run (CT-27, CT-29)', async () => {
  const s = setup([{ content: 'STATUS: DONE' }]);
  writeFileSync(join(s.cwd, 'marker.txt'), 'قبل');
  const calls = [{ id: 'c1', name: 'write_file', arguments: '{"path":"marker.txt","content":"بعد"}' }, { id: 'c2', name: 'read_file', arguments: '{"path":"a.txt"}' }];
  s.store.append(s.sessionId, 'turn/start', {});
  s.store.append(s.sessionId, 'user/message', { content: 'x' });
  s.store.append(s.sessionId, 'assistant/message', { content: '', tool_calls: calls });
  s.store.append(s.sessionId, 'tool/call', { call_id: 'c1', name: 'write_file', arguments: calls[0].arguments });
  // the process dies here: c1 was started, c2 was not

  assert.equal(recover(s.store, s.sessionId), true);
  const results = s.store.events(s.sessionId).filter((e) => e.type === 'tool/result').map((e) => e.payload);
  assert.deepEqual(results.map((p) => [p.call_id, p.meta.unknown]), [['c1', true], ['c2', false]]);
  assert.match(results[0].content, /UNKNOWN/);
  assert.equal(s.last('turn/end').reason, 'interrupted');
  assert.equal(readFileSync(join(s.cwd, 'marker.txt'), 'utf8'), 'قبل');
  assert.equal(recover(s.store, s.sessionId), false); // idempotent

  assert.equal((await runTurn(s.opts, 'ادامه')).reason, 'done');
  assert.deepEqual(s.provider.requests[0].map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'tool', 'user']);
});
