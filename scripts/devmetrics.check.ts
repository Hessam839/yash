// Self-check for devmetrics.ts against a throwaway Hermes store: node scripts/devmetrics.check.ts
// Not named *.test.ts on purpose: `node --test` must keep counting only the harness tests.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { exportMetrics, run } from './devmetrics.ts';

const home = mkdtempSync(join(tmpdir(), 'devmetrics-'));
const out = join(home, 'out');
const repo = join(import.meta.dirname, '..');
const db = new DatabaseSync(join(home, 'state.db'));
db.exec(`
  CREATE TABLE sessions(id TEXT PRIMARY KEY, parent_session_id TEXT, source TEXT, model TEXT, billing_provider TEXT, started_at REAL, ended_at REAL,
    end_reason TEXT, api_call_count INT, tool_call_count INT, message_count INT, cwd TEXT, git_repo_root TEXT);
  CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_name TEXT, tool_calls TEXT, timestamp REAL,
    finish_reason TEXT, reasoning TEXT, reasoning_content TEXT);
  CREATE TABLE session_model_usage(session_id TEXT, model TEXT, billing_provider TEXT, billing_base_url TEXT, task TEXT, api_call_count INT,
    input_tokens INT, output_tokens INT, cache_read_tokens INT, cache_write_tokens INT, reasoning_tokens INT, first_seen REAL, last_seen REAL);`);
const session = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, 1700000000, NULL, NULL, 3, 2, 4, ?, NULL)');
session.run('root', null, 'local', 'big', 'p', repo.toUpperCase()); // matched by cwd, whatever the letter case
session.run('child', 'root', 'subagent', 'small', 'p', 'C:\\elsewhere'); // matched through its parent
session.run('other', null, 'local', 'big', 'p', 'C:\\elsewhere'); // another project: never exported
const goal = 'CONTEXT: SECRET-TEXT, after P1.S1.T05\nCARD=P1.S1.T06 KIND=review SECRET-TEXT check src/db.ts';
const message = db.prepare('INSERT INTO messages(session_id, role, content, tool_calls, timestamp, finish_reason, reasoning) VALUES (?, ?, ?, ?, ?, ?, ?)');
message.run('root', 'user', 'SECRET-TEXT plan it', null, 1700000001, null, null);
message.run('root', 'assistant', 'ok', '[{"x":1}]', 1700000002.5, 'tool_calls', 'SECRET-TEXT thinking');
message.run('child', 'user', goal, null, 1700000003, null, null);
message.run('other', 'user', 'SECRET-TEXT', null, 1700000004, null, null);
const usage = db.prepare('INSERT INTO session_model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1700000001, 1700000002)');
usage.run('root', 'big', 'p', 'http://a.invalid', '', 2, 100, 10, 50, 5, 7);
usage.run('root', 'big', 'p', 'http://b.invalid', '', 1, 1, 1, 1, 1, 1); // same model through a second endpoint: summed, not dropped
usage.run('root', 'tiny', 'p', 'http://a.invalid', 'approval', 1, 9, 1, 0, 0, 0);
usage.run('other', 'big', 'p', 'http://a.invalid', '', 9, 999, 9, 9, 9, 9);

const rows = (name: string) => readFileSync(join(out, name), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
exportMetrics(home, out, 'first');
assert.deepEqual(rows('sessions.jsonl').map((s) => [s.id, s.parent, s.card, s.kind, s.started_at]),
  [['child', 'root', 'P1.S1.T06', 'review', '2023-11-14T22:13:20.000Z'], ['root', null, null, null, '2023-11-14T22:13:20.000Z']]);
assert.deepEqual(rows('usage.jsonl').map((u) => [u.session, u.model, u.task, u.api_calls, u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_write_tokens, u.reasoning_tokens]),
  [['root', 'big', 'main', 3, 101, 11, 51, 6, 8], ['root', 'tiny', 'approval', 1, 9, 1, 0, 0, 0]]);
assert.deepEqual(rows('messages.jsonl').map((m) => [m.session, m.role, m.ts, m.chars, m.call_chars, m.reasoning_chars, m.finish]), [
  ['child', 'user', '2023-11-14T22:13:23.000Z', goal.length, 0, 0, null],
  ['root', 'user', '2023-11-14T22:13:21.000Z', 19, 0, 0, null],
  ['root', 'assistant', '2023-11-14T22:13:22.500Z', 2, 9, 20, 'tool_calls']]);
for (const name of ['sessions.jsonl', 'usage.jsonl', 'messages.jsonl', 'snapshots.jsonl']) assert.doesNotMatch(readFileSync(join(out, name), 'utf8'), /SECRET-TEXT|invalid|elsewhere/);

// Hermes prunes the child and the root keeps growing: exported rows survive, changed rows are refreshed.
db.exec("DELETE FROM sessions WHERE id = 'child'; DELETE FROM messages WHERE session_id = 'child'; UPDATE session_model_usage SET input_tokens = 500 WHERE billing_base_url = 'http://b.invalid'");
exportMetrics(home, out);
assert.deepEqual(rows('sessions.jsonl').map((s) => s.id), ['child', 'root']);
assert.equal(rows('messages.jsonl').length, 3);
assert.equal(rows('usage.jsonl')[0].input_tokens, 600);
const snapshots = rows('snapshots.jsonl'); // one per sync; totals come from the merged file, so pruned sessions still count
assert.deepEqual(snapshots.map((s) => [s.label, s.sessions, s.messages, s.reasoning_chars, s.totals['big / main'].input_tokens, s.totals['big / main'].reasoning_tokens]),
  [['first', 2, 3, 20, 101, 8], [null, 2, 3, 20, 600, 8]]);

const code = run('demo', [process.execPath, '-e', "console.log('ℹ tests 3\\nℹ pass 2\\nℹ fail 1'); process.exit(2)"], out);
assert.deepEqual([code, ...['label', 'exit_code', 'tests', 'pass', 'fail'].map((k) => rows('runs.jsonl')[0][k])], [2, 'demo', 2, 3, 2, 1]);
assert.equal(run('missing', ['no-such-program-xyz'], out), 1); // a command that cannot start is recorded, not thrown
assert.match(rows('runs.jsonl')[1].error, /ENOENT/);
console.log('devmetrics check: ok');
