import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const cwd = mkdtempSync(join(tmpdir(), 'yash-smoke-'));
const config = join(cwd, 'config.json');
const script = join(cwd, 'smoke.json');
const file = join(cwd, 'hello.txt');
const calls = [
  { name: 'file_system', arguments: { operation: 'write_file', path: 'hello.txt', content: 'hello before\n' } },
  { name: 'file_system', arguments: { operation: 'edit_file', path: 'hello.txt', old_text: 'before', new_text: 'after' } },
  { name: 'file_system', arguments: { operation: 'read_file', path: 'hello.txt' } },
  { name: 'file_system', arguments: { operation: 'list_dir', path: '.' } },
  { name: 'run_shell', arguments: { command: 'echo shell-ok' } },
];

function run(status: number, ...args: string[]) {
  const child = spawnSync(process.execPath, [cli, ...args, '--json', '--config', config, '--cwd', cwd],
    { encoding: 'utf8', timeout: 15_000, windowsHide: true });
  if (child.error) throw child.error;
  assert.equal(child.status, status, child.stderr || child.stdout);
  return JSON.parse(child.stdout);
}

try {
  writeFileSync(config, '{}');
  writeFileSync(script, JSON.stringify([{ tool_calls: calls.slice(0, 1) }, { content: 'STATUS: BLOCKED approval' }]));
  const denied = run(2, 'run', 'Try an unapproved write', '--script', script);
  assert.equal(denied.reason, 'blocked');
  assert.equal(run(0, 'metrics', denied.session_id).approvals_denied, 1);
  assert.equal(existsSync(file), false);

  const load = { name: 'load_capabilities', arguments: { capabilities: ['edit_file', 'run_shell'] } };
  writeFileSync(script, JSON.stringify([{ tool_calls: [load] }, { tool_calls: calls }, { content: 'STATUS: DONE' }]));
  const done = run(0, 'run', 'Exercise all workspace tools', '--script', script, '--yes');
  assert.equal(done.reason, 'done');
  assert.equal(readFileSync(file, 'utf8'), 'hello after\n');
  const log = run(0, 'log', done.session_id) as { type: string; payload: { name: string; content: string; is_error: boolean } }[];
  const [disclosure, ...results] = log.filter(({ type }) => type === 'tool/result').map(({ payload }) => payload);
  assert.equal(disclosure.name, load.name);
  assert.equal(disclosure.is_error, false);
  assert.deepEqual(results.map(({ name }) => name), calls.map(({ name }) => name));
  assert.ok(results.every(({ is_error }) => is_error === false), JSON.stringify(results));
  assert.equal(results[2].content, 'hello after\n');
  assert.ok(results[3].content.split('\n').includes('hello.txt'));
  assert.match(results[4].content, /shell-ok/);
  const metrics = run(0, 'metrics', done.session_id);
  assert.equal(metrics.tool_calls, calls.length + 1);
  assert.equal(metrics.tool_errors, 0);
  assert.deepEqual(metrics.end_reasons, { done: 1 });
  console.log('Smoke passed: file_system operations and run_shell, approval denial, SQLite log and metrics.');
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
