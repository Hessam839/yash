import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, loadConfig } from '../src/config.ts';
import { sanitizeSchema } from '../src/registrations.ts';
import { TOOL_SCHEMAS, execute, registeredTools, type ToolCtx } from '../src/tools.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.ts';
import { runTurn, startSession } from '../src/loop.ts';
import { ScriptedProvider } from '../src/provider.ts';
import type { Mode } from '../src/text.ts';

test('a schema server MCP registration publishes the sanitized server schema; unloaded it is not exposed', () => {
  const config = loadConfig(undefined, { registrations: {
    ext_search: { kind: 'mcp', url: 'https://agent.example/mcp', tool: 'search', schema: 'server', description: 'Web search' },
  } });
  assert.equal(registeredTools(config).has('ext_search'), false, 'no loaded schema, no tool');
  const server = { type: 'object', additionalProperties: false, properties: {
    query: { type: 'string', description: 'Query' },
    include_domains: { type: 'array', items: { type: 'string' }, maxItems: 10, $comment: 'dropped' },
    location: { anyOf: [{ type: 'string' }, { type: 'null' }], default: null },
  }, required: ['query'] };
  const parameters = sanitizeSchema(server);
  const tool = registeredTools(config, new Map([['ext_search', parameters as never]])).get('ext_search')!;
  assert.deepEqual({ name: tool.name, description: tool.description, parameters: tool.parameters }, { name: 'ext_search', description: 'Web search', parameters: {
    type: 'object', additionalProperties: false, required: ['query'], properties: {
      query: { type: 'string', description: 'Query' },
      include_domains: { type: 'array', items: { type: 'string' }, maxItems: 10 },
      location: { anyOf: [{ type: 'string' }, { type: 'null' }], default: null },
    } } });
  assert.equal(tool.needsApproval, true);
  assert.throws(() => sanitizeSchema({ type: 'object', properties: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`p${i}`, { type: 'string' }])) }), /more than 64/);
  let deep: Record<string, unknown> = { type: 'string' };
  for (let i = 0; i < 9; i++) deep = { type: 'object', properties: { x: deep } };
  assert.throws(() => sanitizeSchema(deep), /deeper than 8/);
});

const expected: Record<string, string[]> = {
  load_capabilities: ['capabilities'],
  list_capabilities: [],
  ask_user: ['question', 'options'],
  visualize: ['kind'],
  update_memory: ['scope', 'note'],
  knowledge_memory: ['operation', 'scope', 'kind'],
  code_mode: ['code'],
  run_shell: ['command'],
  run_node: ['code'],
  git_diff: ['scope', 'view'],
  run_checks: ['operation'],
  file_system: ['operation', 'path'],
};

test('tool schemas publish the expected fields', () => {
  assert.deepEqual(TOOL_SCHEMAS.map(({ name }) => name), Object.keys(expected));
  for (const schema of TOOL_SCHEMAS) {
    const fields = expected[schema.name];
    assert.ok(fields, `unexpected tool: ${schema.name}`);
    assert.equal(schema.parameters.type, 'object', schema.name);
    assert.deepEqual(schema.parameters.required, fields, schema.name);
    const optional = schema.name === 'file_system' ? ['content', 'pattern', 'query'] : schema.name === 'git_diff' ? ['path'] : schema.name === 'run_checks' ? ['command', 'offset'] : schema.name === 'knowledge_memory' ? ['value']
      : schema.name === 'visualize' ? ['title', 'width', 'style', 'columns', 'rows', 'labels', 'values', 'series'] : [];
    assert.deepEqual(Object.keys(schema.parameters.properties).sort(), [...fields, ...optional].sort(), schema.name);
    for (const field of fields) {
      const property = schema.parameters.properties[field];
      assert.equal(property.type, field === 'options' || field === 'capabilities' ? 'array' : 'string', `${schema.name}.${field}`);
      if (field === 'options' || field === 'capabilities') assert.deepEqual(property.items, { type: 'string' });
      assert.equal(typeof schema.parameters.properties[field].description, 'string');
      assert.ok(schema.parameters.properties[field].description.length > 0);
    }
  }
});

