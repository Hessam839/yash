import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { startSession } from '../src/loop.ts';
import { HttpProvider, ScriptedProvider, type ScriptStep } from '../src/provider.ts';
import { openai } from '../src/openai.ts';
import { MIN_COLS, MIN_ROWS, SIDE_WIDTH, bodyRows, chatRows, composer, fit, frame, width, wrap, type View } from '../src/screen.ts';
import { runTui } from '../src/tui.ts';

const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
const VIEW: View = {
  head: 'scripted  ·  /w', summary: 'turns: 1 · tool errors: 1',
  side: [{ text: 'turns: 1', tone: 'plain' }, { text: 'tool errors: 1', tone: 'error' }],
  chat: [{ text: 'you> hello', tone: 'plain' }, { text: '> tool list_dir {"path":"."}', tone: 'tool' }, { text: 'a'.repeat(300), tone: 'plain' }],
  input: 'you> ', hint: 'Enter send',
};

test('screen: every row is exactly the terminal width, at every size and layout', () => {
  for (const [cols, rows] of [[120, 30], [80, 24], [79, 24], [60, 15], [MIN_COLS, MIN_ROWS], [30, 8]]) {
    const lines = frame(VIEW, cols, rows);
    assert.equal(lines.length, rows, `${cols}x${rows}`);
    for (const l of lines) assert.equal(width(plain(l)), cols, `${cols}x${rows}: "${plain(l)}"`);
  }
  const wide = frame(VIEW, 120, 30).map(plain);
  assert.ok(wide.slice(1, -3).every((l) => l[120 - SIDE_WIDTH - 1] === '│'), 'the divider stays in one column');
  assert.match(wide[0], /^  YASH  scripted/);
  assert.match(wide[1], /^  you> hello.*│  turns: 1/);
  const narrow = frame(VIEW, 60, 15).map(plain);
  assert.match(narrow[1], /^  turns: 1 · tool errors: 1/); // the side panel collapses into one row
  assert.match(frame(VIEW, 30, 8).map(plain)[0], /^terminal too small/);
});

test('screen: empty chat offers a next step and long composer keeps its cursor inside the gutter', () => {
  const input = 'you> ' + 'x'.repeat(80) + 'e\u0301';
  const lines = frame({ ...VIEW, chat: [], input }, MIN_COLS, MIN_ROWS).map(plain);
  assert.ok(lines.some((line) => line.includes('Start a conversation')));
  assert.match(lines.at(-2)!, /^  …x+e\u0301  $/u);
  assert.equal(composer(input, MIN_COLS).column, MIN_COLS - 1);
  assert.equal(composer('you> e\u0301', MIN_COLS).column, 9);
});

test('screen: newest chat lines stay at the bottom; text is wrapped, cut and made safe', () => {
  const lines = frame({ ...VIEW, chat: Array.from({ length: 50 }, (_, i) => ({ text: `line ${i}`, tone: 'plain' as const })) }, 80, 24).map(plain);
  assert.match(lines.at(-4)!, /  line 49 /);
  assert.deepEqual(wrap('abcdef\nxy', 4), ['abcd', 'ef', 'xy']);
  assert.deepEqual(wrap('\x1b[2Jboom', 40), ['\\u001b[2Jboom']); // model output cannot send escape codes
  assert.equal(fit('abcdef', 4), 'abc…');
  assert.equal(fit('ab', 4), 'ab  ');
  assert.equal(width('می\u200cشود'), 5); // five letters; ZWNJ takes no cell
});

test('screen: a fixed top row shows older chat lines; it is clamped to the chat', () => {
  const v = { ...VIEW, chat: Array.from({ length: 50 }, (_, i) => ({ text: `line ${i}`, tone: 'plain' as const })) };
  assert.equal(bodyRows(80, 24), 20);
  assert.equal(chatRows(v.chat, 80), 50);
  const mid = frame({ ...v, top: 20 }, 80, 24).map(plain);
  assert.match(mid[1], /  line 20 /);
  assert.match(mid.at(-4)!, /  line 39 /);
  assert.match(frame({ ...v, top: -5 }, 80, 24).map(plain)[1], /  line 0 /);
  assert.match(frame({ ...v, top: 999 }, 80, 24).map(plain).at(-4)!, /  line 49 /);
});

