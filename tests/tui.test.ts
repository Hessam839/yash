import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { startSession } from '../src/loop.ts';
import { HttpProvider, ScriptedProvider, type ScriptStep } from '../src/provider.ts';
import { openai } from '../src/openai.ts';
import { anthropic } from '../src/anthropic.ts';
import { MIN_COLS, MIN_ROWS, SIDE_WIDTH, bodyRows, chatRows, composer, fit, frame, width, wrap, type View } from '../src/screen.ts';
import { runTui } from '../src/tui.ts';

const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
const VIEW: View = {
  head: 'scripted  ·  /w', summary: 'turns: 1 · tool errors: 1',
  side: [{ text: 'turns: 1', tone: 'plain' }, { text: 'tool errors: 1', tone: 'error' }],
  chat: [{ text: 'you> hello', tone: 'plain' }, { text: '> tool file_system {"path":"."}', tone: 'tool' }, { text: 'a'.repeat(300), tone: 'plain' }],
  input: 'you> ', hint: 'Enter send',
};

test('screen: every row is exactly the terminal width, at every size and layout', () => {
  for (const [cols, rows] of [[120, 30], [80, 24], [79, 24], [60, 15], [MIN_COLS, MIN_ROWS], [30, 8]]) {
    const lines = frame(VIEW, cols, rows);
    assert.equal(lines.length, rows, `${cols}x${rows}`);
    for (const l of lines) assert.equal(width(plain(l)), cols, `${cols}x${rows}: "${plain(l)}"`);
  }
  const wide = frame(VIEW, 120, 30).map(plain);
  const sideColumn = 120 - SIDE_WIDTH - 1;
  assert.ok(wide.slice(2, -3).every((l) => l[sideColumn] === '│'), 'the divider stays in one column');
  assert.match(wide[0], /^  YASH  scripted/);
  assert.equal(wide[1], '─'.repeat(sideColumn) + '┬' + '─'.repeat(SIDE_WIDTH));
  assert.match(wide[2], /^  you> hello.*│  turns: 1/);
  const narrow = frame(VIEW, 60, 15).map(plain);
  assert.match(narrow[1], /^  turns: 1 · tool errors: 1/); // the side panel collapses into one row
  assert.equal(narrow[2], '─'.repeat(60));
  assert.match(frame(VIEW, 30, 8).map(plain)[0], /^terminal too small/);
});

