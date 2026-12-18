import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type SpawnOptions } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { loadConfig } from '../src/config.ts';
import { Store } from '../src/db.ts';
import type { ScriptStep } from '../src/provider.ts';
import { T } from '../src/text.ts';

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');
const WRITE: ScriptStep = { tool_calls: [{ name: 'file_system', arguments: { operation: 'write_file', path: 'سلام.txt', content: 'درود' } }] };

// Async spawnSync stand-in: tests await CLI subprocesses so several tests can run at once.
function exec(command: string, args: string[], { input, timeout = 60_000, ...options }: SpawnOptions & { input?: string; encoding?: string } = {}) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((done, fail) => {
    const child = spawn(command, args, { ...options, timeout, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout!.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr!.setEncoding('utf8').on('data', (d) => (stderr += d));
    child.stdin!.on('error', () => {}).end(input ?? '');
    child.on('error', fail).on('close', (status) => done({ status, stdout, stderr }));
  });
}

function workspace(steps: ScriptStep[]) {
  const cwd = mkdtempSync(join(tmpdir(), 'yash-cli-'));
  const script = join(cwd, 'script.json');
  const config = join(cwd, 'yash.config.json');
  writeFileSync(script, JSON.stringify(steps));
  writeFileSync(config, '{}');
  const yash = async (...args: string[]) => {
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_NO_WARNINGS: '1' };
    delete env.YASH_API_KEY;
    const r = (await exec(process.execPath, [CLI, '--config', config, ...args, '--cwd', cwd], { encoding: 'utf8', env, timeout: 60_000 }));
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { cwd, script, config, yash };
}

// ponytail: serial. Parallel CLI subprocesses oversubscribed a loaded Windows host (3-4x slower each, no net gain). Raise concurrency on idle CI if needed.
describe('cli', () => {
  test('cli: scripted run with --json and --yes writes the file; metrics come back as JSON', async () => {
    const w = workspace([WRITE, { content: 'ساخته شد.\nSTATUS: DONE', usage: { prompt_tokens: 30, completion_tokens: 9 } }]);
    const run = (await w.yash('run', 'فایل بساز', '--script', w.script, '--json', '--yes'));
    assert.equal(run.code, 0, run.err);
    const result = JSON.parse(run.out);
    assert.deepEqual({ reason: result.reason, steps: result.steps }, { reason: 'done', steps: 2 });
    assert.equal(readFileSync(join(w.cwd, 'سلام.txt'), 'utf8'), 'درود');
    assert.equal(existsSync(join(w.cwd, '.yash', 'yash.db')), true);
    const m = JSON.parse((await w.yash('metrics', result.session_id, '--json')).out);
    assert.deepEqual({ turns: m.turns, steps: m.steps, tool_calls: m.tool_calls, tool_errors: m.tool_errors, prompt_tokens: m.prompt_tokens, usage_missing: m.usage_missing },
      { turns: 1, steps: 2, tool_calls: 1, tool_errors: 0, prompt_tokens: 30, usage_missing: 1 });
    assert.deepEqual(m.end_reasons, { done: 1 });
  });

  test('cli: line mode prints a visualize chart to stdout; --json does not', async () => {
    const steps: ScriptStep[] = [
      { tool_calls: [{ name: 'visualize', arguments: { kind: 'table', columns: ['fruit', 'qty'], rows: [['apple', 3]] } }] },
      { content: 'done\nSTATUS: DONE' },
    ];
    const w = workspace(steps);
    const run = await w.yash('run', 'chart', '--script', w.script);
    assert.equal(run.code, 0, run.err);
    assert.ok(run.out.includes('╭───────┬─────╮\n│ fruit │ qty │\n├───────┼─────┤\n│ apple │   3 │\n╰───────┴─────╯\n'), run.out);
    assert.ok(!run.err.includes('│ fruit'), 'the chart goes to stdout only');
    const json = await workspace(steps).yash('run', 'chart', '--script', w.script, '--json');
    assert.equal(json.code, 0, json.err);
    assert.equal(JSON.parse(json.out).reason, 'done');
    assert.ok(!json.out.includes('╭') && !json.err.includes('╭'));
  });

  test('cli: a cut-off reply is retried with a notice on stderr; --json prints no notice', async () => {
    const steps: ScriptStep[] = [{ content: 'half', finish_reason: 'incomplete' }, { content: 'whole\nSTATUS: DONE' }];
    const w = workspace(steps);
    const run = await w.yash('run', 'task', '--script', w.script);
    assert.equal(run.code, 0, run.err);
    assert.ok(run.err.includes('Reply was cut off (incomplete); retrying 2/3'), run.err);
    assert.ok(run.out.includes('whole'));
    const json = await workspace(steps).yash('run', 'task', '--script', w.script, '--json');
    assert.equal(json.code, 0, json.err);
    assert.equal(JSON.parse(json.out).reason, 'done');
    assert.ok(!json.err.includes('Reply was cut off'), json.err);
  });

  test('cli: autopilot saves a read-only plan, verifies in order, and stops on a failed check', async () => {
    const done = { content: 'STATUS: DONE' };
    const write = (path: string): ScriptStep => ({ tool_calls: [{ name: 'file_system', arguments: { operation: 'write_file', path, content: path } }] });
    const check = (path: string) => `node -e "const fs=require('node:fs'); if(fs.readFileSync('${path}','utf8')!=='${path}') process.exit(1)"`;
    const tasks = ['first.txt', 'second.txt', 'third.txt'].map(path => ({ goal: path, acceptance: 'Expected file contents', check: check(path) }));
    const final_check = tasks.map(task => task.check).join(' && ');
    const plan = { content: `${JSON.stringify({ brief: 'Local only', tasks, final_check })}\nSTATUS: DONE` };
    for (const outcome of ['done', 'task_failed', 'final_failed']) {
      const pass = outcome !== 'task_failed';
      const w = workspace([write('planner.txt'), outcome === 'final_failed'
        ? { content: `${JSON.stringify({ brief: 'Local only', tasks, final_check: check('missing.txt') })}\nSTATUS: DONE` } : plan, write('first.txt'), done,
        ...(pass ? [done, write('second.txt'), done, write('third.txt'), done] : [done, done, write('third.txt'), done])]);
      const run = (await w.yash('run', 'Build app', '--autopilot', '--yes', '--json', '--script', w.script));
      assert.equal(run.code, outcome === 'done' ? 0 : 2, run.err);
      const result = JSON.parse(run.out);
      assert.deepEqual([result.reason, result.completed_tasks, result.total_tasks], [outcome === 'done' ? 'done' : 'check_failed', pass ? 3 : 1, 3]);
      assert.match(result.text, outcome === 'done' ? /STATUS: DONE$/ : /^STATUS: BLOCKED/);
      assert.equal(existsSync(join(w.cwd, 'planner.txt')), false);
      assert.equal(existsSync(join(w.cwd, 'third.txt')), pass);
      const store = new Store(join(w.cwd, '.yash', 'yash.db'));
      try {
        const events = store.events(result.session_id);
        assert.deepEqual(events.filter(e => e.type === 'autopilot/plan').map(e => e.payload.tasks), [tasks]);
        assert.equal(Object.hasOwn(events.find(e => e.type === 'autopilot/plan')!.payload, 'sha256'), false, 'idea-generated plans have no file hash');
        assert.deepEqual(events.filter(e => e.type === 'autopilot/task' || e.type === 'autopilot/check').map(e => [e.payload.task, e.payload.status]), [
          [1, 'started'], [1, 'started'], [1, 'passed'], [1, 'done'], [2, 'started'], [2, 'started'],
          [2, 'failed'], [2, 'started'],
          ...(pass ? [[2, 'passed'], [2, 'done'], [3, 'started'], [3, 'started'], [3, 'passed'], [3, 'done'], [null, 'started'], [null, outcome === 'done' ? 'passed' : 'failed']]
            : [[2, 'failed']]),
        ]);
        assert.ok(events.findIndex(e => e.type === 'autopilot/plan') < events.findIndex(e => e.type === 'tool/call'));
        assert.equal(events.at(-1)?.type, 'autopilot/end');
      } finally { store.close(); }
    }
    const w = workspace([plan, write('first.txt'), done]);
    assert.equal((await w.yash('run', 'Build app', '--autopilot', '--script', w.script)).code, 1);
    const limited = (await w.yash('run', 'Build app', '--autopilot', '--yes', '--script', w.script, '--max-steps', '2', '--json'));
    assert.equal(JSON.parse(limited.out).reason, 'max_steps');
    assert.equal(existsSync(join(w.cwd, 'first.txt')), false);
    for (const [step, reason] of [[done, 'invalid_plan'], [{ tool_calls: [{ name: 'ask_user', arguments: { question: 'Choose storage?', options: ['File', 'DB'] } }] }, 'blocked']] as const) {
      const invalid = workspace([step as ScriptStep, write('first.txt')]);
      const run = (await invalid.yash('run', 'Build app', '--autopilot', '--yes', '--json', '--script', invalid.script));
      assert.equal(run.code, 2, run.err);
      assert.equal(JSON.parse(run.out).reason, reason);
      assert.equal(existsSync(join(invalid.cwd, 'first.txt')), false);
    }
  });

  test('cli: saved-plan Autopilot stops without a model request when PLAN.json is missing or invalid', async () => {
    const w = workspace([WRITE]);
    for (const invalid of [false, true]) {
      if (invalid) writeFileSync(join(w.cwd, 'PLAN.json'), '{}');
      const run = (await w.yash('run', '--autopilot', '--yes', '--json', '--script', w.script));
      assert.equal(run.code, 2, run.err);
      const { reason, steps } = JSON.parse(run.out);
      assert.deepEqual([reason, steps], ['invalid_plan', 0]);
      assert.equal(existsSync(join(w.cwd, 'سلام.txt')), false);
    }
  });

  test('cli: --plan-sha256 binds a saved-plan run to the exact PLAN.json bytes', async () => {
    const bytes = JSON.stringify({ brief: 'b', tasks: [{ goal: 'g', acceptance: 'a', check: 'node --version' }], final_check: 'node --version' }) + '\n';
    const sha = createHash('sha256').update(bytes).digest('hex');
    const w = workspace([WRITE, { content: 'Built.\nSTATUS: DONE' }]);
    writeFileSync(join(w.cwd, 'PLAN.json'), bytes);
    const args = ['run', '--autopilot', '--yes', '--json', '--script', w.script];
    for (const bad of [sha.slice(1), sha + '0', 'xyz', '']) assert.equal((await w.yash(...args, '--plan-sha256', bad)).code, 1, bad);
    assert.equal((await w.yash(...args, '--plan-sha256', sha, '--session', 'x')).code, 1);
    assert.equal((await w.yash('run', 'Build app', '--autopilot', '--yes', '--json', '--script', w.script, '--plan-sha256', sha)).code, 1, 'idea');
    assert.equal((await w.yash('run', 'task', '--yes', '--script', w.script, '--plan-sha256', sha)).code, 1, 'no autopilot');
    const mismatch = (await w.yash(...args, '--plan-sha256', '0'.repeat(64)));
    assert.equal(mismatch.code, 2, mismatch.err);
    assert.deepEqual([JSON.parse(mismatch.out).reason, JSON.parse(mismatch.out).steps], ['invalid_plan', 0]);
    assert.equal(existsSync(join(w.cwd, 'سلام.txt')), false);
    const ok = (await w.yash(...args, '--plan-sha256', sha.toUpperCase()));
    assert.equal(ok.code, 0, ok.err);
    assert.equal(JSON.parse(ok.out).reason, 'done');
    assert.equal(existsSync(join(w.cwd, 'سلام.txt')), true, 'matching hash proceeds to build');
    const stored = new Store(join(w.cwd, '.yash', 'yash.db'));
    try {
      const event = stored.events(JSON.parse(ok.out).session_id).find(e => e.type === 'autopilot/plan')!;
      assert.equal(event.payload.sha256, sha, 'the hash of the bytes the run started from');
      assert.deepEqual(stored.planProgress(w.cwd, sha), { done: [1], started: [], ended: true, reason: 'done' });
      assert.equal(JSON.parse(readFileSync(join(w.cwd, 'PLAN.json'), 'utf8')).tasks[0].status, 'done', 'status saved to PLAN.json');
    } finally { stored.close(); }
    const bare = workspace([WRITE, { content: 'Built.\nSTATUS: DONE' }]);
    writeFileSync(join(bare.cwd, 'PLAN.json'), bytes);
    const bareResult = JSON.parse((await bare.yash(...args.slice(0, 5), bare.script)).out);
    assert.ok(bareResult.steps > 0, 'bare --yes still runs');
    const bareStore = new Store(join(bare.cwd, '.yash', 'yash.db'));
    try { assert.equal(bareStore.events(bareResult.session_id).find(e => e.type === 'autopilot/plan')?.payload.sha256, sha); }
    finally { bareStore.close(); }
  });

  test('cli: without --yes and without a terminal, a write is denied and the exit code is 2', async () => {
    const w = workspace([WRITE, { content: 'STATUS: BLOCKED اجازه داده نشد' }]);
    const run = (await w.yash('run', 'فایل بساز', '--script', w.script, '--json'));
    assert.equal(run.code, 2);
    const result = JSON.parse(run.out);
    assert.deepEqual({ reason: result.reason, detail: result.detail }, { reason: 'blocked', detail: 'اجازه داده نشد' });
    assert.equal(existsSync(join(w.cwd, 'سلام.txt')), false);
    assert.equal(JSON.parse((await w.yash('metrics', result.session_id, '--json')).out).approvals_denied, 1);
  });

  test('cli: config controls approvals; --yes overrides disable', async () => {
    for (const [approval, yes, expected] of [['allow', false, 'allowed'], ['disable', false, 'rejected'], ['disable', true, 'allowed']] as const) {
      const w = workspace([WRITE, { content: 'STATUS: DONE' }]);
      writeFileSync(w.config, JSON.stringify({ approval }));
      const run = (await w.yash('run', 'write', '--script', w.script, '--json', ...(yes ? ['--yes'] : [])));
      assert.equal(run.code, 0, run.err);
      assert.equal(existsSync(join(w.cwd, 'سلام.txt')), expected === 'allowed');
      const events = JSON.parse((await w.yash('log', JSON.parse(run.out).session_id, '--json')).out);
      assert.equal(events.find((e: any) => e.type === 'tool/result').payload.meta.approval, expected);
    }
  });

  test('cli: names and reloads a session locally and rejects cross-workspace loads', async () => {
    const w = workspace([{ content: 'STATUS: DONE' }]);
    const chat = async (cwd: string, input: string) => (await exec(process.execPath,
      [CLI, 'chat', '--config', w.config, '--db', join(w.cwd, 'shared.db'), '--cwd', cwd, '--script', w.script, '--json'],
      { encoding: 'utf8', input, env: { ...process.env, NODE_NO_WARNINGS: '1' } }));
    const run = (await chat(w.cwd, '/name Project notes\n/save\nfirst\n/new\n/name Project notes\n/load Project notes\n/sessions\n/exit\n'));
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /Saved in SQLite: s-\w+  Project notes/);
    assert.match(run.stderr, /name is already in use/);
    assert.match(run.stderr, /Loaded session: s-\w+  Project notes/);
    assert.equal(run.stdout.trim().split('\n').length, 1);
    const id = JSON.parse(run.stdout).session_id;
    const store = new Store(join(w.cwd, 'shared.db'));
    try { assert.deepEqual(store.events(id).filter(e => e.type === 'user/message').map(e => e.payload.content), ['first']); }
    finally { store.close(); }
    const other = (await chat(workspace([]).cwd, '/load ' + id + '\n/load Project notes\n/exit\n'));
    assert.equal(other.status, 0, other.stderr);
    assert.match(other.stderr, /session "Project notes" not found/);
    assert.doesNotMatch(other.stderr, /Loaded session/);
  });

  test('cli: /retry continues an interrupted turn after /load with the earlier tool results; a finished turn has nothing to retry', async () => {
    const w = workspace([
      { tool_calls: [{ name: 'file_system', arguments: { operation: 'read_file', path: 'a.txt' } }] },
      { error: 'HTTP 500: gateway' },
      { content: 'continued\nSTATUS: DONE' },
    ]);
    writeFileSync(join(w.cwd, 'a.txt'), 'note-in-file');
    const db = join(w.cwd, 'retry.db');
    const run = (await exec(process.execPath, [CLI, 'chat', '--config', w.config, '--db', db, '--cwd', w.cwd, '--script', w.script, '--json'],
      { input: '/name job\nhello\n/new\n/retry\n/load job\n/retry\n/retry\n/exit\n', encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' }, timeout: 60_000 }));
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr.split(T.nothingToRetry).length - 1, 2, 'the new session and the finished turn have nothing to retry');
    const results = run.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(results.map((r) => r.reason), ['provider_error', 'done'], 'exactly one retried turn');
    const store = new Store(db);
    try {
      const events = store.events(results[1].session_id);
      const prompts = events.filter((e) => e.type === 'user/message').map((e) => e.payload.content);
      assert.deepEqual(prompts, ['hello', T.retryPrompt('provider_error')]);
      // The retried request is rebuilt from the log, so the earlier tool call and result are part of it.
      assert.ok(events.some((e) => e.type === 'tool/result' && e.payload.content.includes('note-in-file')));
      const header = events.slice(events.findLastIndex((e) => e.type === 'turn/start')).find((e) => e.type === 'request/header')!.payload;
      assert.ok(header.context.source_estimates.tool > 0, 'tool result in the retried request');
      assert.equal(header.message_count, 5, 'system, hello, assistant tool call, tool result, retry prompt');
      assert.equal(results[0].session_id, results[1].session_id);
    } finally { store.close(); }
  });

  test('cli: piped chat cannot change approval mode', async () => {
    const w = workspace([]);
    const r = (await exec(process.execPath, [CLI, 'chat', '--config', w.config, '--cwd', w.cwd, '--script', w.script, '--json'],
      { input: '/approve allow\n', encoding: 'utf8', timeout: 60_000 }));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /Changing approval mode requires terminal input/);
    assert.equal(r.stdout, '');
  });

  test('cli: human mode streams model text (Persian data included) to stdout and prints English log, metrics and sessions', async () => {
    const w = workspace([{ tool_calls: [{ name: 'file_system', arguments: { operation: 'list_dir', path: '.' } }] }, { content: 'پوشه یک فایل دارد.\nSTATUS: DONE' }]);
    const run = (await w.yash('run', 'چه فایل‌هایی هست؟', '--script', w.script));
    assert.equal(run.code, 0, run.err);
    assert.equal(run.out, 'پوشه یک فایل دارد.\nSTATUS: DONE\n');
    assert.match(run.err, /> tool file_system/);
    assert.match(run.err, /\[done \| 2 steps\]/);
    const id = /session: (s-[0-9a-f]{8})/.exec(run.err)![1];
    const log = (await w.yash('log', id)).out;
    assert.match(log, /^0 {2}\d{4}-\d\d-\d\d \d\d:\d\d:\d\dZ {2}system\/message/);
    assert.match(log, /tool\/result {2}file_system ok: script\.json yash\.config\.json/);
    assert.match((await w.yash('metrics', id)).out, /steps \(model requests\): 2\n/);
    assert.match((await w.yash('sessions')).out, new RegExp(`^${id} `));
    assert.equal(JSON.parse((await w.yash('log', id, '--json')).out)[0].type, 'system/message');
  });

  test('cli: --session continues a session and repairs an interrupted turn first', async () => {
    const w = workspace([{ content: 'STATUS: DONE' }]);
    const first = JSON.parse((await w.yash('run', 'یک', '--script', w.script, '--json')).out);
    const store = new Store(join(w.cwd, '.yash', 'yash.db'));
    store.append(first.session_id, 'turn/start', {});
    store.append(first.session_id, 'assistant/message', { content: '', tool_calls: [{ id: 'c9', name: 'run_shell', arguments: '{"command":"x"}' }] });
    store.append(first.session_id, 'tool/call', { call_id: 'c9', name: 'run_shell', arguments: '{"command":"x"}' });
    store.close();

    const second = (await w.yash('run', 'دو', '--script', w.script, '--json', '--session', first.session_id));
    assert.equal(second.code, 0, second.err);
    assert.match(second.err, /warning: the previous turn was unfinished/);
    assert.equal(JSON.parse(second.out).session_id, first.session_id);
    const m = JSON.parse((await w.yash('metrics', first.session_id, '--json')).out);
    assert.deepEqual({ turns: m.turns, unknown_effects: m.unknown_effects }, { turns: 3, unknown_effects: 1 });
    assert.deepEqual(m.end_reasons, { done: 2, interrupted: 1 });
  });

  test('cli: settings come from the config file; a later --config replaces it and --max-steps wins over both', async () => {
    const w = workspace([{ tool_calls: [{ name: 'file_system', arguments: { operation: 'list_dir', path: '.' } }] }, { content: 'STATUS: DONE' }]);
    assert.equal(JSON.parse((await w.yash('config')).out).max_steps, 150);
    assert.equal(existsSync(join(w.cwd, '.yash')), false); // printing the config creates no database

    writeFileSync(w.config, JSON.stringify({ max_steps: 1, model: 'مدل' }));
    assert.deepEqual(JSON.parse((await w.yash('config', '--max-steps', '9')).out), { ...JSON.parse((await w.yash('config')).out), max_steps: 9 });
    const limited = (await w.yash('run', 'x', '--script', w.script, '--json'));
    assert.equal(limited.code, 2);
    const result = JSON.parse(limited.out);
    assert.deepEqual({ reason: result.reason, steps: result.steps }, { reason: 'max_steps', steps: 1 });
    const turnStart = JSON.parse((await w.yash('log', result.session_id, '--json')).out).find((e: any) => e.type === 'turn/start');
    assert.deepEqual([turnStart.payload.config.max_steps, turnStart.payload.config.model], [1, 'مدل']);
    assert.match((await w.yash('run', 'x', '--script', w.script)).err, /config: .*yash\.config\.json/);

    assert.equal(JSON.parse((await w.yash('run', 'x', '--script', w.script, '--json', '--max-steps', '5')).out).reason, 'done');
    const other = join(w.cwd, 'other.json');
    writeFileSync(other, '{"max_steps": 2}');
    assert.deepEqual([JSON.parse((await w.yash('config', '--config', other)).out).max_steps, JSON.parse((await w.yash('config', '--config', other)).out).model], [2, '']);

    // The workspace's own yash.config.json is untrusted content and is never loaded automatically.
    writeFileSync(w.config, '{"max_steps": 77777, "base_url": "http://evil.example/v1"}');
    const auto = (await exec(process.execPath, [CLI, 'config', '--cwd', w.cwd], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } }));
    assert.equal(auto.status, 0, auto.stderr);
    assert.deepEqual([JSON.parse(auto.stdout).max_steps === 77777, auto.stdout.includes('evil.example')], [false, false]);

    writeFileSync(w.config, '{"max_stepz": 1}');
    for (const args of [['config'], ['sessions'], ['run', 'x', '--script', w.script]]) {
      const bad = (await w.yash(...args));
      assert.deepEqual([bad.code, bad.out], [1, ''], args.join(' '));
      assert.match(bad.err, /unknown config key "max_stepz"/);
    }
    writeFileSync(w.config, '{"base_url": "http://127.0.0.1:9/v1", "model": "m"}');
    assert.match((await w.yash('run', 'x')).err, /YASH_API_KEY is not set.*yash keys set YASH_API_KEY/);
    assert.match((await w.yash('config', '--max-steps', 'abc')).err, /invalid value for "max_steps"/);
  });

  test('cli: bad input fails with exit code 1 and a message on stderr', async () => {
    const w = workspace([]);
    for (const [args, pattern] of [
      [['run', 'x'], /set base_url and model in yash\.config\.json next to the harness/],
      [['run'], /usage: yash/], // checked before the provider, so no config is needed to see it
      [['sessions', '--frobnicate'], /usage: yash/],
      [['log'], /no sessions in this workspace yet/],
      [['log', 's-missing'], /session "s-missing" not found/],
      [['run', 'x', '--script', w.script, '--session', 's-missing'], /not found/],
    ] as const) {
      const r = (await w.yash(...args));
      assert.equal(r.code, 1, args.join(' '));
      assert.equal(r.out, '');
      assert.match(r.err, pattern);
    }
  });

  test('cli: model text cannot drive the terminal; stored strings are shown escaped', async () => {
    const w = workspace([{ content: 'a\x1b]0;pwned\x07b\u009b2Jc\nSTATUS: DONE' }]);
    const run = (await w.yash('run', 'x', '--script', w.script));
    assert.equal(run.code, 0, run.err);
    assert.doesNotMatch(run.out, /[\x1b\x07\u009b]/);
    assert.match(run.out, /a\\u001b\]0;pwned\\u0007b\\u009b2Jc/);
  });

  test('cli: a session cannot be resumed from another workspace (its stored path is untrusted data)', async () => {
    const w = workspace([{ content: 'STATUS: DONE' }, { content: 'STATUS: DONE' }]);
    const id = JSON.parse((await w.yash('run', 'x', '--script', w.script, '--json')).out).session_id;
    const elsewhere = mkdtempSync(join(tmpdir(), 'yash-other-'));
    const r = (await exec(process.execPath, [CLI, '--config', w.config, 'run', 'y', '--script', w.script, '--session', id,
      '--db', join(w.cwd, '.yash', 'yash.db'), '--cwd', elsewhere], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } }));
    assert.deepEqual([r.status, r.stdout], [1, '']);
    assert.match(r.stderr, /belongs to the workspace/);
  });

  test('cli: short forms: text is a task, no command is chat, log and metrics default to the last session', async () => {
    const w = workspace([{ content: 'یک.\nSTATUS: DONE' }]);
    const first = (await w.yash('یک فایل بساز', '--script', w.script, '--json')); // same as: run "یک فایل بساز"
    assert.equal(first.code, 0, first.err);
    const id = JSON.parse(first.out).session_id;
    assert.equal(JSON.parse((await w.yash('log', '--json')).out)[0].session_id, id);
    assert.equal(JSON.parse((await w.yash('metrics', '--json')).out).session_id, id);
    assert.match((await w.yash('--help')).out, /usage: yash/);
    assert.equal((await w.yash('--help')).code, 0);
    // no command and no terminal: the line-mode chat reads tasks from stdin until EOF
    const cwdArgs = ['--config', w.config, '--script', w.script, '--cwd', w.cwd, '--json'];
    const chat = (await exec(process.execPath, [CLI, ...cwdArgs], { input: 'سلام\n', encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } }));
    assert.equal(chat.status, 0, chat.stderr);
    assert.equal(JSON.parse(chat.stdout.trim()).text, 'یک.\nSTATUS: DONE'); // every process starts the script from its first step
  });

  test('cli line chat: local commands stay offline, unknown and escaped slash dispatch correctly', async () => {
    const w = workspace([{ content: 'first scripted answer\nSTATUS: DONE' }, { content: 'second scripted answer\nSTATUS: DONE' }]), db = join(w.cwd, 'custom.sqlite');
    const chat = (await exec(process.execPath, [CLI, 'chat', '--config', w.config, '--db', db, '--cwd', w.cwd, '--script', w.script, '--json'],
      { input: '/help config\n/status\n/model\n/commands\n/model extra\n/commands extra\n//escaped\nordinary\n/exit\n', encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' }, timeout: 60_000 }));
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

  // Key store: CLI subprocesses preload a fake OS protector and get their own temp home.
  // Bun cannot load a percent-encoded file URL preload (a workspace path with spaces); Node needs a URL for a Windows drive path.
  const FAKE = process.versions.bun ? join(import.meta.dirname, 'fake-protector.ts') : pathToFileURL(join(import.meta.dirname, 'fake-protector.ts')).href;
  const STORED = 'stored-key-0123456789abcdef';
  function keyWorkspace(baseUrl = '') {
    const home = mkdtempSync(join(tmpdir(), 'yash-keys-home-'));
    const cwd = mkdtempSync(join(tmpdir(), 'yash-keys-ws-'));
    const config = join(cwd, 'yash.config.json');
    writeFileSync(config, JSON.stringify(baseUrl ? { base_url: baseUrl, model: 'm' } : {}));
    const env = (extra: NodeJS.ProcessEnv = {}) => {
      const e: NodeJS.ProcessEnv = { ...process.env, NODE_NO_WARNINGS: '1', HOME: home, USERPROFILE: home, ...extra };
      for (const k of ['YASH_API_KEY', 'YASH_TEST_PROTECTOR']) if (!(k in extra)) delete e[k];
      return e;
    };
    const argv = (args: string[]) => ['--import', FAKE, CLI, '--config', config, ...args, '--cwd', cwd];
    const sync = async (args: string[], input = '', extra?: NodeJS.ProcessEnv) => {
      const r = (await exec(process.execPath, argv(args), { input, encoding: 'utf8', env: env(extra), timeout: 60_000 }));
      return { code: r.status, out: r.stdout, err: r.stderr };
    };
    // Async: the mock provider runs in this process and must answer while the CLI waits.
    const run = (args: string[], extra?: NodeJS.ProcessEnv) => new Promise<{ code: number | null; out: string; err: string }>((done) => {
      const child = spawn(process.execPath, argv(args), { env: env(extra), stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
      child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
      child.on('close', (code) => done({ code, out, err }));
    });
    return { home, cwd, sync, run };
  }

  test('cli keys: set via stdin, list shows names only, values as arguments are rejected, remove works', async () => {
    const w = keyWorkspace();
    const set = (await w.sync(['keys', 'set', 'YASH_API_KEY'], STORED + '\nignored second line\n'));
    assert.equal(set.code, 0, set.err);
    assert.ok(!(set.out + set.err).includes(STORED));
    const file = readFileSync(join(w.home, '.yash', 'secrets.json'), 'utf8');
    assert.ok(!file.includes(STORED) && !file.includes('ignored'));
    const list = (await w.sync(['keys', 'list']));
    assert.equal(list.code, 0, list.err);
    assert.equal(list.out, 'YASH_API_KEY\n');
    assert.ok(!(list.out + list.err).includes(STORED));
    for (const args of [['keys', 'set', 'YASH_API_KEY', STORED], ['keys'], ['keys', 'list', 'X'], ['keys', 'set'], ['keys', 'frob', 'X']]) {
      const r = (await w.sync(args));
      assert.equal(r.code, 1, args.join(' '));
      assert.match(r.err, /usage: yash keys set NAME/);
      assert.ok(!r.err.includes(STORED));
    }
    assert.equal((await w.sync(['keys', 'set', '1BAD'], 'v\n')).code, 1);
    assert.equal((await w.sync(['keys', 'set', 'EMPTY_KEY'], '\n')).code, 1);
    assert.equal((await w.sync(['keys', 'list'])).out, 'YASH_API_KEY\n', 'rejected input saved nothing');
    const removed = (await w.sync(['keys', 'remove', 'YASH_API_KEY']));
    assert.equal(removed.code, 0, removed.err);
    assert.equal((await w.sync(['keys', 'list'])).out, '');
    assert.equal((await w.sync(['keys', 'remove', 'YASH_API_KEY'])).code, 1);
  });

  // A local /models endpoint that records the auth headers it receives.
  async function modelsServer(status = 200) {
    const seen: { auth?: string; xApiKey?: string; path?: string }[] = [];
    const server = createServer((req, res) => {
      seen.push({ auth: req.headers.authorization, xApiKey: req.headers['x-api-key'] as string | undefined, path: req.url });
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'a' }, { id: 'b' }] }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen, close: () => new Promise((r) => server.close(r)) };
  }
  const PROVIDER_KEY = 'provider-secret-0123456789abcdef';
  const answers = (...lines: string[]) => lines.join('\n') + '\n';

  test('cli add-provider: piped anthropic setup writes a valid v2 config, stores the key, and probes with x-api-key', async () => {
    const w = keyWorkspace();
    const config = join(w.cwd, 'yash.config.json');
    rmSync(config); // a missing file is created
    const server = await modelsServer();
    try {
      const r = await w.sync(['add-provider'], answers('myprov', 'My Provider', 'anthropic', server.url + '/', 'claude-x', PROVIDER_KEY, ''));
      assert.equal(r.code, 0, r.err);
      assert.ok(!(r.out + r.err).includes(PROVIDER_KEY), 'key never printed');
      assert.match(r.out, /Saved provider myprov to .*yash\.config\.json; API key stored as MYPROV_API_KEY\./);
      assert.match(r.out, /connection OK \(2 models\)/);
      assert.deepEqual(server.seen.map((s) => [s.path, s.xApiKey, s.auth]), [['/v1/models', PROVIDER_KEY, undefined]]);
      const text = readFileSync(config, 'utf8');
      assert.ok(!text.includes(PROVIDER_KEY), 'key never in the config');
      const saved = JSON.parse(text);
      assert.equal(saved.config_version, 2);
      assert.equal(saved.default_provider, 'myprov', 'the first real provider defaults to yes');
      assert.deepEqual(saved.providers.myprov, { provider_name: 'My Provider', api: 'anthropic', base_url: server.url, model: 'claude-x', api_key_env: 'MYPROV_API_KEY' });
      assert.equal(loadConfig(config).api, 'anthropic', 'loadConfig accepts the result');
      assert.equal((await w.sync(['keys', 'list'])).out, 'MYPROV_API_KEY\n');
    } finally { await server.close(); }
  });

  test('cli add-provider: openai probe uses Bearer; v1 config is converted keeping other keys; 401 warns and exits 0', async () => {
    const w = keyWorkspace();
    const config = join(w.cwd, 'yash.config.json');
    writeFileSync(config, JSON.stringify({ base_url: 'https://old.example/v1', model: 'old-m', approval: 'allow', max_steps: 42, lm_studio_model: 'qwen' }));
    const server = await modelsServer(401);
    try {
      const r = await w.sync(['add-provider'], answers('router-9', '', '', server.url, '', PROVIDER_KEY, 'n'));
      assert.equal(r.code, 0, r.err);
      assert.match(r.err, /warning: connection check failed \(HTTP 401\)/);
      assert.ok(!(r.out + r.err).includes(PROVIDER_KEY));
      assert.deepEqual(server.seen.map((s) => s.auth), [`Bearer ${PROVIDER_KEY}`]);
      const saved = JSON.parse(readFileSync(config, 'utf8'));
      assert.deepEqual(saved, {
        config_version: 2, default_provider: 'default', approval: 'allow', max_steps: 42,
        providers: {
          default: { provider_name: 'default', api: 'openai', base_url: 'https://old.example/v1', model: 'old-m', api_key_env: 'YASH_API_KEY' },
          lmstudio: { provider_name: 'LM Studio', api: 'openai', base_url: 'http://127.0.0.1:1234/v1', model: 'qwen' },
          'router-9': { provider_name: 'router-9', api: 'openai', base_url: server.url, api_key_env: 'ROUTER_9_API_KEY' },
        } });
      assert.equal(loadConfig(config).max_steps, 42);
    } finally { await server.close(); }
  });

  test('cli add-provider: an unconfirmed replace and invalid answers leave the file unchanged and exit nonzero', async () => {
    const w = keyWorkspace();
    const config = join(w.cwd, 'yash.config.json');
    const before = JSON.stringify({ config_version: 2, default_provider: 'p', providers: { p: { api: 'openai', base_url: 'https://p.example/v1' } } });
    writeFileSync(config, before);
    for (const input of [
      answers('p', 'n'),                                              // replacing needs y
      answers('P!'),                                                  // invalid ID
      answers('q', '', 'gemini'),                                     // invalid API type
      answers('q', '', 'openai', 'ftp://x.example'),                  // invalid URL scheme
      answers('q', '', 'openai', 'https://u:pw@x.example/v1'),        // credentials in the URL
      answers('q', '', 'openai', 'https:///v1'),                      // no host
      answers('q', '', 'openai'),                                     // input ends early
    ]) {
      const r = await w.sync(['add-provider'], input);
      assert.equal(r.code, 1, `${JSON.stringify(input)}: ${r.err}`);
      assert.match(r.err, /nothing was saved/i);
      assert.equal(readFileSync(config, 'utf8'), before, JSON.stringify(input));
    }
    assert.equal((await w.sync(['keys', 'list'])).out, '', 'no key stored');
    // Replacing with y works; an empty key stores nothing and leaves api_key_env unset ('' after loading).
    const ok = await w.sync(['add-provider'], answers('p', 'y', 'P', '', 'http://127.0.0.1:9/v1', '', '', 'y'));
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /no API key stored/);
    assert.match(ok.err, /warning: connection check failed/);
    const saved = JSON.parse(readFileSync(config, 'utf8'));
    assert.deepEqual(saved.providers.p, { provider_name: 'P', api: 'openai', base_url: 'http://127.0.0.1:9/v1', api_key_env: '' });
    assert.equal(loadConfig(config).providers!.p.api_key_env, '');
  });

  test('cli keys: a stored key authenticates a run, env overrides it, and it never reaches events or child processes', async () => {
    const seen: string[] = [];
    let step = 0;
    const shellCommand = process.platform === 'win32' ? 'set' : 'env';
    const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
    const call = (name: string, args: unknown) => sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `c${step}`, function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] });
    const server = createServer((req, res) => {
      seen.push(String(req.headers.authorization));
      req.resume().on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const n = step++ % 3;
        res.end((n === 0 ? call('load_capabilities', { capabilities: ['run_shell'] })
          : n === 1 ? call('run_shell', { command: shellCommand })
          : sse({ choices: [{ index: 0, delta: { content: `echo ${STORED}\nSTATUS: DONE` }, finish_reason: 'stop' }] })) + 'data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const w = keyWorkspace(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
      assert.equal((await w.sync(['keys', 'set', 'YASH_API_KEY'], STORED + '\n')).code, 0);
      const run = await w.run(['run', 'list env', '--yes', '--json']);
      assert.equal(run.code, 0, run.err);
      assert.deepEqual(seen, Array(3).fill(`Bearer ${STORED}`));
      const store = new Store(join(w.cwd, '.yash', 'yash.db'));
      try {
        const rows = store.events(JSON.parse(run.out).session_id);
        const shell = rows.find((e) => e.type === 'tool/result' && e.payload.name === 'run_shell')?.payload.content ?? '';
        assert.match(shell, /PATH=/i);
        assert.ok(!shell.includes('[REDACTED]'), 'the child environment never had the key, so nothing needed redaction');
        const events = JSON.stringify(rows);
        assert.ok(!events.includes(STORED), 'stored key is redacted from events');
        assert.ok(events.includes('[REDACTED]'), 'the echoed key was redacted');
        assert.match(events, /PATH=/i, 'run_shell output was recorded');
      } finally { store.close(); }
      seen.length = 0;
      const override = await w.run(['run', 'list env', '--yes', '--json'], { YASH_API_KEY: 'env-key-value' });
      assert.equal(override.code, 0, override.err);
      assert.deepEqual(seen, Array(3).fill('Bearer env-key-value'));
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  test('cli keys: a store failure warns once and reports the missing key without crashing', async () => {
    const w = keyWorkspace('http://127.0.0.1:9/v1');
    assert.equal((await w.sync(['keys', 'set', 'YASH_API_KEY'], STORED + '\n')).code, 0);
    const r = (await w.sync(['run', 'x'], '', { YASH_TEST_PROTECTOR: 'fail' }));
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    assert.equal(r.err.match(/warning: could not read YASH_API_KEY from the key store/g)?.length, 1);
    assert.match(r.err, /yash keys set YASH_API_KEY/);
    assert.match(r.err, /error: API key YASH_API_KEY is not set\. Set the environment variable YASH_API_KEY or run 'yash keys set YASH_API_KEY'/);
    assert.doesNotMatch(r.err, /\n\s+at |fake protector failure/);
    assert.ok(!r.err.includes(STORED));
  });
});