function terminal(cols = 100, rows = 30) {
  const input = Object.assign(new EventEmitter(), { raw: [] as boolean[], setRawMode(r: boolean) { this.raw.push(r); }, setEncoding() {}, resume() {}, pause() {} });
  const output = Object.assign(new EventEmitter(), { columns: cols, rows, data: '', write(s: string) { this.data += s; return true; } });
  return { input, output, keys: (s: string) => input.emit('data', s) };
}
function session(steps: ScriptStep[]) {
  const cwd = mkdtempSync(join(tmpdir(), 'yash-tui-'));
  const store = new Store(':memory:');
  const provider = new ScriptedProvider(steps);
  return { cwd, store, opts: { store, provider, sessionId: startSession(store, provider.model, cwd), cwd, config: DEFAULTS } };
}
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(check(), `timed out waiting for: ${what}`);
}

async function bounded<T>(promise: Promise<T>, what: string, ms = 2_500): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out waiting for: ${what}`)), ms); }),
    ]);
  } finally {
    clearTimeout(timer!);
  }
}

test('tui: SIGTERM and SIGHUP restore the terminal even if output fails', async (ctx) => {
  const exit = ctx.mock.method(process, 'exit', () => undefined);
  for (const [signal, code] of [['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    const s = session([]);
    const t = terminal();
    const before = process.listenerCount(signal);
    const done = runTui(t.input, t.output, s.opts);
    const write = t.output.write.bind(t.output);
    t.output.write = (value) => { write(value); throw Error('output disconnected'); };
    process.listeners(signal).at(-1)!(signal);
    await done;
    assert.equal(exit.mock.calls.at(-1)?.arguments[0], code);
    assert.match(t.output.data, /\x1b\[\?1049l$/);
    assert.deepEqual(t.input.raw, [true, false]);
    assert.equal(process.listenerCount(signal), before);
    s.store.close();
  }
});

test('tui: edit a draft before submitting', async () => {
  const s = session([{ content: 'STATUS: DONE' }]);
  const t = terminal();
  const done = runTui(t.input, t.output, s.opts);
  t.keys('a😀c\x1b[D\x7fb\x1b[H\x1b[C\x1b[3~B\x1b[F!');
  await until(() => plain(t.output.data).includes('you> aBc!'), 'edited draft');
  assert.equal(s.store.events(s.opts.sessionId).length, 1);
  t.keys('\r');
  await until(() => plain(t.output.data).includes('[done | 1 steps]'), 'turn ended');
  assert.equal(s.store.events(s.opts.sessionId).find(e => e.type === 'user/message')?.payload.content, 'aBc!');
  t.keys('/exit\r');
  await done;
  s.store.close();
});

test('tui: loaded and live transcripts group turns, streamed replies and tools', async () => {
  const s = session([{ content: 'one\nSTATUS: DONE' }, { tool_calls: [{ name: 'list_dir', arguments: { path: '.' } }] },
    { content: 'two\nSTATUS: DONE' }]);
  const t = terminal(100, 40);
  const done = runTui(t.input, t.output, s.opts);
  const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  t.keys('/name first\rfirst\r');
  await until(() => last().includes('assistant> one'), 'first reply');
  t.keys('second\r');
  await until(() => last().includes('[done | 2 steps]'), 'second turn');
  const group = /you> first.*assistant> one.*────────────────────────.*you> second.*> tool list_dir.*assistant> two/s;
  assert.match(last(), group);
  assert.equal(last().match(/assistant>/g)?.length, 2);
  assert.equal(last().match(/─{24}(?!─)/g)?.length, 2); // one turn divider and one composer border
  t.keys('/new\r/load first\r');
  await until(() => last().includes('Loaded session:'), 'session loaded');
  assert.match(last(), group);
  assert.equal(last().match(/assistant>/g)?.length, 2);
  t.keys('/exit\r');
  await done;
  s.store.close();
});

test('tui: a turn streams into the chat, the side panel counts it, and the terminal is restored on /exit', async () => {
  const s = session([{ tool_calls: [{ name: 'list_dir', arguments: { path: '.' } }] }, { content: 'Two files.\nSTATUS: DONE', usage: { prompt_tokens: 50, completion_tokens: 7 } }]);
  const t = terminal();
  const done = runTui(t.input, t.output, { ...s.opts, config: { ...s.opts.config, provider_name: 'Example Gateway' } });
  assert.match(t.output.data, /\x1b\[\?1049h/); // alternate screen
  t.keys('list files\r');
  await until(() => plain(t.output.data).includes('[done | 2 steps]'), 'turn end');
  await until(() => plain(t.output.data).includes('input tokens: 50'), 'side panel update');
  assert.match(plain(t.output.data), /Context: no estimate/);
  const screen = plain(t.output.data);
  for (const part of ['scripted  ·  Example Gateway  ·', 'you> list files', '> tool list_dir', 'ok (', 'Two files.', 'STATUS: DONE', 'tool calls: 1', '\x1b[?2026h'].map(plain))
    assert.ok(screen.includes(part) || t.output.data.includes(part), part);
  t.keys('/exit\r');
  await done;
  assert.ok(t.output.data.endsWith('\x1b[?25h\x1b[?1049l'), 'main screen restored');
  assert.deepEqual(t.input.raw, [true, false]);
  assert.equal(t.input.listenerCount('data') + t.output.listenerCount('resize'), 0);
});

test('tui: approval is asked in the chat; "n" or any other key refuses (fail-closed), "y" allows', async () => {
  const write = (name: string): ScriptStep => ({ tool_calls: [{ name: 'write_file', arguments: { path: name, content: 'x' } }] });
  const s = session([write('no.txt'), { content: 'STATUS: BLOCKED refused' }, write('yes.txt'), { content: 'STATUS: DONE' }]);
  const t = terminal();
  const done = runTui(t.input, t.output, s.opts);
  t.keys('first\r');
  await until(() => plain(t.output.data).includes('? allow write_file'), 'approval question');
  await until(() => plain(t.output.data).includes('[y/N] '), 'approval prompt');
  t.keys('q');
  await until(() => plain(t.output.data).includes('[blocked: refused | 2 steps]'), 'first turn end');
  assert.equal(existsSync(join(s.cwd, 'no.txt')), false);
  assert.match(plain(t.output.data), /approval rejected/);
  // every frame repaints the whole chat, so count only output drawn after the second prompt; '[y/N] ' is the
  // input line, which shows only while an approval waits (counting questions raced with repaints of the first)
  const mark = t.output.data.length;
  t.keys('second\r');
  await until(() => plain(t.output.data.slice(mark)).includes('[y/N] '), 'second approval');
  t.keys('y');
  await until(() => plain(t.output.data).includes('[done | 2 steps]'), 'second turn end');
  assert.equal(readFileSync(join(s.cwd, 'yes.txt'), 'utf8'), 'x');
  t.keys('\x04'); // Ctrl+D quits when idle
  await done;
});

test('tui: /approve changes the policy for subsequent turns without reaching the model', async () => {
  const write = (path: string): ScriptStep => ({ tool_calls: [{ name: 'write_file', arguments: { path, content: 'x' } }] });
  const s = session([write('deny.txt'), { content: 'STATUS: DONE' }, write('allow.txt'), { content: 'STATUS: DONE' }]);
  const t = terminal();
  const done = runTui(t.input, t.output, s.opts);
  const events = () => s.store.events(s.opts.sessionId);
  try {
    t.keys('/approve\r');
    await until(() => plain(t.output.data).includes('Approval mode: ask'), 'initial mode');
    t.keys('/approve disable\r/approve invalid\rfirst\r');
    await until(() => events().filter((e) => e.type === 'turn/end').length === 1, 'disabled turn end');
    assert.equal(existsSync(join(s.cwd, 'deny.txt')), false);
    t.keys('/approve allow\rsecond\r');
    await until(() => events().filter((e) => e.type === 'turn/end').length === 2, 'allowed turn end');
    assert.equal(readFileSync(join(s.cwd, 'allow.txt'), 'utf8'), 'x');
    assert.deepEqual(events().filter((e) => e.type === 'turn/start').map((e) => e.payload.config.approval), ['disable', 'allow']);
    assert.deepEqual(events().filter((e) => e.type === 'user/message').map((e) => e.payload.content), ['first', 'second']);
  } finally {
    await until(() => { t.keys('/exit\r'); return t.input.listenerCount('data') === 0; }, 'terminal closed');
    await done;
    s.store.close();
  }
});

test('tui: Ctrl+C cancels a waiting turn and refuses its tool; Ctrl+C when idle quits', async () => {
  const s = session([{ tool_calls: [{ name: 'run_shell', arguments: { command: 'echo hi' } }] }]);
  const t = terminal();
  const done = runTui(t.input, t.output, s.opts);
  t.keys('go\r');
  await until(() => plain(t.output.data).includes('[y/N] '), 'approval prompt');
  t.keys('\x03');
  await until(() => plain(t.output.data).includes('[cancelled'), 'cancelled turn');
  const events = s.store.events(s.opts.sessionId);
  assert.equal(events.findLast((e) => e.type === 'turn/end')!.payload.reason, 'cancelled');
  assert.equal(events.find((e) => e.type === 'tool/result')!.payload.meta.approval, 'rejected');
  t.keys('\x03');
  await done;
});

test('tui: a long reply can be scrolled with PgUp/PgDn, arrows (= mouse wheel) and Home/End', async () => {
  const long = Array.from({ length: 80 }, (_, i) => `row ${i}`).join('\n');
  const s = session([{ content: long + '\nSTATUS: DONE' }]);
  const t = terminal(100, 30); // 26 chat rows; the chat is 83 rows: prompt, 80 reply rows, STATUS, turn end
  const done = runTui(t.input, t.output, s.opts);
  assert.match(t.output.data, /\x1b\[\?1007h/); // alternate scroll: the terminal sends the wheel as arrow keys, text selection keeps working
  t.keys('long\r');
  await until(() => plain(t.output.data).includes('[done | 1 steps]'), 'turn end');
  const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  const step = async (keys: string, what: string, top: RegExp, bottom: RegExp) => {
    t.keys(keys);
    await until(() => top.test(last()) && bottom.test(last()), what);
  };
  await step('\x1b[5~', 'page up (25 rows)', /  row 31 /, /  row 56 /);
  assert.match(last(), /25 lines below/);
  await step('\x1b[A\x1b[A', 'two arrows in one chunk (3 rows each, one wheel notch)', /  row 25 /, /  row 50 /);
  await step('\x1b[H', 'Home', /  you> long /, /  row 24 /);
  await step('\x1b[B\x1b[B\x1b[B', 'three arrows down', /  row 8 /, /  row 33 /);
  await step('\x1b[6~', 'page down', /  row 33 /, /  row 58 /);
  await step('\x1b[F', 'End', /  row 56 /, /  \[done \| 1 steps\]/);
  assert.doesNotMatch(last(), /lines below/);
  t.keys('/exit\r');
  await done;
  assert.ok(t.output.data.endsWith('\x1b[?1007l\x1b[?25h\x1b[?1049l'), 'scroll mode switched off on exit');
});

test('tui: while scrolled up, new output does not move the view, and scroll keys never answer an approval', async () => {
  const s = session([{ content: Array.from({ length: 60 }, (_, i) => `a${i}`).join('\n') + '\nSTATUS: DONE' },
    { tool_calls: [{ name: 'write_file', arguments: { path: 'x.txt', content: 'x' } }] }, { content: 'second\nSTATUS: DONE' }]);
  const t = terminal(100, 30);
  const done = runTui(t.input, t.output, s.opts);
  const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  t.keys('one\r');
  await until(() => plain(t.output.data).includes('[done | 1 steps]'), 'first turn');
  t.keys('go\r');
  await until(() => last().includes('[y/N] '), 'approval waits');
  t.keys('\x1b[5~');
  await until(() => /  a19 /.test(last()) && /  a44 /.test(last()), 'scrolled into the first reply');
  assert.equal(existsSync(join(s.cwd, 'x.txt')), false);
  assert.match(last(), /\[y\/N\] /); // PgUp was a scroll, not a "no"
  t.keys('y');
  await until(() => s.store.events(s.opts.sessionId).filter((e) => e.type === 'turn/end').length === 2, 'second turn');
  await until(() => !last().includes('[y/N] '), 'repaint after the turn');
  assert.match(last(), /  a19 /);
  assert.match(last(), /  a44 /);
  assert.doesNotMatch(last(), /  assistant> second /);
  t.keys('\x1b[F');
  await until(() => /  assistant> second /.test(last()), 'End shows the new reply');
  t.keys('/exit\r');
  await done;
});

test('tui: a resize redraws at the new size and a too-small terminal gets a message, not a broken layout', async () => {
  const s = session([]);
  const t = terminal();
  const done = runTui(t.input, t.output, s.opts);
  await until(() => plain(t.output.data).includes('turns: 0'), 'first frame');
  Object.assign(t.output, { columns: 30, rows: 8, data: '' });
  t.output.emit('resize');
  await until(() => plain(t.output.data).includes('terminal too small'), 'small-terminal message');
  t.keys('/exit\r');
  await done;
});


test('tui: Tab inserts highlighted commands; Enter runs them and parameter commands leave a draft', async (ctx) => {
  ctx.mock.method(process, 'exit', () => undefined);
  const s = session([{ content: 'provider was called\nSTATUS: DONE' }]);
  const t = terminal();
  const done = runTui(t.input, t.output, s.opts);
  const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  const calls = () => s.store.events(s.opts.sessionId).filter((e) => e.type === 'turn/start').length;
  try {
    t.keys('/');
    await until(() => /> \/model  Choose model/.test(last()), 'model highlighted in slash menu');
    let before = t.output.data.length;
    t.keys('\t');
    await until(() => t.output.data.length > before, 'Tab repaint');
    assert.match(last(), /you> \/model\s/, 'Tab must insert the highlighted command into the composer');
    assert.doesNotMatch(last(), /Commands \|/);
    assert.doesNotMatch(plain(t.output.data), /Model discovery unavailable/);
    assert.equal(calls(), 0, 'Tab must not dispatch the command');
    assert.equal(s.store.events(s.opts.sessionId).filter((e) => e.type === 'user/message').length, 0);
    t.keys(String.fromCharCode(13));
    await until(() => last().includes('Model discovery unavailable'), 'Enter dispatches inserted model command');
    assert.equal(calls(), 0, 'local command must not reach provider');
    t.keys('/commands' + String.fromCharCode(13));
    await until(() => /> \/model/.test(last()), 'menu reopened');
    t.keys('\x1b[B\x1b[B');
    await until(() => /> \/approve/.test(last()), 'parameter command highlighted');
    before = t.output.data.length;
    t.keys('	');
    await until(() => t.output.data.length > before, 'Tab inserts parameter command');
    assert.match(last(), /you> \/approve /, 'Enter on a parameter command must leave an editable draft');
    t.keys('disable' + String.fromCharCode(13));
    await until(() => last().includes('Approval mode: disable'), 'parameter command submitted');
    assert.equal(calls(), 0);
  } finally {
    // Draft contents and terminal size must not determine whether cleanup can quit.
    process.listeners('SIGTERM').at(-1)!('SIGTERM');
    await bounded(done, 'Tab fixture terminated');
    assert.equal(t.input.listenerCount('data'), 0);
    s.store.close();
  }
});

test('tui: Tab is ignored while approval is pending and on a too-small terminal', async (ctx) => {
  ctx.mock.method(process, 'exit', () => undefined);
  const s = session([
    { tool_calls: [{ name: 'write_file', arguments: { path: 'guard.txt', content: 'x' } }] },
    { content: 'STATUS: BLOCKED refused' },
  ]);
  const t = terminal();
  const done = runTui(t.input, t.output, s.opts);
  const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  const events = () => s.store.events(s.opts.sessionId);
  try {
    t.keys('go' + String.fromCharCode(13));
    await until(() => last().includes('[y/N] '), 'approval waits');
    t.keys('\t');
    await new Promise((r) => setTimeout(r, 30));
    assert.match(last(), /\[y\/N\] /, 'Tab must leave the approval pending');
    assert.equal(events().filter((e) => e.type === 'tool/result').length, 0, 'Tab must not answer approval');
    assert.equal(events().filter((e) => e.type === 'user/message').length, 1);
    t.keys('n');
    await until(() => last().includes('[blocked: refused | 2 steps]'), 'approval refused');
    assert.equal(existsSync(join(s.cwd, 'guard.txt')), false);
    Object.assign(t.output, { columns: 30, rows: 8, data: '' });
    t.output.emit('resize');
    await until(() => last().includes('terminal too small'), 'small terminal');
    t.keys('/' + String.fromCharCode(9));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(events().filter((e) => e.type === 'user/message').length, 1);
    Object.assign(t.output, { columns: 100, rows: 30 });
    t.output.emit('resize');
    await until(() => last().includes('you> /'), 'restored composer');
    assert.doesNotMatch(last(), /you> \/model/, 'Tab at a small size must not insert a command');
  } finally {
    // Cancel a still-pending turn before closing its store, including on assertion failure.
    t.keys('\x03');
    await until(() => events().some((e) => e.type === 'turn/end'), 'approval turn settled');
    if (t.input.listenerCount('data')) process.listeners('SIGTERM').at(-1)!('SIGTERM');
    await bounded(done, 'approval fixture terminated');
    assert.equal(t.input.listenerCount('data'), 0);
    s.store.close();
  }
});

test('tui: discovers startup model budget and switches models without deleting history', async () => {
  const s = session([]);
  const requests: { model: string; max_completion_tokens: number; messages: { content: string }[]; tools: unknown[] }[] = [];
  const catalog: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      catalog.push(req.url!);
      res.end(JSON.stringify(req.url!.includes('after=')
        ? { data: [{ id: 'small', context_window: 4096, max_output_tokens: 256 }, { id: 'unknown' }] }
        : { data: [{ id: 'big', context_length: 64_000 }], has_more: true, last_id: 'big' }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.end('data: {"choices":[{"delta":{"content":"STATUS: DONE"},"finish_reason":"stop"}]}\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const config = { ...DEFAULTS, model: 'big',
    base_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
  const provider = new HttpProvider(openai, config, 'test-key');
  const t = terminal();
  const done = runTui(t.input, t.output, { ...s.opts, config, provider });
  const endCount = () => s.store.events(s.opts.sessionId).filter((e) => e.type === 'turn/end').length;
  const usage = (i: number, budget: number) => {
    const request = requests[i];
    const bytes = Buffer.byteLength(JSON.stringify(request));
    const overhead = 16 * (request.messages.length + request.tools.length + 1);
    const ratio = (bytes + overhead) / budget;
    const filled = Math.floor(ratio * 10);
    return 'Context [' + '#'.repeat(filled) + '-'.repeat(10 - filled) + '] ~' + Math.round(ratio * 100) + '%';
  };
  const old = 'old '.repeat(2000).trim();
  try {
    const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
    await until(() => last().includes('Context: no estimate'), 'no request yet');
    t.keys('/');
    await until(() => last().includes('Commands |'), 'slash opens commands');
    assert.match(last(), /> \/model  Choose model/);
    assert.match(last(), /\/exit  Quit chat/);
    assert.match(last(), /Enter send \| \/commands/);
    await until(() => catalog.length === 2, 'background catalog loaded');
    t.keys('\x1b');
    await until(() => !last().includes('Commands |'), 'Esc closes commands');
    t.keys(old + '\r');
    await until(() => endCount() === 1, 'initial turn');
    await until(() => last().includes(usage(0, 64_000 - DEFAULTS.max_tokens)), 'first request gauge');
    t.keys('/commands\r');
    await until(() => last().includes('Commands |'), 'explicit commands menu');
    t.keys('\x1b[B');
    await until(() => /> \/exit/.test(last()), 'down selects exit');
    t.keys('\x1b[A\r');
    await until(() => plain(t.output.data).includes('Model 1 of 3'), 'model picker');
    assert.deepEqual(catalog, ['/v1/models', '/v1/models?after=big']);
    t.keys('\x1b[F\r');
    await until(() => plain(t.output.data).includes('Set model_context_windows in config.'), 'unknown limit warning');
    assert.equal(provider.model, 'big');
    t.keys('\x1b[A\r');
    await until(() => last().includes('Context: no estimate'), 'model switch clears gauge');
    t.output.columns = MIN_COLS;
    t.output.emit('resize');
    t.keys('short\r');
    await until(() => endCount() === 2, 'small model turn');
    assert.equal(requests[1].model, 'small');
    assert.equal(s.store.events(s.opts.sessionId).findLast((e) => e.type === 'turn/start')!.payload.config.model, 'small');
    assert.equal(requests[1].max_completion_tokens, 256);
    assert.deepEqual(requests[1].messages.slice(1).map((m) => m.content), ['short']);
    await until(() => last().includes(usage(1, 4096 - 256)), 'fitted request gauge in narrow layout');
    t.keys('x'.repeat(4096) + '\r');
    await until(() => last().includes('Context [##########] >100%'), 'oversized current turn gauge');
    assert.equal(requests.length, 2);
    t.keys('/model\r');
    await until(() => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h'))).includes('Model 2 of 3'), 'picker reopened');
    assert.deepEqual(catalog, ['/v1/models', '/v1/models?after=big']);
    t.keys('\x1b[A\rmore\r');
    await until(() => endCount() === 4, 'big model turn');
    assert.equal(requests[2].model, 'big');
    assert.equal(requests[2].max_completion_tokens, DEFAULTS.max_tokens);
    assert.equal(requests[2].messages[1].content, old);
  } finally {
    t.keys('\x1b\x03');
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await until(() => {
      t.keys('/exit\r');
      return t.input.listenerCount('data') === 0;
    }, 'terminal closed');
    await done;
    s.store.close();
  }
});
