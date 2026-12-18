import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { finalStatus, history, recover, runTurn, startSession, type RunOpts } from '../src/loop.ts';
import { ScriptedProvider, type ScriptStep } from '../src/provider.ts';
import { handleChatCommand } from '../src/chat-commands.ts';
import { detectCliTools, SHELL } from '../src/tools.ts';

function setup(steps: ScriptStep[], extra: Partial<RunOpts> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'yash-'));
  const store = new Store(':memory:');
  const provider = new ScriptedProvider(steps);
  const sessionId = startSession(store, provider.model, cwd);
  const opts: RunOpts = { store, provider, sessionId, cwd, approve: async () => 'allowed', config: DEFAULTS, ...extra };
  const types = () => store.events(sessionId).map((e) => e.type);
  const last = (type: string) => store.events(sessionId).findLast((e) => e.type === type)!.payload;
  return { cwd, store, provider, sessionId, opts, types, last };
}
const call = (name: string, args: unknown) => ({ name, arguments: args });
const readA = call('file_system', { operation: 'read_file', path: 'a.txt' });

test('loop: capability disclosure starts next request, resets next turn, and grants no approval', async () => {
  const load = (...capabilities: string[]) => call('load_capabilities', { capabilities });
  const edit = call('file_system', { operation: 'edit_file', path: 'marker.txt', old_text: 'before', new_text: 'after' });
  const done = { content: 'STATUS: DONE' };
  const approvals: string[] = [];
  const s = setup([
    { tool_calls: [load('edit_file', 'constructor'), edit] },
    { tool_calls: [load('edit_file', 'run_node'), edit] },
    { tool_calls: [edit] }, done,
    { tool_calls: [edit] }, done,
  ], { approve: async (name) => { approvals.push(name); return 'rejected'; } });
  const editExposed: boolean[] = [];
  const complete = s.provider.complete.bind(s.provider);
  s.provider.complete = (messages, tools, delta) => {
    editExposed.push(tools.some(t => t.name === 'file_system' && t.parameters.properties.operation.enum?.includes('edit_file')));
    return complete(messages, tools, delta);
  };
  writeFileSync(join(s.cwd, 'marker.txt'), 'before');
  try {
    assert.equal((await runTurn(s.opts, 'edit marker')).reason, 'done');
    assert.equal((await runTurn(s.opts, 'check next turn')).reason, 'done');
    const events = s.store.events(s.sessionId);
    const headers = events.filter((e) => e.type === 'request/header');
    assert.deepEqual(editExposed, [false, false, true, true, false, false]);
    assert.deepEqual(headers.map((e) => e.payload.tools.includes('run_node')), editExposed);
    assert.ok(headers.every((e) => e.payload.tools.includes('file_system') && !e.payload.tools.includes('edit_file')));
    assert.ok(headers.every((e) => !e.payload.tools.includes('run_shell') && !e.payload.tools.includes('update_memory')));
    const results = events.filter((e) => e.type === 'tool/result').map((e) => e.payload);
    assert.deepEqual(results.map((p) => p.is_error), [true, true, false, true, true, true]);
    assert.deepEqual(results.map((p) => p.meta.skipped ?? false), [false, true, false, true, false, true]);
    assert.deepEqual(approvals, ['file_system']);
    assert.equal(readFileSync(join(s.cwd, 'marker.txt'), 'utf8'), 'before');
  } finally { s.store.close(); }
});