test('visualize: schema, no approval, and exposure per mode (Build, Plan, Research yes; Conversation and the Autopilot planner no)', async () => {
  const schema = TOOL_SCHEMAS.find((s) => s.name === 'visualize')!;
  assert.deepEqual(schema.parameters.properties.kind.enum, ['table', 'bar', 'line']);
  assert.equal(schema.parameters.additionalProperties, false);
  assert.match(schema.description, /already see the chart: do not repeat its data/);
  assert.deepEqual(schema.parameters.properties.series.items!.required, ['name', 'values']);

  // The real loop decides exposure: record the tool names of the first request in each mode.
  const exposed = async (mode: Mode, readOnlyResearch = false) => {
    const store = new Store(':memory:');
    const provider = new ScriptedProvider([{ content: 'STATUS: DONE' }]);
    const sessionId = startSession(store, provider.model, mkdtempSync(join(tmpdir(), 'yash-vis-')));
    let approvals = 0;
    await runTurn({ store, provider, sessionId, cwd: tmpdir(), approve: async () => { approvals++; return 'allowed'; }, config: DEFAULTS, mode, readOnlyResearch }, 'x');
    const names = (store.events(sessionId).find((e) => e.type === 'request/header')!.payload.tools as string[]);
    store.close();
    return names.includes('visualize');
  };
  assert.deepEqual([await exposed('Build'), await exposed('Plan'), await exposed('Research'), await exposed('Conversation'), await exposed('Research', true)],
    [true, true, true, false, false]);

  let asked = 0;
  const r = await execute('visualize', JSON.stringify({ kind: 'bar', labels: ['a'], values: [1] }),
    { cwd: tmpdir(), config: { ...DEFAULTS, approval: 'ask' }, approve: async () => { asked++; return 'rejected'; } });
  assert.deepEqual([r.is_error, asked], [false, 0], 'never asks for approval');

  const ctx = { cwd: tmpdir(), config: DEFAULTS, approve: async () => 'allowed' as const };
  const minimal = await execute('visualize', JSON.stringify({ kind: 'table', columns: ['a'], rows: [['x']], style: 'minimal' }), ctx);
  assert.deepEqual([minimal.is_error, minimal.content], [false, 'a\n─\nx']);
  const fancy = await execute('visualize', JSON.stringify({ kind: 'table', columns: ['a'], rows: [['x']], style: 'fancy' }), ctx);
  assert.equal(fancy.is_error, true);
  assert.match(fancy.content, /^style must be rounded, grid, or minimal/);
  const barStyle = await execute('visualize', JSON.stringify({ kind: 'bar', labels: ['a'], values: [1], style: 'grid' }), ctx);
  assert.equal(barStyle.is_error, true);
  assert.match(barStyle.content, /unexpected argument "style" for bar/);
});

test('invalid arguments fail before approval and tool execution', async () => {
  let approvals = 0;
  const ctx: ToolCtx = {
    cwd: '.',
    config: DEFAULTS,
    approve: async () => { approvals++; return 'allowed'; },
  };
  for (const args of ['[]', 'null', '"text"', '{', '{}', '{"operation":"constructor"}', '{"operation":"write_file","path":4,"content":"x"}', '{"operation":"write_file","path":"x"}']) {
    const result = await execute('file_system', args, ctx);
    assert.equal(result.is_error, true, args);
    assert.match(result.content, /arguments must be a JSON object|malformed arguments JSON|must be a string|valid file_system operation/);
    assert.equal(approvals, 0, `approval called for ${args}`);
  }
});

test('ask_user rejects invalid choices and never guesses when input is unavailable', async () => {
  const ctx: ToolCtx = { cwd: '.', config: DEFAULTS, approve: async () => 'allowed' };
  const ask = (options: unknown, context = ctx) => execute('ask_user', JSON.stringify({ question: 'Which?', options }), context);
  for (const options of [[], ['One', 'One '], ['One', 2], ['One', 'Two\n3. Three']]) {
    const result = await ask(options, { ...ctx, askUser: async () => assert.fail('invalid menu displayed') });
    assert.equal(result.is_error, true);
    assert.doesNotMatch(result.content, /invalid menu displayed/);
  }
  assert.match((await ask(['One', 'Two'])).content, /No user choice received/);
});

test('file operations reject extra fields and are not callable as standalone tools', async () => {
  const ctx: ToolCtx = { cwd: '.', config: DEFAULTS, approve: async () => assert.fail('unexpected approval') };
  const list = (fields: object) => execute('file_system', JSON.stringify({ operation: 'list_dir', path: '.', ...fields }), ctx);
  assert.deepEqual(await list({ content: '', old_text: '', new_text: '' }), await list({}));
  assert.equal((await list({ content: '' })).is_error, false);
  for (const fields of [{ extra: '' }, { content: 'unexpected' }, { content: null }]) {
    assert.match((await list(fields)).content, /unexpected file_system argument/);
  }
  for (const name of ['read_file', 'list_dir', 'find', 'write_file', 'edit_file']) {
    assert.match((await execute(name, '{}', ctx)).content, /unknown tool/);
  }
});
