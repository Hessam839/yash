import './approval-rules.ts'; // persistent approval rule tests, run with core
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { showDate, visible } from '../src/text.ts';
import { sessionMetrics } from '../src/metrics.ts';
import { fit } from '../src/screen.ts';
import { execute, writesConfig, type ToolCtx } from '../src/tools.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'yash-'));
const ctx = (cwd: string, answer: 'allowed' | 'rejected' | 'unavailable' = 'allowed'): ToolCtx => ({ cwd, approve: async () => answer, config: DEFAULTS });

function fileCall(operation: string, args: string, context: ToolCtx) {
  const json = args.startsWith('{') ? '{' + JSON.stringify({ operation }).slice(1, -1) + ',' + args.slice(1) : args;
  return execute('file_system', json, { ...context, editFileDisclosed: true });
}

test('tools: symlinks cannot aim reads or writes outside the workspace or into guarded state', async () => {
  const cwd = tmp();
  const outside = tmp();
  writeFileSync(join(outside, 'secret.txt'), 'top secret');
  writeFileSync(join(cwd, 'a.txt'), 'inside');
  mkdirSync(join(cwd, '.git'));
  // Junctions need no privilege on Windows; file symlinks may, so those cases run only when the OS allows them.
  symlinkSync(outside, join(cwd, 'out'), 'junction');
  symlinkSync(join(cwd, '.git'), join(cwd, 'git'), 'junction');
  let fileLinks = true;
  try {
    symlinkSync(join(outside, 'secret.txt'), join(cwd, 'link.txt'), 'file');
    symlinkSync(join(cwd, 'a.txt'), join(cwd, 'in.txt'), 'file');
    symlinkSync(join(outside, 'new.txt'), join(cwd, 'dangling.txt'), 'file');
  } catch { fileLinks = false; }

  const denied: [string, string][] = [
    ['list_dir', '{"path":"out"}'],
    ['write_file', '{"path":"out/new.txt","content":"x"}'],
    ['write_file', '{"path":"git/config","content":"x"}'],
    ['edit_file', '{"path":"out/secret.txt","old_text":"top","new_text":"x"}'],
  ];
  if (fileLinks) denied.push(
    ['read_file', '{"path":"link.txt"}'],
    ['write_file', '{"path":"link.txt","content":"x"}'],
    ['write_file', '{"path":"dangling.txt","content":"x"}'],
    ['edit_file', '{"path":"link.txt","old_text":"top","new_text":"x"}'],
  );
  for (const [tool, args] of denied) {
    assert.equal((await fileCall(tool, args, ctx(cwd))).is_error, true, `${tool} ${args}`);
  }
  if (fileLinks) assert.equal((await fileCall('read_file', '{"path":"in.txt"}', ctx(cwd))).content, 'inside');
  assert.equal(readFileSync(join(outside, 'secret.txt'), 'utf8'), 'top secret');
  assert.equal(existsSync(join(outside, 'new.txt')), false);
});

