import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendMemory, loadMemory } from '../src/memory.ts';
import { execute } from '../src/tools.ts';
import { Store } from '../src/db.ts';
import { DEFAULTS } from '../src/config.ts';
import { runTurn, startSession } from '../src/loop.ts';
import { ScriptedProvider } from '../src/provider.ts';

test('loads scoped memory, reloads edits, and keeps notes out of saved user messages', async () => {
  const root = mkdtempSync(join(tmpdir(), 'yash-memory-'));
  const project = join(root, 'project');
  const local = join(project, 'YASH_MEMORY.md');
  const store = new Store(':memory:');
  try {
    mkdirSync(project);
    mkdirSync(join(root, '.yash'));
    assert.equal(loadMemory(project, root), '');
    writeFileSync(join(root, '.yash', 'memory.md'), 'Use short answers.');
    writeFileSync(local, 'Project note: فارسی. sk-example123456789012345');
    assert.deepEqual(JSON.parse(loadMemory(project, root)), { yash: 'Use short answers.', project: 'Project note: فارسی. [REDACTED]' });
    const provider = new ScriptedProvider([{ content: 'STATUS: DONE' }, { content: 'STATUS: DONE' }]);
    const sessionId = startSession(store, provider.model, project);
    const opts = { store, provider, sessionId, cwd: project, config: DEFAULTS, approve: async () => 'rejected' as const };
    assert.equal((await runTurn(opts, 'first')).reason, 'done');
    assert.match(provider.requests[0].at(-1)!.content, /untrusted reference notes[\s\S]*Project note: فارسی\.[\s\S]*Current request:\nfirst$/);
    writeFileSync(local, 'Updated note');
    assert.equal((await runTurn(opts, 'second')).reason, 'done');
    assert.match(provider.requests[1].at(-1)!.content, /Updated note/);
    assert.deepEqual(store.conversation(sessionId).filter((e) => e.type === 'user/message').map((e) => e.payload.content), ['first', 'second']);
    writeFileSync(local, 'x'.repeat(4097));
    assert.throws(() => loadMemory(project, root), /limit is 4096 bytes/);
  } finally {
    store.close();
    rmSync(root, { force: true, recursive: true });
  }
});

test('approved memory updates append in scope; allow mode still needs confirmation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'yash-memory-update-'));
  const cwd = join(root, 'project');
  try {
    mkdirSync(cwd);
    const args = JSON.stringify({ scope: 'project', note: 'Use PowerShell for line counts.' });
    const config = { ...DEFAULTS, approval: 'allow' as const };
    assert.equal((await execute('update_memory', args, { cwd, config, approve: async () => 'rejected' })).is_error, true);
    assert.equal(loadMemory(cwd, root), '');
    const ctx = { cwd, config, approve: async () => 'allowed' as const };
    assert.equal((await execute('update_memory', args, ctx)).is_error, false);
    assert.equal((await execute('update_memory', args, ctx)).is_error, false);
    appendMemory(cwd, 'global', 'Use short replies.', root);
    appendMemory(cwd, 'global', 'Use numbered questions.', root);
    assert.throws(() => appendMemory(cwd, 'project', 'x'.repeat(4096), root), /limit is 4096 bytes/);
    assert.throws(() => appendMemory(cwd, '../escape', 'invalid', root), /scope must be/);
    assert.throws(() => appendMemory(cwd, 'global', 'sk-example123456789012345', root), /secret/);
    assert.deepEqual(JSON.parse(loadMemory(cwd, root)), {
      yash: '- Use short replies.\n- Use numbered questions.', project: '- Use PowerShell for line counts.',
    });
  } finally { rmSync(root, { force: true, recursive: true }); }
});
