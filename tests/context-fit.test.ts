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
function reference(wire: Wire, messages: Message[], schemas: ToolSchema[], budget: number, turnStart: number) {
  const system = messages.filter((m) => m.role === 'system');
  const starts = messages.flatMap((m, i) => m.role === 'user' && i <= turnStart ? [i] : []);
  const fit = (i: number) => [...system, ...messages.slice(starts[i])];
  const candidates = starts.map((_, i) => ({ messages: fit(i), bytes: framedBytes(wire, fit(i), schemas) }));
  const chosen = candidates.find((candidate) => candidate.bytes <= budget);
  if (!chosen) throw new Error('Current turn and tool schemas exceed model context budget');
  return chosen;
}

for (const [name, wire] of [['OpenAI', openai], ['Anthropic', anthropic]] as const) {
  test(`${name}: fit and usage exactly match brute-force wire-byte reference`, () => {
    const budget = 1250;
    const provider = make(wire, budget);
    const expected = reference(wire, history, tools, budget, 7);
    let usage: { estimated: number; budget: number } | undefined;
    const actual = provider.fitContext!(history, tools, 7, (value) => { usage = value; });
    assert.deepEqual(actual, expected.messages);
    assert.deepEqual(usage, { estimated: expected.bytes, budget });
    assert.equal(actual[0]?.role, 'system');
    assert.equal(actual.at(-1), history.at(-1));
    assert.equal(framedBytes(wire, actual, tools), expected.bytes);
    if (wire.api === 'anthropic') {
      const body = wire.body({ ...DEFAULTS, model: 'fit-test', max_tokens: 80 }, actual, tools) as any;
      assert.equal(body.system, 'Keep answers short. فارسی.');
      assert.ok(body.messages.some((m: any) => m.role === 'assistant' && m.content.some((b: any) => b.type === 'redacted_thinking' && b.data === 'opaque')));
      assert.equal(body.messages.filter((m: any) => m.role === 'user').every((m: any) => Array.isArray(m.content)), true);
    }
  });

  test(`${name}: full-fit and exact-boundary budgets retain the complete history`, () => {
    const fullBytes = framedBytes(wire, history, tools);
    const fullProvider = make(wire, fullBytes);
    let fullUsage: { estimated: number; budget: number } | undefined;
    assert.equal(fullProvider.fitContext!(history, tools, 7, (value) => { fullUsage = value; }), history);
    assert.deepEqual(fullUsage, { estimated: fullBytes, budget: fullBytes });
    const expected = reference(wire, history, tools, fullBytes - 1, 7);
    const atBoundary = make(wire, expected.bytes);
    assert.deepEqual(atBoundary.fitContext!(history, tools, 7), expected.messages);
  });

  test(`${name}: current-turn oversize reports the measured candidate`, () => {
    const minimum = history.filter((m) => m.role === 'system').concat(history.slice(7));
    const tooSmall = framedBytes(wire, minimum, tools) - 1;
    const provider = make(wire, tooSmall);
    let usage: { estimated: number; budget: number } | undefined;
    assert.throws(() => provider.fitContext!(history, tools, 7, (value) => { usage = value; }), /Current turn and tool schemas exceed/);
    assert.deepEqual(usage, { estimated: framedBytes(wire, minimum, tools), budget: tooSmall });
  });
}

for (const [name, wire] of [['OpenAI', openai], ['Anthropic', anthropic]] as const) {
  test(`${name}: trimming checks the whole request body at most twice`, () => {
    let bodyCalls = 0;
    const counted: Wire = { ...wire, body: (...args) => { bodyCalls++; return wire.body(...args); } };
    const many: Message[] = [history[0]!, ...Array.from({ length: 64 }, (_, i) => [
      { role: 'user' as const, content: `turn-${i} ${'x'.repeat(400)}` },
      { role: 'assistant' as const, content: `reply-${i} ${'y'.repeat(150)}` },
    ]).flat(), { role: 'user', content: 'current' }];
    const budget = framedBytes(wire, [many[0]!, ...many.slice(-2)], tools) + 32;
    const provider = make(counted, budget);
    const fitted = provider.fitContext!(many, tools, many.length - 1);
    assert.ok(fitted.length < many.length);
    assert.ok(bodyCalls <= 2, `expected at most two body calls while trimming; observed ${bodyCalls}`);
  });
}

test('large-history fallback probe counts real wire body serializations', () => {
  let bodyCalls = 0;
  const counted: Wire = { ...openai, prepareSuffixSizer: undefined, body: (...args) => { bodyCalls++; return openai.body(...args); } };
  const many: Message[] = [history[0]!, ...Array.from({ length: 64 }, (_, i) => [
    { role: 'user' as const, content: `turn-${i} ${'x'.repeat(400)}` },
    { role: 'assistant' as const, content: `reply-${i} ${'y'.repeat(150)}` },
  ]).flat(), { role: 'user', content: 'current' }];
  const budget = framedBytes(openai, [many[0]!, ...many.slice(-2)], tools) + 32;
  const provider = make(counted, budget);
  const fitted = provider.fitContext!(many, tools, many.length - 1);
  assert.ok(fitted.length < many.length);
  assert.ok(bodyCalls > 1, `expected repeated baseline candidate sizing; observed ${bodyCalls} body calls`);
});


test('Anthropic: interspersed system messages preserve exact and oversize parity', () => {
  const messages: Message[] = [
    { role: 'system', content: 'first system' },
    { role: 'user', content: 'older question '.repeat(80) },
    { role: 'assistant', content: 'older answer' },
    { role: 'system', content: 'later system' },
    { role: 'user', content: 'current question' },
  ];
  const currentStart = 4;
  const minimum = [messages[0]!, messages[3]!, ...messages.slice(currentStart)];
  const exact = framedBytes(anthropic, minimum, tools);
  const expected = reference(anthropic, messages, tools, exact, currentStart);
  assert.deepEqual(expected.messages, minimum);
  assert.deepEqual(make(anthropic, exact).fitContext!(messages, tools, currentStart), expected.messages);
  const tooSmall = exact - 1;
  let usage: { estimated: number; budget: number } | undefined;
  assert.throws(
    () => make(anthropic, tooSmall).fitContext!(messages, tools, currentStart, (value) => { usage = value; }),
    /Current turn and tool schemas exceed/,
  );
  assert.deepEqual(usage, { estimated: exact, budget: tooSmall });
});