test('screen: sidebar column does not depend on terminal Unicode width', () => {
  const cols = 80;
  const text = 'می\u200cشود ه\u0654'.repeat(10);
  const lines = frame({ ...VIEW, chat: [{ text, tone: 'tool' }] }, cols, 24);
  const gutterColumn = cols - SIDE_WIDTH - 2;
  for (const [i, line] of lines.slice(2, -3).entries()) {
    assert.ok(line.includes(`\x1b[${i + 3};${gutterColumn}H  \x1b[90m│`));
  }
  assert.ok(lines[2].includes('می\u200cشود ه\u0654'), 'chat text stays intact');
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
  assert.equal(bodyRows(80, 24), 19);
  assert.equal(chatRows(v.chat, 80), 50);
  const mid = frame({ ...v, top: 20 }, 80, 24).map(plain);
  assert.match(mid[2], /  line 20 /);
  assert.match(mid.at(-4)!, /  line 38 /);
  assert.match(frame({ ...v, top: -5 }, 80, 24).map(plain)[2], /  line 0 /);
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

test('tui: mode keys preserve Enter and restricted turns cannot invoke hidden tools', async () => {
  const file = (operation: string) => ({ name: 'file_system', arguments: { operation, path: 'example.txt', ...(operation === 'write_file' && { content: 'changed' }) } });
  const s = session([
    { tool_calls: [file('read_file'), file('write_file'), { name: 'load_capabilities', arguments: { capabilities: ['run_shell'] } }] },
    { content: 'STATUS: DONE' },
    { tool_calls: [{ name: 'run_shell', arguments: { command: 'echo changed>example.txt' } }] },
    { content: 'STATUS: DONE' },
    { tool_calls: [file('read_file')] },
    { content: 'STATUS: DONE' },
    { content: 'STATUS: DONE' },
  ]);
  const t = terminal();
  const done = runTui(t.input, t.output, { ...s.opts, config: { ...DEFAULTS, approval: 'allow' } });
  const events = () => s.store.events(s.opts.sessionId);
  const show = async (mode: string) => until(() => {
    const frame = t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h'));
    return plain(frame).includes(`Mode: ${mode} |`);
  }, `${mode} footer`);
  try {
    writeFileSync(join(s.cwd, 'example.txt'), 'original');
    await show('Build');
    for (const [i, [key, mode]] of [['\x1b[109;5u', 'Plan'], ['\x1d', 'Research'], ['\x1b[109;5u', 'Conversation'], ['\x1d', 'Build']].entries()) {
      t.keys(key);
      await show(mode);
      t.keys('test mode\r');
      await until(() => events().filter(e => e.type === 'turn/end').length === i + 1, `${mode} turn`);
    }
    assert.deepEqual(events().filter(e => e.type === 'turn/start').map(e => e.payload.mode), ['Plan', 'Research', 'Conversation', 'Build']);
    assert.deepEqual(events().filter(e => e.type === 'request/header' && e.payload.step === 1).map(e => e.payload.tools), [
      ['file_system', 'ask_user'], ['file_system', 'ask_user'], [], ['load_capabilities', 'ask_user', 'file_system'],
    ]);
    assert.deepEqual(events().filter(e => e.type === 'tool/result').map(e => !!e.payload.is_error), [false, true, true, true, true]);
    assert.equal(readFileSync(join(s.cwd, 'example.txt'), 'utf8'), 'original');
    assert.match(s.opts.provider.requests[2][0].content, /Mode: Research\./);
    assert.doesNotMatch(s.opts.provider.requests[2][0].content, /Mode: Plan\./);
  } finally {
    t.keys('/exit\r');
    await bounded(done, 'exit after mode test');
    s.store.close();
    rmSync(s.cwd, { recursive: true, force: true });
  }
});

test('tui: attaches image and text drafts, persists sent files, and encodes both APIs', async () => {
  const s = session(Array.from({ length: 4 }, () => ({ content: 'STATUS: DONE' })));
  const t = terminal();
  const done = runTui(t.input, t.output, s.opts);
  try {
    const jpeg = Buffer.from('ffd8ffe00000ffd9', 'hex');
    writeFileSync(join(s.cwd, 'marked up.JPG'), jpeg);
    writeFileSync(join(s.cwd, 'notes.txt'), 'Reference only.');
    t.keys('/attach "marked up.JPG"\r');
    t.keys('Describe the marked area\x07');
    await until(() => s.opts.provider.requests.length === 1, 'queued image prompt');
    t.keys('/attach notes.txt\r');
    t.keys('Review notes\r');
    await until(() => s.opts.provider.requests.length === 2, 'text prompt');
    t.keys('/attach notes.txt\r');
    t.keys('/detach\r');
    t.keys('No file\r');
    await until(() => s.opts.provider.requests.length === 3, 'detached prompt');
    t.keys('/attach notes.txt\r');
    t.keys('/new\r');
    t.keys('New session\r');
    await until(() => s.opts.provider.requests.length === 4, 'new session prompt');
    const requests = s.opts.provider.requests;
    const messages = requests[0];
    const [image, text, bare] = s.store.conversation(s.opts.sessionId).filter((event) => event.type === 'user/message');
    assert.equal(image.payload.attachment.name, 'marked up.JPG');
    assert.equal(image.payload.attachment.data, undefined, 'image bytes stay out of SQLite');
    assert.equal(image.payload.attachment.sha256, createHash('sha256').update(jpeg).digest('hex'));
    assert.ok(existsSync(join(s.cwd, '.yash', 'attachments', image.payload.attachment.sha256 + '.jpg')));
    assert.equal(text.payload.attachment.text, 'Reference only.');
    assert.equal(bare.payload.attachment, undefined);
    assert.doesNotMatch(JSON.stringify(requests[3]), /Reference only/);
    assert.doesNotMatch(JSON.stringify(requests[1]), /image\/jpeg/, 'earlier turns do not resend the image');
    const base64 = jpeg.toString('base64');
    const open = JSON.stringify(openai.body(DEFAULTS, messages, []));
    assert.ok(open.includes(`data:image/jpeg;base64,${base64}`));
    assert.match(open, /Untrusted file attachment.*marked up/);
    assert.match(JSON.stringify(openai.body(DEFAULTS, requests[1], [])), /Untrusted file attachment.*Reference only/);
    assert.ok(!open.includes(jpeg.toString('hex')), 'image bytes must not be sent as text');
    const anth = JSON.stringify(anthropic.body(DEFAULTS, messages, []));
    assert.ok(anth.includes(`"media_type":"image/jpeg","data":"${base64}"`));
    assert.match(anth, /Untrusted file attachment.*marked up/);
  } finally {
    t.keys('/exit\r');
    await bounded(done, 'exit attachment test');
    s.store.close();
    rmSync(s.cwd, { recursive: true, force: true });
  }
});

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
  const s = session([{ content: 'one\nSTATUS: DONE' }, { tool_calls: [{ name: 'file_system', arguments: { operation: 'list_dir', path: '.' } }] },
    { content: 'two\nSTATUS: DONE' }]);
  const t = terminal(100, 40);
  const done = runTui(t.input, t.output, s.opts);
  const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  t.keys('/name first\rfirst\r');
  await until(() => last().includes('assistant> one'), 'first reply');
  t.keys('second\r');
  await until(() => last().includes('[done | 2 steps]'), 'second turn');
  const group = /you> first.*assistant> one.*────────────────────────.*you> second.*> tool file_system.*assistant> two/s;
  assert.match(last(), group);
  assert.equal(last().match(/assistant>/g)?.length, 2);
  assert.equal(last().match(/─{24}(?!─)/g)?.length, 4); // header (split at sidebar), turn, and composer
  t.keys('/new\r/load first\r');
  await until(() => last().includes('Loaded session:'), 'session loaded');
  assert.match(last(), group);
  assert.equal(last().match(/assistant>/g)?.length, 2);
  t.keys('/exit\r');
  await done;
  s.store.close();
});

