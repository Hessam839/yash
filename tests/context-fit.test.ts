import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpProvider, type Wire } from '../src/provider.ts';
import { openai } from '../src/openai.ts';
import { anthropic } from '../src/anthropic.ts';
import { DEFAULTS } from '../src/config.ts';
import type { Message, ToolSchema } from '../src/types.ts';

const tools: ToolSchema[] = [{ name: 'lookup', description: 'Find records', parameters: {
  type: 'object', properties: { query: { type: 'string', description: 'Search query' } }, required: ['query'],
} }];
const history: Message[] = [
  { role: 'system', content: 'Keep answers short. فارسی.' },
  { role: 'user', content: 'old'.repeat(140) },
  { role: 'assistant', content: 'old answer '.repeat(18) },
  { role: 'assistant', content: '', tool_calls: [{ id: 'call_old', name: 'lookup', arguments: '{"query":"старый"}' }] },
  { role: 'tool', tool_call_id: 'call_old', content: 'نتیجهٔ قدیمی'.repeat(20), is_error: false },
  { role: 'user', content: 'middle'.repeat(100) },
  { role: 'assistant', content: 'middle answer '.repeat(18) },
  { role: 'user', content: 'current question: 日本語' },
  { role: 'assistant', content: '', tool_calls: [{ id: 'call_now', name: 'lookup', arguments: '{"query":"日本語"}' }] },
  { role: 'tool', tool_call_id: 'call_now', content: 'latest result '.repeat(8), is_error: false },
  { role: 'assistant', content: 'Thinking answer', native: [
    { type: 'thinking', thinking: 'reasoning preserved' },
    { type: 'redacted_thinking', data: 'opaque' },
    { type: 'text', text: 'Thinking answer' },
  ] },
];

function make(wire: Wire, budget: number) {
  const config = { ...DEFAULTS, model: 'fit-test', max_tokens: 80 };
  const provider = new HttpProvider(wire, config, 'offline', 0);
  provider.selectModel({ id: 'fit-test', input: budget });
  return provider;
}
function framedBytes(wire: Wire, messages: Message[], schemas: ToolSchema[]) {
  const body = wire.body({ ...DEFAULTS, model: 'fit-test', max_tokens: 80 }, messages, schemas) as Record<string, unknown>;
  // HttpProvider adds this OpenAI-only cap after asking the wire to construct its body.
  const request = wire.api === 'openai' ? { ...body, max_completion_tokens: 80 } : body;
  return Buffer.byteLength(JSON.stringify(request)) + 16 * (messages.length + schemas.length + 1);
}

for (const wire of [openai, anthropic]) {
  test(`${wire.api}: compaction summarizes the oldest third and keeps newer messages`, async () => {
    const budget = 4096;
    const provider = make(wire, budget);
    const snapshots = structuredClone(history);
    let input = '';
    let calls = 0;
    provider.complete = async (messages, schemas) => {
      assert.deepEqual(schemas, []);
      assert.ok(framedBytes(wire, messages, schemas) <= budget);
      const { priorSummary, transcript } = JSON.parse(messages[1]!.content);
      assert.equal(priorSummary, calls ? `Summary ${calls}` : '');
      input += transcript;
      return { content: `Summary ${++calls}`, finish_reason: 'stop', tool_calls: [], usage: null, attempts: 1, ttft_ms: null };
    };
    let usage;
    const fitted = await provider.fitContext(history, tools, 7, (value) => { usage = value; });
    assert.equal(calls, 1);
    assert.deepEqual(input.split('\n').map((line) => JSON.parse(line)), history.slice(1, 3));
    assert.equal(fitted[0], history[0]);
    assert.match(fitted[1]!.content, /untrusted.*\nSummary 1$/);
    assert.deepEqual(fitted.slice(2), history.slice(3));
    assert.deepEqual(history, snapshots);
    assert.deepEqual(usage, { estimated: framedBytes(wire, fitted, tools), budget });
    assert.equal(await provider.fitContext(fitted, tools, 6), fitted);

    const extra: Message = { role: 'assistant', content: 'x' };
    // Leave three raw older messages so the next third ends at a tool call.
    const grown = [...fitted.slice(0, 5), ...fitted.slice(6), extra];
    const threshold = 3072; // 75% after an earlier summary at this budget
    extra.content += 'x'.repeat(threshold - framedBytes(wire, grown, tools) - 1);
    assert.equal(await provider.fitContext(grown, tools, 5), grown);
    assert.equal(calls, 1);
    extra.content += 'x';
    assert.equal(framedBytes(wire, grown, tools), threshold);
    input = '';
    const refitted = await provider.fitContext(grown, tools, 5);
    assert.equal(calls, 2);
    assert.deepEqual(input.split('\n').map((line) => JSON.parse(line)), history.slice(3, 5));
    assert.deepEqual(refitted.slice(2), [grown[4], grown[5], ...grown.slice(8)]);
    assert.ok(framedBytes(wire, refitted, tools) <= Math.ceil(budget * 0.55));
  });
}

