import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS } from '../src/config.ts';
import { TOOL_SCHEMAS, execute, type ToolCtx } from '../src/tools.ts';

const expected: Record<string, string[]> = {
  ask_user: ['question', 'options'],
  update_memory: ['scope', 'note'],
  read_file: ['path'],
  list_dir: ['path'],
  write_file: ['path', 'content'],
  run_shell: ['command'],
  edit_file: ['path', 'old_text', 'new_text'],
};

test('tool schemas publish the expected fields', () => {
  assert.deepEqual(TOOL_SCHEMAS.map(({ name }) => name), Object.keys(expected));
  for (const schema of TOOL_SCHEMAS) {
    const fields = expected[schema.name];
    assert.ok(fields, `unexpected tool: ${schema.name}`);
    assert.equal(schema.parameters.type, 'object', schema.name);
    assert.deepEqual(schema.parameters.required, fields, schema.name);
    assert.deepEqual(Object.keys(schema.parameters.properties), fields, schema.name);
    for (const field of fields) {
      const property = schema.parameters.properties[field];
      assert.equal(property.type, field === 'options' ? 'array' : 'string', `${schema.name}.${field}`);
      if (field === 'options') assert.deepEqual(property.items, { type: 'string' });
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
  for (const args of ['[]', 'null', '"text"', '{', '{}', '{"path":4,"content":"x"}']) {
    const result = await execute('write_file', args, ctx);
    assert.equal(result.is_error, true, args);
    assert.match(result.content, /arguments must be a JSON object|malformed arguments JSON|must be a string/);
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

test('required-field validation does not reject additional properties', async () => {
  const result = await execute('read_file', JSON.stringify({ path: 'missing-fixture', extra: 7 }), {
    cwd: '.', config: DEFAULTS, approve: async () => 'allowed',
  });
  // The extra property passes schema validation; execution reaches the ordinary file lookup.
  assert.equal(result.is_error, true);
  assert.match(result.content, /ENOENT/);
});
