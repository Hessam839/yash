import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAutopilot } from '../src/autopilot.ts';
import { DEFAULTS } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { startSession } from '../src/loop.ts';
import { ScriptedProvider, type ScriptStep } from '../src/provider.ts';
import { T } from '../src/text.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const DONE: ScriptStep = { content: 'STATUS: DONE' };
const write = (path: string, content = path): ScriptStep => ({ tool_calls: [{ name: 'file_system', arguments: { operation: 'write_file', path, content } }] });
const reads = (path: string) => `node -e "require('node:fs').readFileSync('${path}')"`;
const FAIL = 'node -e "process.exit(1)"';

function workspace(plan: unknown) {
  const cwd = mkdtempSync(join(tmpdir(), 'yash-autopilot-'));
  writeFileSync(join(cwd, 'PLAN.json'), typeof plan === 'string' ? plan : JSON.stringify(plan));
  const store = new Store(':memory:');
  const run = (steps: ScriptStep[]) => {
    const provider = new ScriptedProvider(steps);
    const sessionId = startSession(store, provider.model, cwd);
    return runAutopilot({ store, provider, sessionId, cwd, config: { ...DEFAULTS, approval: 'allow' }, approve: async () => 'unavailable' })
      .then((result) => ({ result, provider, events: store.events(sessionId) }));
  };
  const file = () => readFileSync(join(cwd, 'PLAN.json'), 'utf8');
  return { cwd, store, run, file, close: () => { store.close(); rmSync(cwd, { recursive: true, force: true }); } };
}

test('autopilot: done tasks are bypassed, status is saved to PLAN.json, and a rerun builds nothing', async () => {
  const w = workspace({ brief: 'b', notes: 'kept', final_check: reads('b.txt'), tasks: [
    { goal: 'already built', acceptance: 'a', check: FAIL, status: 'done' }, // its failing check proves it never runs
    { goal: 'build b', acceptance: 'a', check: reads('b.txt') }] });
  try {
    const first = await w.run([write('b.txt'), DONE]);
    assert.deepEqual([first.result.reason, first.result.completed_tasks, first.result.total_tasks], ['done', 2, 2]);
    assert.equal(first.provider.requests.length, 2, 'one builder turn, for task 2 only');
    assert.deepEqual(first.events.filter((e) => e.type === 'autopilot/task').map((e) => [e.payload.task, e.payload.status, e.payload.skipped ?? false]),
      [[1, 'done', true], [2, 'started', false], [2, 'done', false]]);
    assert.ok(!first.events.some((e) => e.type === 'autopilot/check' && e.payload.command === FAIL));
    const saved = JSON.parse(w.file());
    assert.deepEqual(saved.tasks.map((t: { status: string }) => t.status), ['done', 'done']);
    assert.equal(saved.notes, 'kept', 'other fields are preserved');
    const end = first.events.at(-1)!;
    assert.equal(end.payload.plan_sha256, sha(w.file()));
    assert.equal(end.payload.plan_status, undefined);
    assert.deepEqual(w.store.planProgress(w.cwd, sha(w.file())), { done: [1, 2], started: [], ended: true, reason: 'done' }, 'found by the bytes the run left');

    const before = w.file();
    const again = await w.run([]);
    assert.deepEqual([again.result.reason, again.result.steps, again.provider.requests.length], ['done', 0, 0]);
    assert.ok(!again.events.some((e) => e.type === 'autopilot/task' && e.payload.status === 'started'));
    assert.equal(again.events.filter((e) => e.type === 'autopilot/check').length, 2, 'only the final check ran');
    assert.equal(w.file(), before, 'nothing to save');
  } finally { w.close(); }
});

test('autopilot: a failed task stays doing; an edit during the run is never overwritten; bad status is invalid', async () => {
  const failing = workspace({ brief: 'b', final_check: 'node --version', tasks: [{ goal: 'g', acceptance: 'a', check: FAIL, status: 'todo' }] });
  try {
    const { result, events } = await failing.run([DONE, DONE]);
    assert.equal(result.reason, 'check_failed');
    assert.equal(JSON.parse(failing.file()).tasks[0].status, 'doing');
    assert.equal(events.at(-1)!.payload.plan_sha256, sha(failing.file()));
  } finally { failing.close(); }

  const edited = workspace({ brief: 'b', final_check: 'node --version', tasks: [{ goal: 'g', acceptance: 'a', check: 'node --version' }] });
  try {
    const mine = JSON.stringify({ brief: 'mine', final_check: 'x', tasks: [] });
    const { result, events } = await edited.run([write('PLAN.json', mine), DONE]);
    assert.equal(result.reason, 'done');
    assert.equal(edited.file(), mine, 'the edit made during the run survives');
    assert.equal(events.at(-1)!.payload.plan_status, 'not saved: PLAN.json changed during the run');
    assert.equal(events.at(-1)!.payload.plan_sha256, sha(JSON.stringify({ brief: 'b', final_check: 'node --version', tasks: [{ goal: 'g', acceptance: 'a', check: 'node --version', status: 'doing' }] }, null, 2) + '\n'),
      'the doing write happened before the edit');
  } finally { edited.close(); }

  for (const bad of ['started', 'DONE', 1, null]) {
    const w = workspace({ brief: 'b', final_check: 'node --version', tasks: [{ goal: 'g', acceptance: 'a', check: 'node --version', status: bad }] });
    try {
      const { result, provider } = await w.run([write('x.txt'), DONE]);
      assert.deepEqual([result.reason, provider.requests.length], ['invalid_plan', 0], String(bad));
    } finally { w.close(); }
  }
});

test('autopilot: a builder turn cut by a provider error gets one continuation turn; a second failure stops with the task doing', async () => {
  const plan = { brief: 'b', final_check: reads('b.txt'), tasks: [{ goal: 'build b', acceptance: 'a', check: reads('b.txt') }] };
  const recovered = workspace(plan);
  try {
    const { result, provider, events } = await recovered.run([{ error: 'HTTP 500: gateway' }, write('b.txt'), DONE]);
    assert.deepEqual([result.reason, result.completed_tasks], ['done', 1]);
    assert.deepEqual(events.filter((e) => e.type === 'autopilot/task').map((e) => e.payload.status), ['started', 'retry', 'done']);
    assert.equal(events.find((e) => e.type === 'autopilot/task' && e.payload.status === 'retry')!.payload.reason, 'provider_error');
    assert.ok(provider.requests[1].at(-1)!.content.endsWith(T.retryPrompt('provider_error')), 'the continuation prompt');
    assert.equal(JSON.parse(recovered.file()).tasks[0].status, 'done');
  } finally { recovered.close(); }

  const failed = workspace(plan);
  try {
    const { result, provider, events } = await failed.run([{ error: 'HTTP 500: gateway' }, { error: 'HTTP 500: again' }, write('b.txt'), DONE]);
    assert.deepEqual([result.reason, result.completed_tasks, provider.requests.length], ['provider_error', 0, 2]);
    assert.equal(events.filter((e) => e.type === 'autopilot/task' && e.payload.status === 'retry').length, 1, 'only one continuation');
    assert.equal(JSON.parse(failed.file()).tasks[0].status, 'doing', 'a rerun resumes this task');
  } finally { failed.close(); }
});
