import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { startSession } from '../src/loop.ts';
import { ScriptedProvider, type ScriptStep } from '../src/provider.ts';
import { MIN_COLS, MIN_ROWS, SIDE_WIDTH, fit, frame, width, wrap, type View } from '../src/screen.ts';
import { runTui } from '../src/tui.ts';

const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
const VIEW: View = {
  head: ' YASH | s-1 | scripted | /w',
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
  assert.ok(wide.slice(1, -3).every((l) => l[SIDE_WIDTH] === '│'), 'the divider stays in one column');
  assert.match(wide[1], /^turns: 1/);
  const narrow = frame(VIEW, 60, 15).map(plain);
  assert.match(narrow[1], /^turns: 1 \| tool errors: 1/); // the side panel collapses into one row
  assert.match(frame(VIEW, 30, 8).map(plain)[0], /^terminal too small/);
});

test('screen: newest chat lines stay at the bottom; text is wrapped, cut and made safe', () => {
  const lines = frame({ ...VIEW, chat: Array.from({ length: 50 }, (_, i) => ({ text: `line ${i}`, tone: 'plain' as const })) }, 80, 24).map(plain);
  assert.match(lines.at(-4)!, /│line 49 /);
  assert.deepEqual(wrap('abcdef\nxy', 4), ['abcd', 'ef', 'xy']);
  assert.deepEqual(wrap('\x1b[2Jboom', 40), ['\\u001b[2Jboom']); // model output cannot send escape codes
  assert.equal(fit('abcdef', 4), 'abc…');
  assert.equal(fit('ab', 4), 'ab  ');
  assert.equal(width('می\u200cشود'), 5); // five letters; ZWNJ takes no cell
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

test('tui: a turn streams into the chat, the side panel counts it, and the terminal is restored on /exit', async () => {
  const s = session([{ tool_calls: [{ name: 'list_dir', arguments: { path: '.' } }] }, { content: 'Two files.\nSTATUS: DONE', usage: { prompt_tokens: 50, completion_tokens: 7 } }]);
  const t = terminal();
  const done = runTui(t.input, t.output, s.opts);
  assert.match(t.output.data, /\x1b\[\?1049h/); // alternate screen
  t.keys('list files\r');
  await until(() => plain(t.output.data).includes('[done | 2 steps]'), 'turn end');
  await until(() => plain(t.output.data).includes('input tokens: 50'), 'side panel update');
  const screen = plain(t.output.data);
  for (const part of ['you> list files', '> tool list_dir', 'ok (', 'Two files.', 'STATUS: DONE', 'tool calls: 1', '\x1b[?2026h'].map(plain))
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