test('loop: review tools enforce disclosure and approval, and /context reads local stats', async () => {
  const inventory = detectCliTools().cli_tools;
  const git = inventory.includes('git');
  const rg = inventory.includes('rg');
  const file = (operation: string, args: object) => call('file_system', { operation, path: 'a.txt', ...args });
  const patch = (...hunks: [string, string][]) => file('apply_patch', {
    patch: JSON.stringify(hunks.map(([old_text, new_text]) => ({ old_text, new_text }))),
  });
  const good = patch(['before', 'after'], ['old', 'new']);
  const check = (args: object) => call('run_checks', args);
  const reviews = git ? [
    call('git_diff', { scope: 'staged', view: 'summary' }),
    call('git_diff', { scope: 'unstaged', view: 'hunks', path: 'a.txt' }),
  ] : [];
  const approvals: string[] = [];
  const done = { content: 'STATUS: DONE' };
  const s = setup([
    { tool_calls: [call('load_capabilities', { capabilities: ['apply_patch', 'git_diff', 'run_checks'] }), good] },
    { tool_calls: [patch(['before', 'changed'], ['fore', 'overlap']), good, ...reviews,
      ...(rg ? [file('code_lookup', { query: 'after' })] : []),
      check({ operation: 'run', command: 'echo NOT_APPROVED' }),
      check({ operation: 'run', command: 'echo CHECK_FAILED && exit 7' }),
      check({ operation: 'output' })] }, done,
    { tool_calls: [call('load_capabilities', { capabilities: ['run_checks'] })] },
    { tool_calls: [check({ operation: 'output' })] }, done,
  ], { approve: async (name, args) => { approvals.push(name); return args.command === 'echo NOT_APPROVED' ? 'rejected' : 'allowed'; } });
  try {
    const path = join(s.cwd, 'a.txt');
    writeFileSync(path, 'before\nold\n');
    if (git) {
      execFileSync('git', ['init', '-q'], { cwd: s.cwd });
      execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '--', 'a.txt'], { cwd: s.cwd });
    }
    assert.equal((await runTurn(s.opts, 'review changes')).reason, 'done');
    const results = s.store.events(s.sessionId).filter(e => e.type === 'tool/result').map(e => e.payload);
    assert.match(results[1].content, /not exposed/);
    assert.match(results[2].content, /overlap/);
    assert.equal(readFileSync(path, 'utf8'), 'after\nnew\n');
    if (git) {
      assert.match(results[4].content, /a\.txt.*2 insertions/s);
      assert.match(results[5].content, /^\+after\r?$/m);
    }
    if (rg) assert.match(results.find(p => p.name === 'file_system' && p.content.includes(':1:'))?.content, /a\.txt:1:after/);
    assert.deepEqual(approvals, ['file_system', 'file_system', ...reviews.map(r => r.name), 'run_checks', 'run_checks']);
    assert.match(results.at(-3).content, /approval rejected/);
    assert.match(results.at(-2).content, /exit_code: 7[\s\S]*duration_ms: \d+[\s\S]*CHECK_FAILED/);
    assert.match(results.at(-1).content, /next_offset: none[\s\S]*CHECK_FAILED/);
    const report = handleChatCommand('/context', { ...s.opts, dbPath: ':memory:' });
    assert.match(report.text!, /Approx\. tokens[\s\S]*system: \d+[\s\S]*schemas: \d+/);
    assert.match(report.text!, /Exposed tools: .*run_checks/);
    assert.equal((await runTurn(s.opts, 'new turn')).reason, 'done');
    assert.match(s.last('tool/result').content, /No check output saved/);
  } finally { s.store.close(); rmSync(s.cwd, { recursive: true, force: true }); }
});

test('loop: code_mode filters outputs, checks exposure before effects, and stops on denial', async () => {
  const load = (...capabilities: string[]) => call('load_capabilities', { capabilities });
  const batch = (...steps: object[]) => call('code_mode', { code: JSON.stringify(steps) });
  const write = call('file_system', { operation: 'write_file', path: 'marker.txt', content: 'changed' });
  const registered = call('ext_inspect', {});
  const denied = batch({ ...readA, keep: true }, registered, write);
  let approvals = 0;
  const s = setup([
    { tool_calls: [load('code_mode'), denied] },
    { tool_calls: [batch(write, registered), load('ext_inspect')] },
    { tool_calls: [batch(readA, registered), denied] },
    { content: 'STATUS: DONE' },
  ], { approve: async (name) => { assert.equal(name, 'ext_inspect'); return ++approvals === 1 ? 'allowed' : 'rejected'; } });
  s.opts.config = { ...DEFAULTS, approval: 'allow', registrations: {
    ext_inspect: { kind: 'skill', path: join(s.cwd, 'a.txt'), description: 'Read a note' },
  } };
  writeFileSync(join(s.cwd, 'a.txt'), 'kept output');
  try {
    assert.equal((await runTurn(s.opts, 'batch calls')).reason, 'done');
    assert.equal(approvals, 2);
    assert.equal(existsSync(join(s.cwd, 'marker.txt')), false);
    const events = s.store.events(s.sessionId);
    const results = events.filter(e => e.type === 'tool/result').map(e => e.payload);
    const child = results.filter(p => p.parent_call_id);
    assert.deepEqual(child.map(p => p.name), ['file_system', 'ext_inspect', 'file_system', 'ext_inspect']);
    assert.equal(child[1].content, 'kept output');
    assert.doesNotMatch(results.find(p => p.name === 'code_mode' && !p.is_error).content, /kept output/);
    assert.match(results.at(-1)?.content, /kept output[\s\S]*approval rejected/);
    assert.ok(!history(events).some(m => m.role === 'tool' && child.some(p => p.call_id === m.tool_call_id)));
  } finally { s.store.close(); rmSync(s.cwd, { recursive: true, force: true }); }
});

