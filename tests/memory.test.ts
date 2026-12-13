import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadMemory } from '../src/memory.ts';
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