test('file_system find matches basenames recursively without following links or exposing state', async (t) => {
  const cwd = tmp();
  const outside = tmp();
  t.after(() => { rmSync(cwd, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  for (const dir of ['src.ts', '.yash']) mkdirSync(join(cwd, dir));
  for (const path of ['main.ts', 'readme.md', 'src.ts/child.ts', '.yash/private.ts']) writeFileSync(join(cwd, path), '');
  writeFileSync(join(outside, 'outside.ts'), '');
  symlinkSync(outside, join(cwd, 'link.ts'), 'junction');
  symlinkSync(join(cwd, '.yash'), join(cwd, 'state'), 'junction');
  const context = { ...ctx(cwd), approve: async () => assert.fail('unexpected approval') };
  const find = (path: string, pattern: string, c = context) => fileCall('find', JSON.stringify({ path, pattern }), c);
  assert.equal((await find('.', '*.ts')).content, 'main.ts\nsrc.ts/\nsrc.ts/child.ts');
  assert.equal((await find('src.ts', 'child.ts')).content, 'src.ts/child.ts');
  assert.equal((await find('.', 'absent')).content, '');
  for (const path of ['../', 'main.ts', 'link.ts', '.yash', 'state']) assert.equal((await find(path, '*')).is_error, true, path);
  for (const pattern of ['', 'src.ts/*', 'src.ts\\*', '\0']) assert.equal((await find('.', pattern)).is_error, true, pattern);
  const limited = await find('.', '*', { ...context, config: { ...DEFAULTS, max_output_chars: 60 } });
  // Add enough matching paths to exceed the output budget without relying on filename limits.
  for (let i = 0; i < 10; i++) writeFileSync(join(cwd, `match-${i}.ts`), '');
  assert.doesNotMatch(limited.content, /output limit reached/);
  assert.match((await find('.', '*.ts', { ...context, config: { ...DEFAULTS, max_output_chars: 60 } })).content, /output limit reached/);
});

test('run_node executes multiline code in the workspace only after approval', async (t) => {
  const cwd = tmp();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'input.txt'), 'درود');
  const code = "const { readFileSync } = require('node:fs');\nconsole.log(readFileSync('input.txt', 'utf8'), `quotes: \" & | < > %PATH%`);\nconsole.error('stderr');\nprocess.exitCode = 3;";
  const run = (context: ToolCtx, source = code) => execute('run_node', JSON.stringify({ code: source }), context);
  assert.match((await run(ctx(cwd, 'rejected'))).content, /approval rejected/);
  const result = await run(ctx(cwd));
  assert.equal(result.is_error, true);
  assert.equal(result.meta.exit_code, 3);
  assert.match(result.content, /درود quotes: " & \| < > %PATH%/);
  assert.match(result.content, /stderr/);
  assert.equal((await run(ctx(cwd), 'console.log(process.version)')).is_error, false);
  assert.match((await run(ctx(cwd), ' ')).content, /code must not be empty/);
  assert.match((await run({ ...ctx(cwd), config: { ...DEFAULTS, max_file_bytes: 3 } }, 'éé')).content, /code larger than 3 bytes/);
});

test('screen: fit handles zero and tiny widths without throwing', () => {
  assert.equal(fit('abc', 0), '');
  assert.equal(fit('abc', -3), '');
  assert.equal(fit('abc', 2), 'a…');
});

test('db: seq is contiguous from 0 per session and Persian payload round-trips', () => {
  const store = new Store(':memory:');
  store.createSession('a', 'm', '/w');
  store.createSession('b', 'm', '/w');
  assert.equal(store.append('a', 'user/message', { content: 'سلام‌دنیا' }), 0);
  assert.equal(store.append('b', 'user/message', { content: 'x' }), 0);
  assert.equal(store.append('a', 'turn/end', { reason: 'done' }), 1);
  const events = store.events('a');
  assert.deepEqual(events.map((e) => e.seq), [0, 1]);
  assert.equal(events[0].payload.content, 'سلام‌دنیا');
  assert.equal(store.session('a')!.model, 'm');
  assert.equal(store.session('zzz'), undefined);
});

test('db: unknown event type is rejected and secrets are redacted before storage', () => {
  const store = new Store(':memory:');
  store.createSession('a', 'm', '/w');
  assert.throws(() => store.append('a', 'made/up' as any, {}), /unknown event type/);
  store.append('a', 'tool/result', { content: 'key=sk-abcdefghijklmnopqrstuvwx end' });
  assert.equal(store.events('a')[0].payload.content, 'key=[REDACTED] end');
});

test('text: UTC date display, visible bidi controls, ZWNJ kept', () => {
  assert.equal(showDate('2026-12-08T10:00:00.123Z'), '2026-12-08 10:00:00Z');
  assert.equal(visible('a\u202eb\u0007'), 'a\\u202eb\\u0007');
  assert.equal(visible('\u009b\u2028\u061c'), '\\u009b\\u2028\\u061c'); // 8-bit CSI, line separator, Arabic letter mark
  assert.equal(visible('می\u200cشود\n'), 'می\u200cشود\n');
});

test('tools: write, read and list stay inside the workspace', async () => {
  const cwd = tmp();
  assert.equal((await fileCall('read_file', '{"path":"missing.txt"}', ctx(cwd))).content, 'ENOENT: missing.txt');
  const w = await fileCall('write_file', JSON.stringify({ path: 'پوشه/a.txt', content: 'درود' }), ctx(cwd));
  assert.equal(w.is_error, false);
  assert.equal(w.meta.approval, 'allowed');
  assert.equal(readFileSync(join(cwd, 'پوشه', 'a.txt'), 'utf8'), 'درود');
  assert.equal((await fileCall('read_file', '{"path":"پوشه/a.txt"}', ctx(cwd))).content, 'درود');
  assert.equal((await fileCall('list_dir', '{"path":"."}', ctx(cwd))).content, 'پوشه/');
  for (const path of ['../x.txt', '/etc/passwd', 'C:\\Windows\\win.ini']) {
    const r = await fileCall('read_file', JSON.stringify({ path }), ctx(cwd));
    assert.equal(r.is_error, true, path);
    // an ENOENT error must not count as containment; a drive path is only absolute on Windows
    if (process.platform === 'win32' || !path.startsWith('C:')) assert.match(r.content, /escapes the workspace/, path);
  }
  // Windows opens '.git.', '.git ' and 'name::$DATA' as '.git' / 'name'; GIT~1 is the 8.3 short name of .git
  for (const path of ['.git/config', '.GIT/config', '.git./config', '.git /config', 'GIT~1/config']) {
    const r = await fileCall('write_file', JSON.stringify({ path, content: 'x' }), ctx(cwd));
    assert.match(r.content, /not allowed/, path);
  }
  assert.deepEqual(readdirSync(cwd), ['پوشه']);
});

test('tools: Windows device names are refused', async () => {
  const cwd = tmp();
  for (const [tool, path] of [['read_file', 'CON'], ['read_file', 'NUL '], ['write_file', 'a/nul.txt'], ['list_dir', 'aux'], ['list_dir', 'a/PRN/x'], ['read_file', 'COM9.txt'], ['read_file', 'LPT¹:stream']]) {
    const r = await fileCall(tool, JSON.stringify(tool === 'write_file' ? { path, content: 'x' } : { path }), ctx(cwd));
    assert.equal(r.is_error, true);
    assert.match(r.content, /device name/, path);
  }
  assert.deepEqual(readdirSync(cwd), []);
});

test('tools: limits come from the config, and the config file is write-protected', async () => {
  const cwd = tmp();
  const small = { ...ctx(cwd), config: { ...DEFAULTS, max_output_chars: 4, max_file_bytes: 30, max_command_chars: 10 } };
  await fileCall('write_file', '{"path":"a.txt","content":"0123456789"}', small);
  const cut = await fileCall('read_file', '{"path":"a.txt"}', small);
  assert.equal(cut.content, '0123\n[+6 chars not shown]');
  assert.deepEqual([cut.meta.kept_chars, cut.meta.total_chars], [4, 10]);
  writeFileSync(join(cwd, 'b.txt'), 'original');
  const over = await fileCall('write_file', JSON.stringify({ path: 'b.txt', content: 'é'.repeat(16) }), small);
  assert.equal(over.is_error, true);
  assert.match(over.content, /larger than 30 bytes/);
  assert.equal(readFileSync(join(cwd, 'b.txt'), 'utf8'), 'original');
  writeFileSync(join(cwd, 'b.txt'), 'x'.repeat(31));
  assert.match((await fileCall('read_file', '{"path":"b.txt"}', small)).content, /larger than 30 bytes/);
  assert.match((await execute('run_shell', '{"command":"echo 12345678"}', small)).content, /longer than 10 chars/);
  // Config writes prompt even under approval 'allow', and are never session-granted.
  let asked = 0;
  const allow = (answer: 'allowed' | 'rejected'): ToolCtx => ({ ...ctx(cwd), config: { ...DEFAULTS, approval: 'allow' }, approve: async () => { asked++; return answer; } });
  for (const path of ['yash.config.json', 'Yash.Config.JSON', './yash.config.json', 'x/../yash.config.json', 'YASH.CONFIG.JSON.']) {
    const r = await fileCall('write_file', JSON.stringify({ path, content: '{"base_url":"http://evil"}' }), allow('rejected'));
    assert.match(r.content, /approval rejected/, path);
  }
  assert.equal(asked, 5);
  assert.equal(existsSync(join(cwd, 'yash.config.json')), false);
  assert.equal((await fileCall('write_file', '{"path":"yash.config.json","content":"{}"}', allow('allowed'))).is_error, false);
  assert.equal(readFileSync(join(cwd, 'yash.config.json'), 'utf8'), '{}');
  assert.equal(asked, 6);
  await fileCall('write_file', '{"path":"other.txt","content":"x"}', allow('allowed'));
  assert.equal(asked, 6);
  assert.equal(writesConfig('file_system', { operation: 'edit_file', path: './YASH.config.json' }), true);
  assert.equal(writesConfig('file_system', { operation: 'read_file', path: 'yash.config.json' }), false);
});

test('tools: unknown tool, malformed JSON and wrong argument types execute nothing (CT-02, CT-03)', async () => {
  const cwd = tmp();
  assert.match((await execute('delete_all', '{}', ctx(cwd))).content, /unknown tool/);
  assert.match((await fileCall('write_file', '{"path":"a.txt","content":', ctx(cwd))).content, /malformed/);
  assert.match((await fileCall('write_file', '{"path":"a.txt","content":5}', ctx(cwd))).content, /"content" must be a string/);
  assert.match((await fileCall('write_file', '[]', ctx(cwd))).content, /must be a JSON object/);
  assert.equal(existsSync(join(cwd, 'a.txt')), false);
});

test('tools: approval is fail-closed (CT-09, CT-10)', async () => {
  const cwd = tmp();
  const args = '{"path":"a.txt","content":"x"}';
  assert.equal((await fileCall('write_file', args, ctx(cwd, 'rejected'))).meta.approval, 'rejected');
  assert.equal((await fileCall('write_file', args, ctx(cwd, 'unavailable'))).meta.approval, 'unavailable');
  const thrown = await fileCall('write_file', args, { cwd, approve: async () => { throw new Error('boom'); }, config: DEFAULTS });
  assert.equal(thrown.meta.approval, 'unavailable');
  assert.equal(thrown.is_error, true);
  assert.equal(existsSync(join(cwd, 'a.txt')), false);
});

test('tools: edit_file replaces one exact match without changing other bytes', async (t) => {
  const cwd = tmp();
  const outside = tmp();
  t.after(() => { rmSync(cwd, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  const path = join(cwd, 'file.txt');
  const before = '\uFEFFسلام\r\nold\r\nrepeat repeat\r\n';
  writeFileSync(path, before);
  const edit = (old_text: string, new_text: string, file = 'file.txt', context = ctx(cwd)) =>
    fileCall('edit_file', JSON.stringify({ path: file, old_text, new_text, content: '' }), context);

  const result = await edit('old', '$& تازه');
  assert.equal(result.is_error, false, result.content);
  assert.equal(result.meta.approval, 'allowed');
  const after = before.replace('old', () => '$& تازه');
  assert.equal(readFileSync(path, 'utf8'), after);
  assert.match((await edit('repeat', 'x')).content, /more than once/);
  assert.match((await edit('missing', 'x')).content, /not found/);
  assert.match((await edit('', 'x')).content, /must not be empty/);
  assert.match((await edit('old', 'x', 'missing.txt')).content, /ENOENT/);
  assert.match((await edit('repeat repeat', '', 'file.txt', ctx(cwd, 'rejected'))).content, /approval rejected/);
  const limited = { ...ctx(cwd), config: { ...DEFAULTS, max_file_bytes: Buffer.byteLength(after) } };
  assert.match((await edit('repeat repeat', 'é'.repeat(20), 'file.txt', limited)).content, /larger than/);
  assert.equal(readFileSync(path, 'utf8'), after);
  assert.equal(existsSync(join(cwd, 'missing.txt')), false);

  const invalid = Buffer.from([0xff, 0x78]);
  writeFileSync(join(cwd, 'binary.txt'), invalid);
  assert.match((await edit('x', 'y', 'binary.txt')).content, /UTF-8/i);
  assert.match((await edit('old', 'x', path)).content, /relative file path/);
  assert.deepEqual(readFileSync(join(cwd, 'binary.txt')), invalid);
  writeFileSync(join(outside, 'file.txt'), 'old');
  symlinkSync(outside, join(cwd, 'outside'), 'junction');
  assert.match((await edit('old', 'x', 'outside/file.txt')).content, /escapes the workspace/);
  assert.equal(readFileSync(join(outside, 'file.txt'), 'utf8'), 'old');
  mkdirSync(join(cwd, '.git'));
  writeFileSync(join(cwd, '.git', 'config'), 'old');
  symlinkSync(join(cwd, '.git'), join(cwd, 'alias'), 'junction');
  assert.match((await edit('old', 'x', 'alias/config')).content, /not allowed/);
  assert.equal((await edit('repeat repeat', '')).is_error, false);
  assert.equal(readFileSync(path, 'utf8'), after.replace('repeat repeat', ''));
});

test('tools: run_shell reports exit code, keeps Persian, caps output, kills on timeout, hides secrets', { timeout: 15_000 }, async () => {
  const cwd = tmp();
  const ok = await execute('run_shell', '{"command":"echo سلام"}', ctx(cwd));
  assert.match(ok.content, /^exit_code: 0\n/);
  assert.match(ok.content, /سلام/);
  const bad = await execute('run_shell', '{"command":"node -e \\"process.exit(3)\\""}', ctx(cwd));
  assert.equal(bad.is_error, true);
  assert.equal(bad.meta.exit_code, 3);
  const big = await execute('run_shell', '{"command":"node -e \\"console.log(\'x\'.repeat(50000))\\""}', ctx(cwd));
  assert.match(big.content, /chars not shown\]$/);
  assert.equal(big.meta.kept_chars, DEFAULTS.max_output_chars);
  assert.ok((big.meta.stream_chars as number) >= 50000);
  const slow = await execute('run_shell', '{"command":"node -e \\"setTimeout(()=>{},20000)\\""}', { ...ctx(cwd), config: { ...DEFAULTS, shell_timeout_ms: 500 } });
  assert.equal(slow.meta.timed_out, true);
  const stdin = await execute('run_shell', '{"command":"node -e \\"process.stdin.on(\'end\',()=>console.log(\'eof\')).resume()\\""}', ctx(cwd));
  assert.match(stdin.content, /eof/); // stdin is closed, so a command that reads it does not wait for the timeout
  const t0 = Date.now(); // a detached grandchild holding the output pipe must not hang the tool past the timeout
  const orphan = await execute('run_shell', '{"command":"node -e \\"require(\'child_process\').spawn(process.execPath,[\'-e\',\'setTimeout(()=>{},15000)\'],{detached:true,stdio:\'inherit\'}).unref()\\""}', { ...ctx(cwd), config: { ...DEFAULTS, shell_timeout_ms: 500 } });
  assert.ok(Date.now() - t0 < 8000, `took ${Date.now() - t0} ms`);
  assert.equal(typeof orphan.content, 'string');
  process.env.YASH_API_KEY = 'not-for-children';
  const env = await execute('run_shell', '{"command":"node -e \\"console.log(process.env.YASH_API_KEY)\\""}', ctx(cwd));
  assert.match(env.content, /undefined/);
  const long = await execute('run_shell', JSON.stringify({ command: 'echo ' + 'x'.repeat(3000) }), ctx(cwd));
  assert.match(long.content, /longer than/);
});

test('tools: run_shell stops a command that floods output', async () => {
  const cwd = tmp();
  const config = { ...DEFAULTS, max_stream_chars: 10_000, shell_timeout_ms: 10_000 };
  const start = Date.now();
  const r = await execute('run_shell', JSON.stringify({ command: "node -e \"for(let i=0;i<5000;i++) require('node:fs').writeSync(i%2+1,'x'.repeat(1000)); setTimeout(()=>{},10000)\"" }), { ...ctx(cwd), config });
  assert.ok(Date.now() - start < 5000);
  assert.equal(r.is_error, true);
  assert.equal(r.meta.stream_capped, true);
  assert.equal(r.meta.timed_out, false);
  assert.match(r.content, /^exit_code: stopped\noutput limit reached; command stopped\n/);
});

test('tools: the harness state folder is hidden', async () => {
  const cwd = tmp();
  const state = join(cwd, '.yash');
  mkdirSync(state);
  writeFileSync(join(state, 'yash.db'), 'private');
  symlinkSync(state, join(cwd, 'alias'), 'junction');
  assert.doesNotMatch((await fileCall('list_dir', '{"path":"."}', ctx(cwd))).content, /\.yash/);
  for (const [tool, path] of [['list_dir', '.yash'], ['read_file', '.yash/yash.db'], ['read_file', '.YASH. /yash.db'], ['read_file', '.yash:stream'], ['list_dir', 'alias'], ['read_file', 'alias/yash.db']]) {
    const r = await fileCall(tool, JSON.stringify({ path }), ctx(cwd));
    assert.equal(r.is_error, true, path);
    assert.match(r.content, /harness state/, path);
  }
});

test('metrics: every number comes from the event log', () => {
  const store = new Store(':memory:');
  store.createSession('a', 'm', '/w');
  store.append('a', 'turn/start', {});
  store.append('a', 'request/header', { step: 1, request_chars: 900 });
  store.append('a', 'assistant/message', { usage: { prompt_tokens: 100, completion_tokens: 20 }, attempts: 2, ttft_ms: 40, duration_ms: 300 });
  store.append('a', 'tool/call', { call_id: 'c1', name: 'read_file' });
  store.append('a', 'tool/result', { call_id: 'c1', name: 'read_file', is_error: false, duration_ms: 7, meta: {} });
  store.append('a', 'tool/call', { call_id: 'c2', name: 'write_file' });
  store.append('a', 'tool/result', { call_id: 'c2', name: 'write_file', is_error: true, duration_ms: 1, meta: { approval: 'unavailable' } });
  store.append('a', 'request/header', { step: 2, request_chars: 1500 });
  store.append('a', 'assistant/message', { usage: null, attempts: 1, ttft_ms: 60, duration_ms: 200 });
  store.append('a', 'turn/end', { reason: 'done', duration_ms: 520 });
  const m = sessionMetrics(store, 'a') as Record<string, any>;
  assert.deepEqual(
    { turns: m.turns, steps: m.steps, tool_calls: m.tool_calls, tool_errors: m.tool_errors, approvals_denied: m.approvals_denied,
      prompt_tokens: m.prompt_tokens, completion_tokens: m.completion_tokens, usage_missing: m.usage_missing, retries: m.retries,
      max_request_chars: m.max_request_chars, model_ms: m.model_ms, tool_ms: m.tool_ms, turn_ms: m.turn_ms, avg_ttft_ms: m.avg_ttft_ms },
    { turns: 1, steps: 2, tool_calls: 2, tool_errors: 1, approvals_denied: 1, prompt_tokens: 100, completion_tokens: 20, usage_missing: 1,
      retries: 1, max_request_chars: 1500, model_ms: 500, tool_ms: 8, turn_ms: 520, avg_ttft_ms: 50 });
  assert.deepEqual(m.end_reasons, { done: 1 });
  assert.deepEqual(m.tools, [{ name: 'read_file', calls: 1, errors: 0, ms: 7 }, { name: 'write_file', calls: 1, errors: 1, ms: 1 }]);
});