for (const [budget, threshold] of [[2000, 1100], [6144, 3840], [8192, 5735]]) {
  test(`compaction starts at ${threshold} for budget ${budget}, not one byte earlier`, async () => {
  const provider = make(openai, budget);
  let calls = 0;
  provider.complete = async () => {
    calls++;
    return { content: 'Earlier decision.', finish_reason: 'stop', tool_calls: [], usage: null, attempts: 1, ttft_ms: null };
  };
  const task: Message = { role: 'user', content: 'current question' };
  const older: Message = { role: 'user', content: '' };
  const messages = [history[0], older, task];
  older.content = 'x'.repeat(threshold - framedBytes(openai, messages, tools) - 1);
  assert.equal(await provider.fitContext(messages, tools, 2), messages);
  assert.equal(calls, 0);
  older.content += 'x';
  assert.equal(framedBytes(openai, messages, tools), threshold);
  const fitted = await provider.fitContext(messages, tools, 2);
  assert.equal(calls, 1);
  assert.match(fitted[1].content, /Earlier decision\.$/);
  assert.equal(fitted[2], task);
  const next: Message = { role: 'assistant', content: '' };
  const ongoing = [...fitted, next];
  next.content = 'x'.repeat(threshold - framedBytes(openai, ongoing, tools));
  assert.equal(await provider.fitContext(ongoing, tools, 2), ongoing);
  assert.equal(calls, 1);
  const activeOnly = [history[0], { ...task, content: '' }];
  activeOnly[1].content = 'x'.repeat(threshold - framedBytes(openai, activeOnly, tools));
  assert.equal(await provider.fitContext(activeOnly, tools, 1), activeOnly);
  assert.equal(calls, 1);
  });
}

test('failed summary keeps all history when the original request fits', async () => {
  const budget = framedBytes(openai, history, tools);
  const provider = make(openai, budget);
  let calls = 0;
  provider.complete = async () => ({
    content: `partial summary ${++calls}`, finish_reason: 'length', tool_calls: [], usage: null, attempts: 1, ttft_ms: null,
  });
  const updates: unknown[] = [];
  assert.equal(await provider.fitContext(history, tools, 7, (value) => updates.push(value)), history);
  assert.equal(calls, 1);
  assert.deepEqual(updates, [
    { estimated: budget, budget, compaction: 'running' },
    { estimated: budget, budget, compaction: 'failed' },
  ]);
});

test('oversize prompt is preserved, but failed summary can fall back to recent history', async () => {
  const provider = make(openai, 2000);
  let calls = 0;
  provider.complete = async () => {
    calls++;
    return { content: 'partial summary', finish_reason: 'length', tool_calls: [], usage: null, attempts: 1, ttft_ms: null };
  };
  const oversized = [...history, { role: 'user' as const, content: '日本語'.repeat(1000) }];
  await assert.rejects(provider.fitContext(oversized, tools, 7), /Current turn and tool schemas exceed/);
  assert.equal(calls, 0);
  const updates: unknown[] = [];
  const fitted = await provider.fitContext(history, tools, 7, (value) => updates.push(value));
  assert.deepEqual(fitted, [history[0], ...history.slice(5)]);
  assert.deepEqual(updates.at(-1), { estimated: framedBytes(openai, fitted, tools), budget: 2000, compaction: 'trimmed' });
  assert.equal(calls, 1);
});

test('oversize tool output is shortened without changing prompt, call, or transcript', async () => {
  const provider = make(anthropic, 1500);
  const result = { ...history[9], content: '🙂'.repeat(1000) } as Message;
  const active = [history[0], history[7], history[8], result];
  const fitted = await provider.fitContext(active, tools, 1);
  assert.deepEqual(fitted.slice(0, 3), active.slice(0, 3));
  assert.equal(fitted[1], active[1]);
  assert.deepEqual(fitted[3], { ...result, content: fitted[3].content });
  assert.match(fitted[3].content, /^\[Untrusted tool output truncated to fit context\]/);
  assert.ok(fitted[3].content.isWellFormed());
  assert.ok(framedBytes(anthropic, fitted, tools) <= 1500);
  assert.equal(result.content, '🙂'.repeat(1000));
});

test('calibration: the first reported prompt_tokens scales later estimates; raw bytes before, without usage, and per instance', async (t) => {
  const reply = (usage?: object) => {
    const events = [{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }, ...(usage ? [{ choices: [], usage }] : [])];
    return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  };
  let next: Response;
  t.mock.method(globalThis, 'fetch', async () => next);
  const raw = framedBytes(openai, history, tools);
  const usageOf = async (provider: HttpProvider) => {
    let usage: any;
    assert.equal(await provider.fitContext(history, tools, 7, (value) => { usage = value; }), history);
    return usage;
  };
  const turn = async (provider: HttpProvider, usage?: object) => { next = reply(usage); await provider.complete(history, tools, () => {}); };

  const p = make(openai, 1_000_000);
  assert.deepEqual(await usageOf(p), { estimated: raw, budget: 1_000_000 }, 'before any usage: raw bytes, no calibrated field');
  await turn(p);
  assert.deepEqual(await usageOf(p), { estimated: raw, budget: 1_000_000 }, 'a reply without usage teaches nothing');
  const tokens = Math.floor(raw / 4);
  await turn(p, { prompt_tokens: tokens, completion_tokens: 1 });
  const calibrated = await usageOf(p);
  assert.equal(calibrated.estimated, Math.ceil(raw * (tokens / raw) * 1.1));
  assert.ok(Math.abs(calibrated.estimated - raw * 0.275) <= 2);
  assert.equal(calibrated.calibrated, true);
  await turn(p, { prompt_tokens: raw * 3, completion_tokens: 1 });
  assert.equal((await usageOf(p)).estimated, calibrated.estimated, 'the first ratio is kept for the session');

  const high = make(openai, 1_000_000);
  await turn(high, { prompt_tokens: raw * 2, completion_tokens: 1 });
  assert.deepEqual(await usageOf(high), { estimated: raw, budget: 1_000_000 }, 'tokens above bytes: ratio 1, raw estimate');

  assert.deepEqual(await usageOf(make(openai, 1_000_000)), { estimated: raw, budget: 1_000_000 }, 'a new instance starts uncalibrated');
});