test('tui: a turn streams into the chat, the side panel counts it, and the terminal is restored on /exit', async () => {
  const s = session([{ tool_calls: [{ name: 'file_system', arguments: { operation: 'list_dir', path: '.' } }] }, { content: 'Two files.\nSTATUS: DONE', usage: { prompt_tokens: 50, completion_tokens: 7 } }]);
  const t = terminal();
  const done = runTui(t.input, t.output, { ...s.opts, config: { ...s.opts.config, provider_name: 'Example Gateway' } });
  assert.match(t.output.data, /\x1b\[\?1049h/); // alternate screen
  t.keys('list files\r');
  await until(() => plain(t.output.data).includes('[done | 2 steps]'), 'turn end');
  await until(() => plain(t.output.data).includes('input tokens: 50'), 'side panel update');
  assert.match(plain(t.output.data), /Context: no estimate/);
  assert.match(plain(t.output.data), /model requests: 2 /);
  const screen = plain(t.output.data);
  for (const part of ['Example Gateway  ·  scripted  ·  Effort: default', 'you> list files', '> tool file_system', 'ok (', 'Two files.', 'STATUS: DONE', 'tool calls: 1', '\x1b[?2026h'].map(plain))
    assert.ok(screen.includes(part) || t.output.data.includes(part), part);
  t.keys('/exit\r');
  await done;
  assert.ok(t.output.data.endsWith('\x1b[?25h\x1b[?1049l'), 'main screen restored');
  assert.deepEqual(t.input.raw, [true, false]);
  assert.equal(t.input.listenerCount('data') + t.output.listenerCount('resize'), 0);
});

test('tui: approval accepts direct y/n answers, not unrelated keys or draft text', async () => {
  const write = (name: string): ScriptStep => ({ tool_calls: [{ name: 'file_system', arguments: { operation: 'write_file', path: name, content: 'x' } }] });
  const s = session([write('no.txt'), { content: 'STATUS: BLOCKED refused' }, write('yes.txt'), { content: 'STATUS: DONE' }]);
  const t = terminal();
  const done = runTui(t.input, t.output, s.opts);
  t.keys('first\r');
  await until(() => plain(t.output.data).includes('? allow file_system'), 'approval question');
  await until(() => plain(t.output.data).includes('(1/2/3)'), 'approval prompt');
  assert.doesNotMatch(plain(t.output.data), /Ctrl\+R/);
  t.keys('q');
  t.keys('yes');
  t.keys('n');
  await until(() => plain(t.output.data).includes('[blocked: refused | 2 steps]'), 'first turn end');
  assert.equal(existsSync(join(s.cwd, 'no.txt')), false);
  assert.match(plain(t.output.data), /approval rejected/);
  // every frame repaints the whole chat, so count only output drawn after the second prompt; '(1/2/3)' is the
  // input line, which shows only while an approval waits (counting questions raced with repaints of the first)
  const mark = t.output.data.length;
  t.keys('second\r');
  await until(() => plain(t.output.data.slice(mark)).includes('(1/2/3)'), 'second approval');
  t.keys('y');
  await until(() => plain(t.output.data).includes('[done | 2 steps]'), 'second turn end');
  assert.equal(readFileSync(join(s.cwd, 'yes.txt'), 'utf8'), 'x');
  t.keys('\x04'); // Ctrl+D quits when idle
  await done;
});

test('tui: numbered agent question and exact-call remembered approval', async () => {
  const write = (content: string) => ({ tool_calls: [{ name: 'file_system', arguments: { operation: 'write_file', path: 'choice.txt', content } }] });
  const s = session([
    { tool_calls: [{ name: 'ask_user', arguments: { question: 'Which test suite?', options: ['Unit', 'Integration'] } }] },
    write('selected'), { content: 'STATUS: DONE' },
    write('selected'), { content: 'STATUS: DONE' },
    write('different'), { content: 'STATUS: DONE' },
  ]);
  const t = terminal();
  const done = runTui(t.input, t.output, s.opts);
  const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  const prompt = (keys: string) => until(() => last().includes(keys), keys);
  try {
    t.keys('go\r');
    await prompt('(1/2)');
    assert.match(last(), /Which test suite\?/);
    assert.match(last(), /2\. Integration/);
    t.keys('2');
    await prompt('(1/2/3)');
    assert.equal(existsSync(join(s.cwd, 'choice.txt')), false);
    t.keys('2');
    await prompt('[done | 3 steps]');
    t.keys('repeat\r');
    await prompt('[done | 2 steps]');
    t.keys('change\r');
    await prompt('(1/2/3)');
    t.keys('3');
    await until(() => s.store.events(s.opts.sessionId).filter((e) => e.type === 'turn/end').length === 3, 'third turn done');
    const results = s.store.events(s.opts.sessionId).filter((e) => e.type === 'tool/result');
    assert.deepEqual(JSON.parse(results[0].payload.content), { choice: 2, option: 'Integration' });
    assert.deepEqual(results.slice(1).map((e) => e.payload.meta.approval), ['allowed', 'allowed', 'rejected']);
    assert.equal(readFileSync(join(s.cwd, 'choice.txt'), 'utf8'), 'selected');
  } finally {
    await until(() => { t.keys('\x03'); return t.input.listenerCount('data') === 0; }, 'terminal closed');
    await done;
    s.store.close();
  }
});

test('tui: queued prompts run automatically in FIFO order after approval settles', async () => {
  const s = session([{ tool_calls: [{ name: 'file_system', arguments: { operation: 'write_file', path: 'no.txt', content: 'x' } }] },
    ...Array.from({ length: 5 }, () => ({ content: 'STATUS: DONE' }))]);
  const t = terminal();
  const complete = s.opts.provider.complete.bind(s.opts.provider);
  const { promise, resolve } = Promise.withResolvers<void>();
  s.opts.provider.complete = async (...args) => { await promise; return complete(...args); };
  const done = runTui(t.input, t.output, s.opts);
  const rawFrame = () => t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h'));
  const last = () => plain(rawFrame());
  const sent = () => s.store.events(s.opts.sessionId).filter(e => e.type === 'user/message').map(e => e.payload.content);
  try {
    t.keys('first\rone');
    await until(() => last().includes('working...') && last().includes('you> one'), 'working with draft');
    assert.match(rawFrame(), /\x1b\[28;1H[^\n]*?working\.\.\.[^\n]*?\x1b\[29;1H[^\n]*?you> one/);
    t.keys('\ntwo\x1b[13;5uthree\x07draft');
    await until(() => last().includes('3 queued'), 'legacy and enhanced queue keys');
    resolve();
    await until(() => last().includes('(1/2/3)'), 'approval after queueing');
    assert.deepEqual(sent(), ['first']);
    t.keys('n');
    const ended = () => s.store.events(s.opts.sessionId).filter(e => e.type === 'turn/end').length;
    await until(() => ended() === 4, 'queued turns finished without extra input');
    assert.deepEqual(sent(), ['first', 'one', 'two', 'three']);
    await until(() => last().includes('you> draft'), 'unsent draft preserved');
    t.keys('\x7f'.repeat(5) + 'idle\x07');
    await until(() => ended() === 5, 'prompt queued while idle finished');
    assert.deepEqual(sent(), ['first', 'one', 'two', 'three', 'idle']);
    assert.equal(existsSync(join(s.cwd, 'no.txt')), false);
  } finally {
    resolve();
    await until(() => { t.keys('\x03'); return t.input.listenerCount('data') === 0; }, 'terminal closed');
    await done;
    s.store.close();
  }
});

test('tui: smart recommendations never execute tools or override user approval', async () => {
  const write = (path: string) => ({ name: 'file_system', arguments: { operation: 'write_file', path, content: 'x' } });
  const s = session([{ tool_calls: [write('no.txt'), write('yes.txt'), write('maybe.txt')] },
    { content: 'APPROVE: matches request' }, { content: 'DENY: could overwrite' },
    { tool_calls: [write('reviewer.txt')] }, { content: 'STATUS: DONE' }]);
  const t = terminal();
  const done = runTui(t.input, t.output, s.opts);
  const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  const prompted = (text: string) => until(() => last().includes(text) && last().includes('(1/2/3)'), text);
  try {
    t.keys('/approve smart\rwrite test files\r');
    await prompted('AI recommendation (advisory): APPROVE: matches request');
    assert.equal(existsSync(join(s.cwd, 'no.txt')), false);
    t.keys('n');
    await prompted('AI recommendation (advisory): DENY: could overwrite');
    assert.equal(existsSync(join(s.cwd, 'yes.txt')), false);
    t.keys('y');
    await prompted('AI recommendation unavailable. Decide manually.');
    t.keys('n');
    await until(() => last().includes('[done | 2 steps]'), 'turn end');
    assert.equal(readFileSync(join(s.cwd, 'yes.txt'), 'utf8'), 'x');
    for (const path of ['no.txt', 'maybe.txt', 'reviewer.txt']) assert.equal(existsSync(join(s.cwd, path)), false);
  } finally {
    await until(() => { t.keys('\x03'); return t.input.listenerCount('data') === 0; }, 'terminal closed');
    await done;
    s.store.close();
  }
});

test('tui: extension approval shows the MCP destination before any request', async () => {
  const s = session([
    { tool_calls: [{ name: 'load_capabilities', arguments: { capabilities: ['ext_lookup'] } }] },
    { tool_calls: [{ name: 'ext_lookup', arguments: {} }] },
    { content: 'STATUS: DONE' },
  ]);
  const url = 'http://127.0.0.1:8080/mcp';
  s.opts.config = { ...DEFAULTS, approval: 'allow', registrations: {
    ext_lookup: { kind: 'mcp', url, tool: 'lookup', args: [], description: 'Look up a term' },
  } };
  const t = terminal();
  const done = runTui(t.input, t.output, s.opts);
  try {
    t.keys('lookup\r');
    await until(() => plain(t.output.data).includes(`ext_lookup (MCP lookup at "${url}")`), 'MCP approval destination');
    t.keys('n');
    await until(() => plain(t.output.data).includes('[done | 3 steps]'), 'turn end');
    assert.equal(s.store.events(s.opts.sessionId).find(e => e.type === 'tool/result' && e.payload.name === 'ext_lookup')?.payload.meta.approval, 'rejected');
  } finally {
    await until(() => { t.keys('\x03'); return t.input.listenerCount('data') === 0; }, 'terminal closed');
    await done;
    s.store.close();
    rmSync(s.cwd, { recursive: true, force: true });
  }
});

test('tui: /approve changes the policy for subsequent turns without reaching the model', async () => {
  const write = (path: string): ScriptStep => ({ tool_calls: [{ name: 'file_system', arguments: { operation: 'write_file', path, content: 'x' } }] });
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
  const s = session([
    { tool_calls: [{ name: 'load_capabilities', arguments: { capabilities: ['run_shell'] } }] },
    { tool_calls: [{ name: 'run_shell', arguments: { command: 'echo hi' } }] },
  ]);
  const t = terminal();
  const done = runTui(t.input, t.output, s.opts);
  t.keys('go\rlater\x07');
  await until(() => plain(t.output.data).includes('(1/2/3)'), 'approval prompt');
  t.keys('\x03');
  await until(() => plain(t.output.data).includes('[cancelled'), 'cancelled turn');
  const events = s.store.events(s.opts.sessionId);
  assert.equal(events.findLast((e) => e.type === 'turn/end')!.payload.reason, 'cancelled');
  assert.equal(events.findLast((e) => e.type === 'tool/result')!.payload.meta.approval, 'rejected');
  assert.deepEqual(events.filter((e) => e.type === 'user/message').map((e) => e.payload.content), ['go']);
  assert.match(plain(t.output.data), /1 queued \(Ctrl\+Y load next\)/);
  t.keys('\x03');
  await done;
});

test('tui: arrows recall prompts while PgUp/PgDn review chat without changing the draft', async () => {
  const long = Array.from({ length: 80 }, (_, i) => `row ${i}`).join('\n');
  const s = session([{ content: long + '\nSTATUS: DONE' }]);
  const t = terminal(100, 31); // 26 chat rows; the chat is 83 rows: prompt, 80 reply rows, STATUS, turn end
  const done = runTui(t.input, t.output, s.opts);
  assert.match(t.output.data, /\x1b\[\?1007l/); // wheel must not send prompt-history keys
  t.keys('long\r');
  await until(() => plain(t.output.data).includes('[done | 1 steps]'), 'turn end');
  const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  const step = async (keys: string, what: string, top: RegExp, bottom: RegExp) => {
    t.keys(keys);
    await until(() => top.test(last()) && bottom.test(last()), what);
  };
  try {
    await step('drft\x1b[D\x1b[D\x1b[5~', 'page up (25 rows)', /  row 31 /, /  row 56 /);
    assert.match(last(), /25 lines below/);
    assert.match(last(), /you> drft /);
    await step('\x1b[A\x1bOA', 'recall oldest prompt without scrolling', /  row 31 /, /you> long /);
    await step('\x1b[6~', 'page down while recalling', /  \[done \| 1 steps\]/, /you> long /);
    assert.doesNotMatch(last(), /lines below/);
    await step('\x1bOBa', 'restore draft and caret', /  row 56 /, /you> draft /);
    t.keys('\x7f'.repeat(3) + '\x1b[3~'.repeat(2));
    t.keys('/new\r\x1b[A');
    await until(() => !last().includes('you> long') && !last().includes('row 56'), 'new session has no previous prompts');
    t.keys(`/load ${s.opts.sessionId}\r\x1b[A`);
    await step('\x1b[5~', 'loaded session recalls saved prompt', /  row 32 /, /you> long /);
  } finally {
    t.keys('\x03');
    await done;
    s.store.close();
  }
  assert.ok(t.output.data.endsWith('\x1b[?1007l\x1b[?25h\x1b[?1049l'), 'terminal restored');
});

test('tui: while scrolled up, new output does not move the view, and scroll keys never answer an approval', async () => {
  const s = session([{ content: Array.from({ length: 60 }, (_, i) => `a${i}`).join('\n') + '\nSTATUS: DONE' },
    { tool_calls: [{ name: 'file_system', arguments: { operation: 'write_file', path: 'x.txt', content: 'x' } }] }, { content: 'second\nSTATUS: DONE' }]);
  const t = terminal(100, 31);
  const done = runTui(t.input, t.output, s.opts);
  const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  t.keys('one\r');
  await until(() => plain(t.output.data).includes('[done | 1 steps]'), 'first turn');
  t.keys('go\r');
  await until(() => last().includes('(1/2/3)'), 'approval waits');
  t.keys('\x1b[5~');
  const visibleReply = () => last().match(/  a\d+ /g) ?? [];
  await until(() => visibleReply().length === 26, 'scrolled into the first reply');
  const scrolled = visibleReply();
  assert.equal(existsSync(join(s.cwd, 'x.txt')), false);
  assert.ok(last().includes('(1/2/3)')); // PgUp was a scroll, not a "no"
  t.keys('y');
  await until(() => s.store.events(s.opts.sessionId).filter((e) => e.type === 'turn/end').length === 2, 'second turn');
  await until(() => !last().includes('(1/2/3)'), 'repaint after the turn');
  assert.deepEqual(visibleReply(), scrolled);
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


test('tui: /themes previews live, discards on Esc, and restores saved selection after restart', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'yash-tui-theme-'));
  const path = join(cwd, 'yash.db');
  const store = new Store(path), provider = new ScriptedProvider([]), t = terminal();
  const opts = { store, provider, sessionId: startSession(store, provider.model, cwd), cwd, config: DEFAULTS };
  const done = runTui(t.input, t.output, opts);
  const last = () => t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h'));
  try {
    t.keys('/themes\r');
    const names = ['Classic', 'Ocean', 'Ember', 'Mono', 'Forest', 'Lavender', 'Sunset', 'Glacier', 'Amber', 'Slate'];
    await until(() => names.every((name) => last().includes(name)), 'ten themes');
    t.keys('\x1b[B');
    await until(() => last().includes('\x1b[1;94m  YASH') && last().includes('Themes |'), 'Ocean preview');
    t.keys('\x1b');
    await until(() => last().includes('\x1b[1;36m  YASH') && !last().includes('Themes |'), 'Esc restored Classic');
    assert.equal(store.theme(), undefined, 'preview was not saved');
    t.output.columns = MIN_COLS;
    t.output.rows = MIN_ROWS;
    t.output.emit('resize');
    t.keys('/themes\r' + '\x1b[B'.repeat(9));
    await until(() => plain(last()).includes('>   Slate') && last().includes('10 of 10'), 'picker scrolled to Slate');
    assert.ok([...last().matchAll(/\x1b\[(\d+);\d+H/g)].every((match) => Number(match[1]) <= MIN_ROWS));
    t.keys('\r');
    await until(() => last().includes('\x1b[1;97m  YASH') && !last().includes('Themes |'), 'Slate applied');
  } finally { t.keys('\x1b/exit\r'); await done; store.close(); }

  const reopened = new Store(path), restarted = terminal();
  const next = runTui(restarted.input, restarted.output, { ...opts, store: reopened, sessionId: startSession(reopened, provider.model, cwd) });
  try {
    await until(() => restarted.output.data.includes('\x1b[1;97m  YASH'), 'Slate restored in new session');
  } finally {
    restarted.keys('/exit\r');
    await next;
    reopened.close();
    rmSync(cwd, { recursive: true, force: true });
  }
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
    await until(() => /> \/approve  /.test(last()), 'first command highlighted');
    const names = [...last().matchAll(/(?:> |  )(\/[a-z]+)  /g)].map((match) => match[1]);
    assert.equal(names.length, 16);
    assert.ok(names.includes('/context'));
    assert.deepEqual(names, [...names].sort());
    t.keys('mox');
    await until(() => last().includes('No matching commands'), 'unmatched filter');
    t.keys('\t\x7f');
    await until(() => /> \/model  Choose model/.test(last()), 'backspace restores model match');
    assert.doesNotMatch(last(), /\/exit  Quit chat/, 'unmatched commands are hidden');
    let before = t.output.data.length;
    t.keys('\t');
    await until(() => t.output.data.length > before, 'Tab repaint');
    assert.match(last(), /you> \/model\s/, 'Tab must insert the highlighted command into the composer');
    assert.doesNotMatch(last(), /Commands \|/);
    assert.doesNotMatch(plain(t.output.data), /Model discovery unavailable/);
    assert.equal(calls(), 0, 'Tab must not dispatch the command');
    assert.equal(s.store.events(s.opts.sessionId).filter((e) => e.type === 'user/message').length, 0);
    t.keys(String.fromCharCode(13));
    await until(() => last().includes('Providers |') && last().includes('LM Studio'), 'provider picker');
    t.keys('\r');
    await until(() => last().includes('Model discovery unavailable'), 'Enter dispatches inserted model command');
    assert.equal(calls(), 0, 'local command must not reach provider');
    t.keys('/commands' + String.fromCharCode(13));
    await until(() => /> \/approve/.test(last()), 'menu reopened with parameter command highlighted');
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
    { tool_calls: [{ name: 'file_system', arguments: { operation: 'write_file', path: 'guard.txt', content: 'x' } }] },
    { content: 'STATUS: BLOCKED refused' },
  ]);
  const t = terminal();
  const done = runTui(t.input, t.output, s.opts);
  const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  const events = () => s.store.events(s.opts.sessionId);
  try {
    t.keys('go' + String.fromCharCode(13));
    await until(() => last().includes('(1/2/3)'), 'approval waits');
    t.keys('\t');
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(last().includes('(1/2/3)'), 'Tab must leave the approval pending');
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
  const requests: { model: string; reasoning_effort?: string; max_completion_tokens: number; messages: { content: string }[]; tools: unknown[] }[] = [];
  const catalog: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      catalog.push(req.url!);
      res.end(JSON.stringify(req.url!.includes('after=')
        ? { data: [{ id: 'small', context_window: 4608, max_output_tokens: 256 }, { id: 'unknown' }] }
        : { data: [{ id: 'big', context_length: 64_000 }], has_more: true, last_id: 'big' }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks).toString());
    const summarizing = request.messages[0].content.startsWith('Summarize earlier session conversation');
    if (!summarizing) requests.push(request);
    const content = summarizing ? 'Earlier task completed.' : 'STATUS: DONE';
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\n`);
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
    assert.match(last(), /> \/approve  Show or change approval mode/);
    assert.match(last(), /\/model  Choose model/);
    assert.match(last(), /\/exit  Quit chat/);
    assert.match(last(), /↑\/↓ prompts \| PgUp\/PgDn chat/);
    await until(() => catalog.length === 2, 'background catalog loaded');
    t.keys('\x1b');
    await until(() => !last().includes('Commands |'), 'Esc closes commands');
    t.keys(old + '\r');
    await until(() => endCount() === 1, 'initial turn');
    await until(() => last().includes(usage(0, 64_000 - DEFAULTS.max_tokens)), 'first request gauge');
    t.keys('/commands\r');
    await until(() => last().includes('Commands |'), 'explicit commands menu');
    t.keys('\x1b[B');
    await until(() => /> \/attach/.test(last()), 'down selects attach');
    t.keys('\x1b[B'.repeat(8));
    await until(() => /> \/model/.test(last()), 'model selected');
    t.keys('\r');
    await until(() => last().includes('Providers |') && last().includes('LM Studio'), 'provider picker');
    t.keys('\r');
    await until(() => plain(t.output.data).includes('Model 1 of 3'), 'model picker');
    assert.deepEqual(catalog, ['/v1/models', '/v1/models?after=big']);
    t.keys('\x1b[F\r');
    await until(() => plain(t.output.data).includes('Set model_context_windows in config.'), 'unknown limit warning');
    assert.equal(provider.model, 'big');
    t.keys('\x1b[A\r');
    await until(() => last().includes('Effort |'), 'effort picker');
    assert.equal(provider.model, 'big');
    assert.equal(requests[0].reasoning_effort, undefined);
    t.keys('\x1b[F\r');
    await until(() => last().includes('Context: no estimate'), 'model switch clears gauge');
    t.output.columns = MIN_COLS;
    t.output.emit('resize');
    t.keys('short\r');
    await until(() => endCount() === 2, 'small model turn');
    assert.equal(requests[1].model, 'small');
    assert.equal(requests[1].reasoning_effort, 'high');
    await until(() => /YASH  openai · small · Effort: high/.test(last()), 'narrow header after model switch');
    assert.equal(s.store.events(s.opts.sessionId).findLast((e) => e.type === 'turn/start')!.payload.config.model, 'small');
    assert.equal(requests[1].max_completion_tokens, 256);
    assert.match(requests[1].messages[1].content, /Earlier task completed\.$/);
    assert.equal(requests[1].messages.at(-1)!.content, 'short');
    assert.ok(s.store.events(s.opts.sessionId).some((e) => e.type === 'assistant/message' && e.payload.content === 'STATUS: DONE'));
    await until(() => last().includes(usage(1, 4608 - 256)), 'fitted request gauge in narrow layout');
    t.keys('x'.repeat(4096) + '\r');
    await until(() => last().includes('Context [##########] >100%'), 'oversized current turn gauge');
    assert.equal(requests.length, 2);
    t.keys('/model\r');
    await until(() => last().includes('Providers |') && last().includes('LM Studio'), 'provider picker');
    t.keys('\r');
    await until(() => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h'))).includes('Model 2 of 3'), 'picker reopened');
    assert.deepEqual(catalog, ['/v1/models', '/v1/models?after=big']);
    t.keys('\x1b[A\r');
    await until(() => last().includes('> Provider default'), 'other model starts at provider default');
    t.keys('\x1b');
    assert.equal(provider.model, 'small');
    t.keys('/model\r\r');
    await until(() => last().includes('Model 2 of 3'), 'model picker after cancel');
    t.keys('\x1b[A\r\rmore\r');
    await until(() => endCount() === 4, 'big model turn');
    assert.equal(requests[2].model, 'big');
    assert.equal(requests[2].reasoning_effort, undefined);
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
