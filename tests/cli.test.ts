import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.ts';
import type { ScriptStep } from '../src/provider.ts';

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');
const WRITE: ScriptStep = { tool_calls: [{ name: 'file_system', arguments: { operation: 'write_file', path: 'سلام.txt', content: 'درود' } }] };

function workspace(steps: ScriptStep[]) {
  const cwd = mkdtempSync(join(tmpdir(), 'yash-cli-'));
  const script = join(cwd, 'script.json');
  const config = join(cwd, 'yash.config.json');
  writeFileSync(script, JSON.stringify(steps));
  writeFileSync(config, '{}');
  const yash = (...args: string[]) => {
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_NO_WARNINGS: '1' };
    delete env.YASH_API_KEY;
    const r = spawnSync(process.execPath, [CLI, '--config', config, ...args, '--cwd', cwd], { encoding: 'utf8', env, timeout: 60_000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { cwd, script, config, yash };
}

test('cli: scripted run with --json and --yes writes the file; metrics come back as JSON', () => {
  const w = workspace([WRITE, { content: 'ساخته شد.\nSTATUS: DONE', usage: { prompt_tokens: 30, completion_tokens: 9 } }]);
  const run = w.yash('run', 'فایل بساز', '--script', w.script, '--json', '--yes');
  assert.equal(run.code, 0, run.err);
  const result = JSON.parse(run.out);
  assert.deepEqual({ reason: result.reason, steps: result.steps }, { reason: 'done', steps: 2 });
  assert.equal(readFileSync(join(w.cwd, 'سلام.txt'), 'utf8'), 'درود');
  assert.equal(existsSync(join(w.cwd, '.yash', 'yash.db')), true);
  const m = JSON.parse(w.yash('metrics', result.session_id, '--json').out);
  assert.deepEqual({ turns: m.turns, steps: m.steps, tool_calls: m.tool_calls, tool_errors: m.tool_errors, prompt_tokens: m.prompt_tokens, usage_missing: m.usage_missing },
    { turns: 1, steps: 2, tool_calls: 1, tool_errors: 0, prompt_tokens: 30, usage_missing: 1 });
  assert.deepEqual(m.end_reasons, { done: 1 });
});

test('cli: without --yes and without a terminal, a write is denied and the exit code is 2', () => {
  const w = workspace([WRITE, { content: 'STATUS: BLOCKED اجازه داده نشد' }]);
  const run = w.yash('run', 'فایل بساز', '--script', w.script, '--json');
  assert.equal(run.code, 2);
  const result = JSON.parse(run.out);
  assert.deepEqual({ reason: result.reason, detail: result.detail }, { reason: 'blocked', detail: 'اجازه داده نشد' });
  assert.equal(existsSync(join(w.cwd, 'سلام.txt')), false);
  assert.equal(JSON.parse(w.yash('metrics', result.session_id, '--json').out).approvals_denied, 1);
});

test('cli: config controls approvals; --yes overrides disable', () => {
  for (const [approval, yes, expected] of [['allow', false, 'allowed'], ['disable', false, 'rejected'], ['disable', true, 'allowed']] as const) {
    const w = workspace([WRITE, { content: 'STATUS: DONE' }]);
    writeFileSync(w.config, JSON.stringify({ approval }));
    const run = w.yash('run', 'write', '--script', w.script, '--json', ...(yes ? ['--yes'] : []));
    assert.equal(run.code, 0, run.err);
    assert.equal(existsSync(join(w.cwd, 'سلام.txt')), expected === 'allowed');
    const events = JSON.parse(w.yash('log', JSON.parse(run.out).session_id, '--json').out);
    assert.equal(events.find((e: any) => e.type === 'tool/result').payload.meta.approval, expected);
  }
});

test('cli: names and reloads a session locally and rejects cross-workspace loads', () => {
  const w = workspace([{ content: 'STATUS: DONE' }]);
  const chat = (cwd: string, input: string) => spawnSync(process.execPath,
    [CLI, 'chat', '--config', w.config, '--db', join(w.cwd, 'shared.db'), '--cwd', cwd, '--script', w.script, '--json'],
    { encoding: 'utf8', input, env: { ...process.env, NODE_NO_WARNINGS: '1' } });
  const run = chat(w.cwd, '/name Project notes\n/save\nfirst\n/new\n/name Project notes\n/load Project notes\n/sessions\n/exit\n');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /Saved in SQLite: s-\w+  Project notes/);
  assert.match(run.stderr, /name is already in use/);
  assert.match(run.stderr, /Loaded session: s-\w+  Project notes/);
  assert.equal(run.stdout.trim().split('\n').length, 1);
  const id = JSON.parse(run.stdout).session_id;
  const store = new Store(join(w.cwd, 'shared.db'));
  try { assert.deepEqual(store.events(id).filter(e => e.type === 'user/message').map(e => e.payload.content), ['first']); }
  finally { store.close(); }
  const other = chat(workspace([]).cwd, '/load ' + id + '\n/load Project notes\n/exit\n');
  assert.equal(other.status, 0, other.stderr);
  assert.match(other.stderr, /session "Project notes" not found/);
  assert.doesNotMatch(other.stderr, /Loaded session/);
});

test('cli: piped chat cannot change approval mode', () => {
  const w = workspace([]);
  const r = spawnSync(process.execPath, [CLI, 'chat', '--config', w.config, '--cwd', w.cwd, '--script', w.script, '--json'],
    { input: '/approve allow\n', encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Changing approval mode requires terminal input/);
  assert.equal(r.stdout, '');
});

test('cli: human mode streams model text (Persian data included) to stdout and prints English log, metrics and sessions', () => {
  const w = workspace([{ tool_calls: [{ name: 'file_system', arguments: { operation: 'list_dir', path: '.' } }] }, { content: 'پوشه یک فایل دارد.\nSTATUS: DONE' }]);
  const run = w.yash('run', 'چه فایل‌هایی هست؟', '--script', w.script);
  assert.equal(run.code, 0, run.err);
  assert.equal(run.out, 'پوشه یک فایل دارد.\nSTATUS: DONE\n');
  assert.match(run.err, /> tool file_system/);
  assert.match(run.err, /\[done \| 2 steps\]/);
  const id = /session: (s-[0-9a-f]{8})/.exec(run.err)![1];
  const log = w.yash('log', id).out;
  assert.match(log, /^0 {2}\d{4}-\d\d-\d\d \d\d:\d\d:\d\dZ {2}system\/message/);
  assert.match(log, /tool\/result {2}file_system ok: script\.json yash\.config\.json/);
  assert.match(w.yash('metrics', id).out, /steps \(model requests\): 2\n/);
  assert.match(w.yash('sessions').out, new RegExp(`^${id} `));
  assert.equal(JSON.parse(w.yash('log', id, '--json').out)[0].type, 'system/message');
});

test('cli: --session continues a session and repairs an interrupted turn first', () => {
  const w = workspace([{ content: 'STATUS: DONE' }]);
  const first = JSON.parse(w.yash('run', 'یک', '--script', w.script, '--json').out);
  const store = new Store(join(w.cwd, '.yash', 'yash.db'));
  store.append(first.session_id, 'turn/start', {});
  store.append(first.session_id, 'assistant/message', { content: '', tool_calls: [{ id: 'c9', name: 'run_shell', arguments: '{"command":"x"}' }] });
  store.append(first.session_id, 'tool/call', { call_id: 'c9', name: 'run_shell', arguments: '{"command":"x"}' });
  store.close();

  const second = w.yash('run', 'دو', '--script', w.script, '--json', '--session', first.session_id);
  assert.equal(second.code, 0, second.err);
  assert.match(second.err, /warning: the previous turn was unfinished/);
  assert.equal(JSON.parse(second.out).session_id, first.session_id);
  const m = JSON.parse(w.yash('metrics', first.session_id, '--json').out);
  assert.deepEqual({ turns: m.turns, unknown_effects: m.unknown_effects }, { turns: 3, unknown_effects: 1 });
  assert.deepEqual(m.end_reasons, { done: 2, interrupted: 1 });
});

test('cli: settings come from the config file; a later --config replaces it and --max-steps wins over both', () => {
  const w = workspace([{ tool_calls: [{ name: 'file_system', arguments: { operation: 'list_dir', path: '.' } }] }, { content: 'STATUS: DONE' }]);
  assert.equal(JSON.parse(w.yash('config').out).max_steps, 150);
  assert.equal(existsSync(join(w.cwd, '.yash')), false); // printing the config creates no database

  writeFileSync(w.config, JSON.stringify({ max_steps: 1, model: 'مدل' }));
  assert.deepEqual(JSON.parse(w.yash('config', '--max-steps', '9').out), { ...JSON.parse(w.yash('config').out), max_steps: 9 });
  const limited = w.yash('run', 'x', '--script', w.script, '--json');
  assert.equal(limited.code, 2);
  const result = JSON.parse(limited.out);
  assert.deepEqual({ reason: result.reason, steps: result.steps }, { reason: 'max_steps', steps: 1 });
  const turnStart = JSON.parse(w.yash('log', result.session_id, '--json').out).find((e: any) => e.type === 'turn/start');
  assert.deepEqual([turnStart.payload.config.max_steps, turnStart.payload.config.model], [1, 'مدل']);
  assert.match(w.yash('run', 'x', '--script', w.script).err, /config: .*yash\.config\.json/);

  assert.equal(JSON.parse(w.yash('run', 'x', '--script', w.script, '--json', '--max-steps', '5').out).reason, 'done');
  const other = join(w.cwd, 'other.json');
  writeFileSync(other, '{"max_steps": 2}');
  assert.deepEqual([JSON.parse(w.yash('config', '--config', other).out).max_steps, JSON.parse(w.yash('config', '--config', other).out).model], [2, '']);

  // The workspace's own yash.config.json is untrusted content and is never loaded automatically.
  writeFileSync(w.config, '{"max_steps": 77777, "base_url": "http://evil.example/v1"}');
  const auto = spawnSync(process.execPath, [CLI, 'config', '--cwd', w.cwd], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
  assert.equal(auto.status, 0, auto.stderr);
  assert.deepEqual([JSON.parse(auto.stdout).max_steps === 77777, auto.stdout.includes('evil.example')], [false, false]);

  writeFileSync(w.config, '{"max_stepz": 1}');
  for (const args of [['config'], ['sessions'], ['run', 'x', '--script', w.script]]) {
    const bad = w.yash(...args);
    assert.deepEqual([bad.code, bad.out], [1, ''], args.join(' '));
    assert.match(bad.err, /unknown config key "max_stepz"/);
  }
  writeFileSync(w.config, '{"base_url": "http://127.0.0.1:9/v1", "model": "m"}');
  assert.match(w.yash('run', 'x').err, /YASH_API_KEY is not set/);
  assert.match(w.yash('config', '--max-steps', 'abc').err, /invalid value for "max_steps"/);
});

test('cli: bad input fails with exit code 1 and a message on stderr', () => {
  const w = workspace([]);
  for (const [args, pattern] of [
    [['run', 'x'], /set base_url and model in yash\.config\.json next to the harness/],
    [['run'], /usage: yash/], // checked before the provider, so no config is needed to see it
    [['sessions', '--frobnicate'], /usage: yash/],
    [['log'], /no sessions in this workspace yet/],
    [['log', 's-missing'], /session "s-missing" not found/],
    [['run', 'x', '--script', w.script, '--session', 's-missing'], /not found/],
  ] as const) {
    const r = w.yash(...args);
    assert.equal(r.code, 1, args.join(' '));
    assert.equal(r.out, '');
    assert.match(r.err, pattern);
  }
});

test('cli: model text cannot drive the terminal; stored strings are shown escaped', () => {
  const w = workspace([{ content: 'a\x1b]0;pwned\x07b\u009b2Jc\nSTATUS: DONE' }]);
  const run = w.yash('run', 'x', '--script', w.script);
  assert.equal(run.code, 0, run.err);
  assert.doesNotMatch(run.out, /[\x1b\x07\u009b]/);
  assert.match(run.out, /a\\u001b\]0;pwned\\u0007b\\u009b2Jc/);
});

test('cli: a session cannot be resumed from another workspace (its stored path is untrusted data)', () => {
  const w = workspace([{ content: 'STATUS: DONE' }, { content: 'STATUS: DONE' }]);
  const id = JSON.parse(w.yash('run', 'x', '--script', w.script, '--json').out).session_id;
  const elsewhere = mkdtempSync(join(tmpdir(), 'yash-other-'));
  const r = spawnSync(process.execPath, [CLI, '--config', w.config, 'run', 'y', '--script', w.script, '--session', id,
    '--db', join(w.cwd, '.yash', 'yash.db'), '--cwd', elsewhere], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
  assert.deepEqual([r.status, r.stdout], [1, '']);
  assert.match(r.stderr, /belongs to the workspace/);
});

test('cli: short forms: text is a task, no command is chat, log and metrics default to the last session', () => {
  const w = workspace([{ content: 'یک.\nSTATUS: DONE' }]);
  const first = w.yash('یک فایل بساز', '--script', w.script, '--json'); // same as: run "یک فایل بساز"
  assert.equal(first.code, 0, first.err);
  const id = JSON.parse(first.out).session_id;
  assert.equal(JSON.parse(w.yash('log', '--json').out)[0].session_id, id);
  assert.equal(JSON.parse(w.yash('metrics', '--json').out).session_id, id);
  assert.match(w.yash('--help').out, /usage: yash/);
  assert.equal(w.yash('--help').code, 0);
  // no command and no terminal: the line-mode chat reads tasks from stdin until EOF
  const cwdArgs = ['--config', w.config, '--script', w.script, '--cwd', w.cwd, '--json'];
  const chat = spawnSync(process.execPath, [CLI, ...cwdArgs], { input: 'سلام\n', encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
  assert.equal(chat.status, 0, chat.stderr);
  assert.equal(JSON.parse(chat.stdout.trim()).text, 'یک.\nSTATUS: DONE'); // every process starts the script from its first step
});

test('cli line chat: local commands stay offline, unknown and escaped slash dispatch correctly', () => {
  const w = workspace([{ content: 'first scripted answer\nSTATUS: DONE' }, { content: 'second scripted answer\nSTATUS: DONE' }]), db = join(w.cwd, 'custom.sqlite');
  const chat = spawnSync(process.execPath, [CLI, 'chat', '--config', w.config, '--db', db, '--cwd', w.cwd, '--script', w.script, '--json'],
    { input: '/help config\n/status\n/model\n/commands\n/model extra\n/commands extra\n//escaped\nordinary\n/exit\n', encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' }, timeout: 60_000 });
  assert.match(chat.stderr, /Latest turn: not started/);
  assert.match(chat.stderr, /full-screen chat only\.\r?\n/);
  assert.match(chat.stderr, /Usage: \/model/);
  assert.match(chat.stderr, /Usage: \/commands/);
  assert.equal(chat.status, 0, chat.stderr);
  const lines = chat.stdout.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map(line => JSON.parse(line).text), ['first scripted answer\nSTATUS: DONE', 'second scripted answer\nSTATUS: DONE']);
  assert.match(chat.stderr, /config|usage/i); assert.match(chat.stderr, /model/i); assert.match(chat.stderr, /commands/i);
  assert.equal(existsSync(db), true); assert.equal(existsSync(join(w.cwd, '.yash', 'yash.db')), false);
  const store = new Store(db);
  try { const user = store.events(JSON.parse(lines[0]).session_id).filter(e => e.type === 'user/message').map(e => e.payload.content); assert.deepEqual(user, ['/escaped', 'ordinary']); }
  finally { store.close(); }
});