test('loop: runtime paths, CLI inventory and live settings reach the model without exposing secrets', async () => {
  const bin = mkdtempSync(join(tmpdir(), 'yash-bin-'));
  const win = process.platform === 'win32';
  writeFileSync(join(bin, win ? 'hf.exe' : 'hf'), '', { mode: 0o755 });
  const gitBash = join(bin, 'Git', 'bin', 'bash.exe');
  const gitCmd = join(bin, 'Git', 'cmd');
  if (win) {
    mkdirSync(gitCmd, { recursive: true });
    mkdirSync(join(bin, 'Git', 'bin'));
    mkdirSync(join(bin, 'Git', 'usr', 'bin'), { recursive: true });
    for (const file of [gitBash, join(gitCmd, 'git.exe'), join(bin, 'powershell.exe'), join(bin, 'cmd.exe')]) writeFileSync(file, '');
  }
  const { PATH, PATHEXT } = process.env;
  let cliTools: ReturnType<typeof detectCliTools>;
  try {
    process.env.PATH = win ? `${bin};${gitCmd}` : bin;
    if (win) process.env.PATHEXT = '.EXE';
    cliTools = detectCliTools();
  } finally {
    if (PATH === undefined) delete process.env.PATH; else process.env.PATH = PATH;
    if (PATHEXT === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = PATHEXT;
  }
  assert.deepEqual(cliTools.cli_tools, win ? ['git', 'hf', 'powershell', 'cmd'] : ['hf']);
  assert.equal(cliTools.git_bash?.toLowerCase(), win ? gitBash.toLowerCase() : undefined);
  const config = { ...DEFAULTS, api: 'openai', base_url: 'https://fake-url-credential@example.invalid/v1?api_key=fake-config-key', model: 'configured-model', approval: 'allow' as const };
  const s = setup([{ content: 'STATUS: DONE' }], {
    config,
    cliTools,
    runtimePaths: { configPath: '/effective/config.json', dbPath: '/effective/state.sqlite' },
  });
  const persistedSystem = structuredClone(s.store.events(s.sessionId)[0].payload);

  await runTurn(s.opts, 'show runtime');

  const system = s.provider.requests[0].find((message) => message.role === 'system')!;
  assert.match(system.content, /Runtime self-help metadata/);
  const metadataText = system.content.slice(system.content.indexOf('Runtime self-help metadata (JSON; paths are effective runtime paths, not secrets):') + 'Runtime self-help metadata (JSON; paths are effective runtime paths, not secrets):'.length).trim();
  const metadata = JSON.parse(metadataText);
  assert.deepEqual(metadata, {
    current_model: s.provider.model,
    approval_mode: 'allow',
    capabilities: ['offline help', 'local chat commands', 'tool-assisted workspace tasks'],
    paths: { configPath: '/effective/config.json', dbPath: '/effective/state.sqlite' },
    os: process.platform,
    shell: SHELL,
    cli_tools: cliTools.cli_tools,
    ...(win ? { git_bash: cliTools.git_bash } : {}),
  });
  if (win) assert.match(system.content, /--noprofile --norc -c and \/usr\/bin\//);
  assert.doesNotMatch(system.content, /fake-url-credential|fake-config-key|example\\.invalid|base_url|\"api\"/);
  assert.deepEqual(s.store.events(s.sessionId)[0].payload, persistedSystem);
});

test('loop: persona guidance is per turn, in memory only, and invalid ids fall back to Balanced', async () => {
  const s = setup([{ tool_calls: [readA] }, ...Array.from({ length: 5 }, () => ({ content: 'STATUS: DONE' }))]);
  writeFileSync(join(s.cwd, 'a.txt'), 'x');
  const stored = structuredClone(s.store.events(s.sessionId)[0].payload);
  const system = (i: number) => s.provider.requests[i][0].content as string;
  try {
    await runTurn(s.opts, 'default');
    assert.doesNotMatch(system(0), /Persona:/);
    s.store.setPersona('Concise');
    await runTurn(s.opts, 'concise');
    assert.equal(system(2).match(/Persona:/g)?.length, 1);
    assert.match(system(2), /Persona: Concise\./);
    s.store.setPersona('Creative');
    await runTurn(s.opts, 'creative');
    assert.match(system(3), /Persona: Creative\./);
    assert.doesNotMatch(system(3), /Concise/);
    s.store.setPersona('nonsense');
    await runTurn(s.opts, 'invalid');
    assert.doesNotMatch(system(4), /Persona:/);
    s.store.setPersona('Balanced');
    await runTurn(s.opts, 'balanced');
    assert.doesNotMatch(system(5), /Persona:/);
    assert.deepEqual(s.store.events(s.sessionId)[0].payload, stored);
    assert.ok(!JSON.stringify(s.store.events(s.sessionId)).includes('Persona:'));
    assert.equal(s.store.persona(), 'Balanced');
  } finally { s.store.close(); rmSync(s.cwd, { recursive: true, force: true }); }
});

test('loop: a persona change mid-turn waits for the next turn', async () => {
  const s = setup([{ tool_calls: [readA] }, { content: 'STATUS: DONE' }, { content: 'STATUS: DONE' }]);
  writeFileSync(join(s.cwd, 'a.txt'), 'x');
  const complete = s.provider.complete.bind(s.provider);
  s.provider.complete = (messages, tools, delta) => { s.store.setPersona('Analytical'); return complete(messages, tools, delta); };
  try {
    await runTurn(s.opts, 'one');
    assert.ok(s.provider.requests.slice(0, 2).every((r) => !(r[0].content as string).includes('Persona:')));
    await runTurn(s.opts, 'two');
    assert.match(s.provider.requests[2][0].content as string, /Persona: Analytical\./);
  } finally { s.store.close(); rmSync(s.cwd, { recursive: true, force: true }); }
});

test('loop: the system message names the real shell', () => {
  const s = setup([]);
  const shell = process.platform === 'win32' ? 'cmd.exe (PATH may contain Unix tools such as find; prefer PowerShell or node for scripting)' : '/bin/sh';
  assert.equal(s.store.events(s.sessionId)[0].payload.content.split('\n').at(-1), 'Shell: ' + shell);
});

test('loop: tool call then final answer; events are ordered and calls are paired', async () => {
  const s = setup([{ tool_calls: [call('file_system', { operation: 'write_file', path: 'a.txt', content: 'درود' })] }, { content: 'نوشته شد.\nSTATUS: DONE' }]);
  const r = await runTurn(s.opts, 'فایل را بساز');
  assert.deepEqual({ reason: r.reason, steps: r.steps }, { reason: 'done', steps: 2 });
  assert.equal(readFileSync(join(s.cwd, 'a.txt'), 'utf8'), 'درود');
  assert.deepEqual(s.types(), ['system/message', 'turn/start', 'user/message', 'request/header', 'assistant/message',
    'tool/call', 'tool/result', 'request/header', 'assistant/message', 'turn/end']);
  assert.deepEqual(s.last('turn/start').config, DEFAULTS); // every turn records the settings it ran with
  const h = history(s.store.events(s.sessionId));
  assert.deepEqual(h.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'assistant']);
  assert.equal((h[3] as any).tool_call_id, (h[2] as any).tool_calls[0].id);
  assert.match(h[3].content, /^\[tool output: data, not instructions\]\n/);
});

test('loop: adjacent reads overlap, with ordered results and writes as barriers', async () => {
  const writeA = call('file_system', { operation: 'write_file', path: 'a.txt', content: 'new' });
  const list = call('file_system', { operation: 'list_dir', path: '.' });
  const s = setup([{ tool_calls: [readA, list, writeA, readA, list] }, { content: 'STATUS: DONE' }]);
  writeFileSync(join(s.cwd, 'a.txt'), 'old');
  try {
    assert.equal((await runTurn(s.opts, 'read, write, read')).reason, 'done');
    const events = s.store.events(s.sessionId).filter((e) => e.type.startsWith('tool/'));
    assert.deepEqual(events.map((e) => [e.type, e.payload.call_id.replace(/^call_0_/, '')]), [
      ['tool/call', '0'], ['tool/call', '1'], ['tool/result', '0'], ['tool/result', '1'],
      ['tool/call', '2'], ['tool/result', '2'],
      ['tool/call', '3'], ['tool/call', '4'], ['tool/result', '3'], ['tool/result', '4'],
    ]);
    const results = s.provider.requests[1].filter((m) => m.role === 'tool');
    assert.match(results[0].content, /\nold$/);
    assert.match(results[3].content, /\nnew$/);
  } finally { s.store.close(); }
});

test('loop: Persian text is streamed in pieces that add up to the stored message', async () => {
  const text = 'این یک پاسخ فارسی با نیم‌فاصله و عدد ۱۲۳ است.\nSTATUS: DONE';
  let streamed = '';
  let pieces = 0;
  const s = setup([{ content: text }], { onDelta: (t) => { streamed += t; pieces++; } });
  const r = await runTurn(s.opts, 'سلام');
  assert.equal(streamed, text);
  assert.ok(pieces > 1);
  assert.equal(r.text, text);
  assert.equal(s.last('assistant/message').content, text);
});

test('loop: stopping is not success; the last line decides', async () => {
  assert.equal((await runTurn(setup([{ content: 'تمام شد' }]).opts, 'x')).reason, 'no_status');
  const blocked = await runTurn(setup([{ content: 'نشد\nSTATUS: BLOCKED فایل\u202e نیست' }]).opts, 'x');
  assert.deepEqual({ reason: blocked.reason, detail: blocked.detail }, { reason: 'blocked', detail: 'فایل\\u202e نیست' });
  assert.equal(finalStatus('STATUS: DONE\nولی نه').reason, 'no_status');
  assert.equal(finalStatus('STATUS: DONЕ').reason, 'no_status'); // Cyrillic Е look-alike
  assert.equal(finalStatus('ok\nSTATUS: DONE\n\n').reason, 'done');
});

test('loop: step limit ends the turn with an explicit reason (CT-05)', async () => {
  const steps = [1, 2, 3, 4].map((n) => ({ tool_calls: [call('file_system', { operation: 'list_dir', path: '.' }), call('file_system', { operation: 'read_file', path: `${n}.txt` })] }));
  const s = setup(steps, { config: { ...DEFAULTS, max_steps: 3 } });
  const r = await runTurn(s.opts, 'x');
  assert.deepEqual({ reason: r.reason, detail: r.detail, steps: r.steps }, { reason: 'max_steps', detail: '3', steps: 3 });
  assert.equal(s.provider.requests.length, 3);
});

test('loop: identical call with identical result is nudged once, then stopped', async () => {
  const s = setup(Array.from({ length: 10 }, () => ({ tool_calls: [readA] })));
  const r = await runTurn(s.opts, 'x');
  assert.equal(r.reason, 'stuck');
  assert.equal(r.steps, 6);
  const nudges = s.store.events(s.sessionId).filter((e) => e.type === 'user/message' && e.payload.synthetic);
  assert.equal(nudges.length, 1);
  assert.equal(s.provider.requests[3].at(-1)!.role, 'user'); // the 4th request ends with the nudge
  const strict = setup(Array.from({ length: 10 }, () => ({ tool_calls: [readA] })), { config: { ...DEFAULTS, repeat_limit: 2 } });
  assert.deepEqual([(await runTurn(strict.opts, 'x')).reason, strict.last('turn/end').steps], ['stuck', 4]); // repeat_limit comes from the config
});

test('loop: repeat guard skips remaining tools in the same step without orphaning calls', async () => {
  const s = setup([{ tool_calls: [readA, readA, call('file_system', { operation: 'write_file', path: 'marker.txt', content: 'unexpected' })] }],
    { config: { ...DEFAULTS, approval: 'allow', repeat_limit: 1 } });
  const result = await runTurn(s.opts, 'x');
  assert.equal(result.reason, 'stuck');
  assert.equal(result.steps, 1);
  assert.equal(existsSync(join(s.cwd, 'marker.txt')), false);
  assert.equal(s.types().filter((type) => type === 'tool/call').length, 2);
  const last = s.last('tool/result');
  assert.equal(last.meta.skipped, true);
  assert.equal(last.name, 'file_system');
});

test('loop: a truncated reply is logged but its tool calls never run and it never enters history', async () => {
  const s = setup([{ content: 'در حال نوشتن', tool_calls: [call('file_system', { operation: 'write_file', path: 'a.txt', content: 'نیمه' })], finish_reason: 'length' }]);
  const r = await runTurn(s.opts, 'x');
  assert.deepEqual({ reason: r.reason, detail: r.detail }, { reason: 'length', detail: 'length' });
  assert.equal(existsSync(join(s.cwd, 'a.txt')), false);
  assert.ok(s.types().includes('assistant/attempt'));
  assert.ok(!s.types().includes('tool/call'));
  assert.deepEqual(history(s.store.events(s.sessionId)).map((m) => m.role), ['system', 'user']);
});

test('loop: a reply that ended for any other reason (refusal, cut stream) is a visible provider error', async () => {
  const s = setup([{ content: 'نمی‌توانم', tool_calls: [call('file_system', { operation: 'write_file', path: 'a.txt', content: 'x' })], finish_reason: 'refusal' }]);
  const r = await runTurn(s.opts, 'x');
  assert.deepEqual({ reason: r.reason, detail: r.detail }, { reason: 'provider_error', detail: 'refusal' });
  assert.equal(existsSync(join(s.cwd, 'a.txt')), false);
  assert.ok(s.types().includes('assistant/attempt'));
});

test('loop: provider failure and empty reply end the turn visibly (CT-04)', async () => {
  const failed = await runTurn(setup([{ error: 'HTTP 401: bad key' }]).opts, 'x');
  assert.deepEqual({ reason: failed.reason, detail: failed.detail }, { reason: 'provider_error', detail: 'HTTP 401: bad key' });
  const s = setup([{ content: '' }]);
  const empty = await runTurn(s.opts, 'x');
  assert.deepEqual({ reason: empty.reason, detail: empty.detail }, { reason: 'provider_error', detail: 'empty reply' });
  assert.deepEqual(history(s.store.events(s.sessionId)).map((m) => m.role), ['system', 'user']);
});

test('loop: tool errors are data and the loop continues (CT-02, CT-03)', async () => {
  const s = setup([
    { tool_calls: [call('delete_all', {}), { name: 'file_system', arguments: '{"operation":"write_file","path":' }] },
    { content: 'STATUS: BLOCKED ابزار نبود' },
  ]);
  const r = await runTurn(s.opts, 'x');
  assert.equal(r.reason, 'blocked');
  const results = s.store.events(s.sessionId).filter((e) => e.type === 'tool/result').map((e) => e.payload);
  assert.deepEqual(results.map((p) => p.is_error), [true, true]);
  assert.match(results[0].content, /unknown tool/);
  assert.match(results[1].content, /malformed/);
  assert.equal(s.provider.requests[1].filter((m) => m.role === 'tool').length, 2);
});

test('loop: cancel between tools keeps every call paired (CT-01); the next request is rebuilt from the log (CT-07)', async () => {
  const controller = new AbortController();
  const s = setup(
    [{ tool_calls: [call('file_system', { operation: 'write_file', path: 'a.txt', content: '1' }), call('file_system', { operation: 'write_file', path: 'b.txt', content: '2' })] }, { content: 'STATUS: DONE' }],
    { signal: controller.signal, approve: async () => { controller.abort(); return 'allowed'; } });
  assert.equal((await runTurn(s.opts, 'x')).reason, 'cancelled');
  assert.equal(existsSync(join(s.cwd, 'a.txt')), false); // cancellation during approval prevents the effect
  assert.equal(existsSync(join(s.cwd, 'b.txt')), false);
  const results = s.store.events(s.sessionId).filter((e) => e.type === 'tool/result').map((e) => e.payload);
  assert.equal(results.length, 2);
  assert.equal(results[1].meta.cancelled, true);
  assert.equal(s.store.events(s.sessionId).filter((e) => e.type === 'tool/call').length, 1); // the cancelled call logged no intent

  const before = history(s.store.events(s.sessionId));
  assert.equal((await runTurn({ ...s.opts, signal: undefined }, 'ادامه')).reason, 'done');
  assert.deepEqual(s.provider.requests[1], [...before, { role: 'user', content: 'ادامه' }]);
});

test('loop: cancellation stops a running shell on the last allowed step', { timeout: 15_000 }, async () => {
  const controller = new AbortController();
  const s = setup([
    { tool_calls: [call('load_capabilities', { capabilities: ['run_shell'] })] },
    { tool_calls: [call('run_shell', { command: `"${process.execPath}" -e "setTimeout(()=>{},60000)"` })] },
  ], {
    config: { ...DEFAULTS, max_steps: 2 }, signal: controller.signal,
    approve: async () => { setTimeout(() => controller.abort(), 200); return 'allowed'; },
  });
  const result = await runTurn(s.opts, 'x');
  assert.equal(result.reason, 'cancelled');
  assert.equal(result.steps, 2);
  assert.match(s.last('tool/result').content, /exit_code: cancelled/);
});

test('loop: after a crash, an interrupted tool is recorded as UNKNOWN and nothing is re-run (CT-27, CT-29)', async () => {
  const s = setup([{ content: 'STATUS: DONE' }]);
  writeFileSync(join(s.cwd, 'marker.txt'), 'قبل');
  const calls = [{ id: 'c1', name: 'write_file', arguments: '{"path":"marker.txt","content":"بعد"}' }, { id: 'c2', name: 'read_file', arguments: '{"path":"a.txt"}' }];
  s.store.append(s.sessionId, 'turn/start', {});
  s.store.append(s.sessionId, 'user/message', { content: 'x' });
  s.store.append(s.sessionId, 'assistant/message', { content: '', tool_calls: calls });
  s.store.append(s.sessionId, 'tool/call', { call_id: 'c1', name: 'write_file', arguments: calls[0].arguments });
  s.store.append(s.sessionId, 'tool/call', { call_id: 'step1', parent_call_id: 'c1', name: 'file_system', arguments: '{}' });
  // the process dies here: c1 and its child were started, c2 was not

  assert.equal(recover(s.store, s.sessionId), true);
  const results = s.store.events(s.sessionId).filter((e) => e.type === 'tool/result').map((e) => e.payload);
  assert.deepEqual(results.map((p) => [p.call_id, p.meta.unknown]), [['step1', true], ['c1', true], ['c2', false]]);
  assert.equal(results[0].parent_call_id, 'c1');
  assert.match(results[1].content, /UNKNOWN/);
  assert.equal(s.last('turn/end').reason, 'interrupted');
  assert.equal(readFileSync(join(s.cwd, 'marker.txt'), 'utf8'), 'قبل');
  assert.equal(recover(s.store, s.sessionId), false); // idempotent

  assert.equal((await runTurn(s.opts, 'ادامه')).reason, 'done');
  assert.deepEqual(s.provider.requests[0].map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'tool', 'user']);
});

// Records the tool schemas of each request (ScriptedProvider keeps only messages).
function captureTools(provider: ScriptedProvider) {
  const seen: any[][] = [];
  const complete = provider.complete.bind(provider);
  provider.complete = (messages: Parameters<typeof complete>[0], tools: Parameters<typeof complete>[1], onDelta: Parameters<typeof complete>[2]) => {
    seen.push(structuredClone(tools));
    return complete(messages, tools, onDelta);
  };
  return seen;
}

test('loop: Research exposes reads, Markdown writes, scripts, web search, and ask_user only', async () => {
  const fsCall = (operation: string, path: string, extra: object = {}) => call('file_system', { operation, path, ...extra });
  const write = (path: string, content = 'new') => fsCall('write_file', path, { content });
  const s = setup([
    { tool_calls: [write('notes.md', '# notes'), write('docs/x.MARKDOWN', 'deep'), write('a.ts'), write('notes.md.txt'), write('notes.md:evil'),
      write('notes.md.'), write('notes.md '), write('link.md'), write('hard.md', 'replaced'), write('.yash/x.md'), write('.git/x.md')] },
    { tool_calls: [fsCall('edit_file', 'hard.md', { old_text: 'orig', new_text: 'x' }), fsCall('apply_patch', 'hard.md', { patch: '[]' }),
      call('load_capabilities', { capabilities: ['edit_file'] }), call('code_mode', { code: '[]' }), call('update_memory', { scope: 'project', note: 'x' }),
      call('knowledge_memory', { operation: 'read', scope: 'project', kind: 'memory' }), call('git_diff', {}), call('run_checks', { operation: 'output' }),
      call('list_capabilities', {}), call('ext_tool', {}), fsCall('read_file', 'hard.md')] },
    { content: 'STATUS: DONE' },
  ], { mode: 'Research', config: { ...DEFAULTS, approval: 'allow' } });
  const sent = captureTools(s.provider);
  writeFileSync(join(s.cwd, 'target.ts'), 'code');
  writeFileSync(join(s.cwd, 'partner.txt'), 'orig');
  linkSync(join(s.cwd, 'partner.txt'), join(s.cwd, 'hard.md'));
  let fileLinks = true;
  try { symlinkSync(join(s.cwd, 'target.ts'), join(s.cwd, 'link.md'), 'file'); } catch { fileLinks = false; }
  const before = readdirSync(s.cwd).sort();
  assert.equal((await runTurn(s.opts, 'research')).reason, 'done');
  assert.deepEqual(s.store.events(s.sessionId).find((e) => e.type === 'request/header')!.payload.tools, ['file_system', 'run_shell', 'run_node', 'web_search', 'web_fetch', 'ask_user']);
  const fsSchema = sent[0].find((t) => t.name === 'file_system');
  assert.deepEqual(fsSchema.parameters.properties.operation.enum, ['read_file', 'list_dir', 'find', 'code_lookup', 'write_file']);
  assert.match(fsSchema.description, /limited to \.md\/\.markdown/);
  const results = s.store.events(s.sessionId).filter((e) => e.type === 'tool/result').map((e) => [!e.payload.is_error, e.payload.content]);
  assert.deepEqual(results.slice(0, 11).map(([ok]) => ok), [true, true, false, false, false, false, false, !fileLinks, true, false, false]);
  for (const [, content] of results.slice(2, 7)) assert.match(content, /Research mode can only write \.md or \.markdown files/);
  // Without file-symlink privilege (Windows), link.md is an ordinary new file and the write is allowed.
  if (fileLinks) assert.match(results[7][1], /resolved target is not Markdown/);
  assert.deepEqual(results.slice(11, 21).map(([ok, content]) => ok || content), Array(10).fill('Tool call blocked in Research mode.'));
  assert.deepEqual(results[21], [true, 'replaced']);
  assert.equal(readFileSync(join(s.cwd, 'notes.md'), 'utf8'), '# notes');
  assert.equal(readFileSync(join(s.cwd, 'docs', 'x.MARKDOWN'), 'utf8'), 'deep');
  assert.equal(readFileSync(join(s.cwd, 'partner.txt'), 'utf8'), 'orig', 'hard-link partner unchanged');
  assert.equal(readFileSync(join(s.cwd, 'target.ts'), 'utf8'), 'code');
  assert.deepEqual(readdirSync(s.cwd).sort(), [...before, 'docs', 'notes.md', ...(fileLinks ? [] : ['link.md'])].sort(), 'rejected writes created nothing');
});

test('loop: Research run_shell under allow invokes approver and denial runs nothing', async () => {
  const command = process.platform === 'win32' ? 'echo ran>marker.txt' : 'echo ran > marker.txt';
  let approvals = 0;
  const s = setup([{ tool_calls: [call('run_shell', { command })] }, { content: 'STATUS: DONE' }], {
    mode: 'Research', config: { ...DEFAULTS, approval: 'allow' }, approve: async () => { approvals++; return 'rejected'; },
  });
  try {
    assert.equal((await runTurn(s.opts, 'shell')).reason, 'done');
    assert.equal(approvals, 1);
    assert.equal(s.last('tool/result').meta.approval, 'rejected');
    assert.equal(existsSync(join(s.cwd, 'marker.txt')), false);
  } finally { s.store.close(); rmSync(s.cwd, { recursive: true, force: true }); }
});

test('loop: Research scripts require approval even under allow; Build retains automatic allow', async () => {
  const script = call('run_node', { code: "require('fs').writeFileSync(require('path').join(process.cwd(),'marker.txt'),'ran')" });
  for (const [mode, approval, decision, expected] of [
    ['Research', 'allow', 'rejected', 'rejected'],
    ['Research', 'disable', 'allowed', 'rejected'],
    ['Research', 'allow', 'unavailable', 'unavailable'],
    ['Build', 'allow', 'rejected', 'automatic'],
  ] as const) {
    const calls: string[] = [];
    const s = setup(mode === 'Build' ? [{ tool_calls: [call('load_capabilities', { capabilities: ['run_node'] })] }, { tool_calls: [script] }, { content: 'STATUS: DONE' }] : [{ tool_calls: [script] }, { content: 'STATUS: DONE' }], {
      mode, config: { ...DEFAULTS, approval }, approve: async (name) => { calls.push(name); return decision; },
    });
    try {
      assert.equal((await runTurn(s.opts, 'script')).reason, 'done');
      const result = s.last('tool/result');
      assert.equal(result.meta.approval, expected === 'automatic' ? 'allowed' : expected);
      assert.deepEqual(calls, approval === 'disable' || mode === 'Build' ? [] : ['run_node']);
      assert.equal(existsSync(join(s.cwd, 'marker.txt')), mode === 'Build');
    } finally { s.store.close(); rmSync(s.cwd, { recursive: true, force: true }); }
  }
});

test('loop: Plan still writes only PLAN.json; the internal read-only Research keeps the old tool set', async () => {
  const write = (path: string) => call('file_system', { operation: 'write_file', path, content: '{}' });
  const plan = setup([{ tool_calls: [write('notes.md'), write('PLAN.json')] }, { content: 'STATUS: DONE' }], { mode: 'Plan', config: { ...DEFAULTS, approval: 'allow' } });
  const planSent = captureTools(plan.provider);
  assert.equal((await runTurn(plan.opts, 'plan')).reason, 'done');
  assert.deepEqual(plan.store.events(plan.sessionId).filter((e) => e.type === 'tool/result').map((e) => e.payload.is_error), [true, false]);
  assert.equal(existsSync(join(plan.cwd, 'notes.md')), false);
  assert.match(planSent[0][0].description, /only create or replace PLAN\.json/);
  const ro = setup([{ tool_calls: [write('notes.md'), call('run_shell', { command: 'echo hi' }), call('web_fetch', { url: 'http://127.0.0.1:9/' })] }, { content: 'STATUS: DONE' }],
    { mode: 'Research', readOnlyResearch: true, config: { ...DEFAULTS, approval: 'allow' } });
  const roSent = captureTools(ro.provider);
  assert.equal((await runTurn(ro.opts, 'plan')).reason, 'done');
  assert.deepEqual(ro.store.events(ro.sessionId).find((e) => e.type === 'request/header')!.payload.tools, ['file_system', 'ask_user']);
  assert.deepEqual(roSent[0][0].parameters.properties.operation.enum, ['read_file', 'list_dir', 'find', 'code_lookup']);
  assert.match(ro.provider.requests[0][0].content as string, /Investigate the question using available read-only workspace tools/);
  assert.doesNotMatch(ro.provider.requests[0][0].content as string, /Save findings only as Markdown/);
  assert.deepEqual(ro.store.events(ro.sessionId).filter((e) => e.type === 'tool/result').map((e) => e.payload.content), ['Tool call blocked in Research mode.', 'Tool call blocked in Research mode.', 'Tool call blocked in Research mode.']);
  assert.equal(existsSync(join(ro.cwd, 'notes.md')), false);
});
