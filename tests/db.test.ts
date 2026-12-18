import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/db.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('db: saved conversation excludes telemetry retained by metrics', () => {
  const store = new Store(':memory:');
  try {
    store.createSession('a', 'm', '/w');
    store.append('a', 'turn/start', {});
    store.append('a', 'assistant/message', { content: 'hello', tool_calls: [], usage: { prompt_tokens: 7 } });
    assert.deepEqual(store.conversation('a').map(e => e.payload), [{ content: 'hello', tool_calls: [] }]);
    assert.equal(Reflect.get(sessionMetrics(store, 'a'), 'prompt_tokens'), 7);
  } finally { store.close(); }
});

import { sessionMetrics } from '../src/metrics.ts';

test('db: latest matching plan run, session boundary, and existing index', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'yash-progress-')), 'events.db');
  const store = new Store(path);
  try {
    for (const id of ['old', 'other', 'new', 'elsewhere']) store.createSession(id, 'm', id === 'elsewhere' ? '/elsewhere' : '/w');
    const plan = (id: string, hash = 'hash') => {
      store.append(id, 'autopilot/start', {});
      store.append(id, 'autopilot/plan', { brief: 'b', sha256: hash });
    };
    assert.equal(store.planProgress('/w', 'hash'), undefined);
    plan('old');
    store.append('old', 'autopilot/task', { task: 1, status: 'started' });
    store.append('old', 'autopilot/task', { task: 1, status: 'done' });
    store.append('old', 'autopilot/end', { reason: 'done' });
    assert.deepEqual(store.planProgress('/w', 'hash'), { done: [1], started: [], ended: true, reason: 'done' });
    plan('other', 'different');
    plan('elsewhere');
    assert.deepEqual(store.planProgress('/w', 'hash'), { done: [1], started: [], ended: true, reason: 'done' });
    plan('new');
    store.append('new', 'autopilot/task', { task: 2, status: 'started' });
    for (const task of [0, -1, 1.5, '3', null]) store.append('new', 'autopilot/task', { task, status: 'done' });
    assert.deepEqual(store.planProgress('/w', 'hash'), { done: [], started: [2], ended: false });
    store.append('new', 'autopilot/end', { reason: 'check_failed' });
    assert.deepEqual(store.planProgress('/w', 'hash'), { done: [], started: [2], ended: true, reason: 'check_failed' });
    store.append('new', 'autopilot/start', {});
    store.append('new', 'autopilot/task', { task: 4, status: 'done' });
    store.append('new', 'autopilot/end', { reason: 'done' });
    assert.deepEqual(store.planProgress('/w', 'hash'), { done: [], started: [2], ended: true, reason: 'check_failed' });
    assert.equal(store.planProgress('/w', 'different')?.ended, false);
    assert.equal(store.planProgress('/w', 'missing'), undefined);
  } finally { store.close(); }
  const reopened = new Store(path);
  try {
    assert.deepEqual(reopened.planProgress('/w', 'hash'), { done: [], started: [2], ended: true, reason: 'check_failed' });
    assert.ok(reopened.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='events_type'").get());
  } finally { reopened.close(); }
});

test('db: planProgress also finds a run by the PLAN.json bytes its status writes left', () => {
  const store = new Store(':memory:');
  try {
    store.createSession('a', 'm', '/w');
    store.append('a', 'autopilot/end', { reason: 'invalid_plan', plan_sha256: 'orphan' }); // no plan event before it
    assert.equal(store.planProgress('/w', 'orphan'), undefined);
    store.append('a', 'autopilot/start', {});
    store.append('a', 'autopilot/plan', { sha256: 'before' });
    store.append('a', 'autopilot/task', { task: 1, status: 'done', skipped: true });
    store.append('a', 'autopilot/task', { task: 2, status: 'started' });
    store.append('a', 'autopilot/end', { reason: 'check_failed', plan_sha256: 'after' });
    const expected = { done: [1], started: [2], ended: true, reason: 'check_failed' };
    assert.deepEqual(store.planProgress('/w', 'after'), expected);
    assert.deepEqual(store.planProgress('/w', 'before'), expected);
    assert.equal(store.planProgress('/other', 'after'), undefined);
  } finally { store.close(); }
});

test('db: secrets after a newline and AWS keys are redacted', () => {
  const store = new Store(':memory:');
  try {
    store.createSession('a', 'm', '/w');
    const secrets = ['sk-' + 'x'.repeat(20), 'AKIA' + 'Z'.repeat(16), 'sk-ant-api03-' + 'x'.repeat(24)];
    store.append('a', 'tool/result', { content: 'a\n' + secrets[0], nested: [secrets[1], { token: secrets[2], ok: true, [secrets[1]]: 1 }] });
    assert.deepEqual(store.events('a')[0].payload, {
      content: 'a\n[REDACTED]', nested: ['[REDACTED]', { token: '[REDACTED]', ok: true, '[REDACTED]': 1 }],
    });
  } finally { store.close(); }
});
