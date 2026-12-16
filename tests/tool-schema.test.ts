import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS } from '../src/config.ts';
import { TOOL_SCHEMAS, execute, type ToolCtx } from '../src/tools.ts';

const expected: Record<string, string[]> = {
  load_capabilities: ['capabilities'],
  list_capabilities: [],
  ask_user: ['question', 'options'],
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
    const optional = schema.name === 'file_system' ? ['content', 'pattern', 'query'] : schema.name === 'git_diff' ? ['path'] : schema.name === 'run_checks' ? ['command', 'offset'] : schema.name === 'knowledge_memory' ? ['value'] : [];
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
