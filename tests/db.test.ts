import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/db.ts';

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
