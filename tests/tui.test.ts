import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { linkSync, mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { startSession } from '../src/loop.ts';
import { HttpProvider, ScriptedProvider, type ScriptStep } from '../src/provider.ts';
import { openai } from '../src/openai.ts';
import { anthropic } from '../src/anthropic.ts';
import { table } from '../src/chart.ts';
import { MIN_COLS, MIN_ROWS, SIDE_WIDTH, THEMES, effectiveLayout, bodyRows, chatRows, composer, composerCursor, fit, frame, mainWidth, planSidebar, width, wrap, type View } from '../src/screen.ts';
import type { Provider } from '../src/types.ts';
import { runTui } from '../src/tui.ts';
import { T } from '../src/text.ts';
import { endpointIdentity, userModelSettings, type ModelSettings } from '../src/model-settings.ts';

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

test('screen: Cockpit falls back to Refresh below 110 columns; Classic is the default layout', () => {
  assert.equal(effectiveLayout('Cockpit', 109), 'Refresh');
  assert.equal(effectiveLayout('Cockpit', 110), 'Cockpit');
  assert.equal(effectiveLayout('Zen', 40), 'Zen');
  for (const [cols, rows] of [[120, 30], [60, 20]]) assert.deepEqual(frame(VIEW, cols, rows), frame(VIEW, cols, rows, 'Classic', 'Classic'));
});

test('screen: Refresh draws a header gauge, speaker markers, a tool rail, and a rounded input box', () => {
  const v: View = { ...VIEW, ctx: 58, status: 'Working', chat: [{ text: 'hello', tone: 'plain', role: 'you' }, ...VIEW.chat] };
  for (const [cols, rows] of [[100, 24], [70, 20]]) {
    const lines = frame(v, cols, rows, 'Classic', 'Refresh').map(plain);
    assert.equal(lines.length, rows, `${cols}x${rows}`);
    for (const l of lines) assert.equal(width(l), cols, `${cols}x${rows}: "${l}"`);
    assert.match(lines[0], /◆ YASH/);
    assert.ok(lines[0].includes('▰▰▰▱▱ 58%'), lines[0]);
    assert.ok(lines.at(-4)!.startsWith('╭') && lines.at(-4)!.endsWith('╮'));
    assert.ok(lines.at(-3)!.startsWith('│ ❯ you> '));
    assert.ok(lines.at(-2)!.startsWith('╰') && lines.at(-2)!.endsWith('╯'));
    assert.ok(lines.at(-1)!.trimEnd().endsWith('Working'), 'status right-aligned on the hint row');
    assert.ok(lines.some((l) => l.startsWith('▍ hello')), 'speaker marker');
    assert.ok(lines.some((l) => l.startsWith('┃ > tool')), 'tool rail');
    assert.equal(lines.filter((l) => l.includes('▍')).length, 1, 'marker on the first row only');
  }
  assert.ok(frame(v, 100, 24, 'Classic', 'Refresh').map(plain)[1].includes('┬'), 'divider above the sidebar');
  assert.match(frame(v, 70, 20, 'Classic', 'Refresh').map(plain)[1], /turns: 1 · tool errors: 1/, 'narrow: summary row');
  assert.equal(bodyRows(100, 24, 'Refresh'), bodyRows(100, 24) - 1);
  // A long input keeps the cursor inside the box.
  const input = 'you> ' + 'x'.repeat(300);
  const at = composerCursor('Refresh', input, 70, 20);
  assert.equal(at.row, 18);
  assert.ok(at.column > 4 && at.column < 70, String(at.column)); // column 70 is the right border
  assert.deepEqual(composerCursor('Classic', 'you> hi', 70, 20), { row: 19, column: composer('you> hi', 70).column });
});

test('screen: Zen centres one chat column with role rows, a small input box, and an optional floating panel', () => {
  const v: View = { ...VIEW, chat: [{ text: 'hello', tone: 'plain', role: 'you' }, { text: 'b'.repeat(200), tone: 'plain', role: 'yash' }] };
  const lines = frame(v, 140, 30, 'Classic', 'Zen').map(plain);
  assert.equal(lines.length, 30);
  for (const l of lines) assert.equal(width(l), 140, `"${l}"`);
  assert.equal(mainWidth(140, 'Zen'), 88);
  const x = (140 - 88) / 2;
  const hello = lines.find((l) => l.includes('hello'))!;
  assert.equal(hello.indexOf('hello'), x, 'text starts at the centred column');
  assert.equal(lines[lines.indexOf(hello) - 1].trim(), 'you', 'role on its own row');
  assert.ok(lines.some((l) => l.indexOf('b'.repeat(88)) === x), 'wraps at 88 cells');
  const box = lines.findIndex((l) => l.includes('╭'));
  assert.ok(box > 0 && lines[box + 1].includes('│ ❯ you> '));
  assert.ok(lines.every((l, i) => i === box + 1 || !l.includes('│')), 'no sidebar or divider');
  assert.ok(lines[box].trim().length <= 60);
  assert.match(lines[0], /◆ YASH/);
  assert.equal(chatRows(v.chat, 140, 'Zen'), 1 + 1 + 1 + Math.ceil(200 / 88));
  const at = composerCursor('Zen', 'you> hi', 140, 30);
  assert.equal(at.row, box + 2, 'middle box row (1-based)');
  const typed = frame({ ...v, input: 'you> hi' }, 140, 30, 'Classic', 'Zen').map(plain)[at.row - 1];
  assert.equal(typed[at.column - 1], ' ', 'cursor after the input text');
  assert.equal(typed.slice(at.column - 8, at.column - 1), 'you> hi');
  for (const l of frame(v, MIN_COLS, MIN_ROWS, 'Classic', 'Zen').map(plain)) assert.equal(width(l), MIN_COLS, `"${l}"`);
  const panel = frame({ ...v, panel: true }, 140, 30, 'Classic', 'Zen').at(-1)!;
  assert.ok(plain(panel).includes('tool errors: 1'), 'floating box shows a sidebar line');
  assert.ok(!plain(frame(v, 140, 30, 'Classic', 'Zen').at(-1)!).includes('tool errors: 1'));
});

test('screen: Cockpit draws chat left and a tabbed right pane; below 110 columns it is Refresh', () => {
  const cockpit = {
    tab: 'Diff' as const,
    activity: [{ text: '14:02:11 ✓ read_file a.ts 42ms', tone: 'ok' as const }],
    diff: [{ text: 'src/a.ts', tone: 'accent' as const }, { text: '+added line', tone: 'plain' as const }, { text: '-removed line', tone: 'plain' as const }],
    plan: [{ text: 'PLAN 1/2', tone: 'accent' as const }, { text: '[x] 1 first', tone: 'ok' as const }, { text: '[ ] 2 second', tone: 'dim' as const }],
  };
  const v: View = { ...VIEW, cockpit, status: 'Working' };
  const raw = frame(v, 120, 30, 'Classic', 'Cockpit');
  const lines = raw.map(plain);
  assert.equal(lines.length, 30);
  for (const l of lines) assert.equal(width(l), 120, `"${l}"`);
  assert.match(lines[0], /^ ◆ YASH │ scripted/);
  assert.ok(lines[0].trimEnd().endsWith('turns: 1 · tool errors: 1'), 'summary right-aligned');
  for (const t of ['Activity', 'Diff', 'Plan', 'Session']) assert.ok(lines[1].includes(t), t);
  const left = 120 - Math.floor(120 * 0.45) - 1;
  assert.equal(lines[1][left], '┬');
  assert.ok(lines.slice(2, -3).every((l) => l[left] === '│'), 'divider column');
  assert.ok(raw.some((l) => l.includes(`\x1b[${THEMES.Classic.ok}m+added line`)), 'added line in ok tone');
  assert.ok(raw.some((l) => l.includes(`\x1b[${THEMES.Classic.error}m-removed line`)), 'removed line in error tone');
  assert.ok(raw.some((l) => l.includes(`\x1b[3;${left + 1}H`)), 'pane anchored with cursor positioning');
  assert.ok(lines.at(-1)!.trimEnd().endsWith('Working'));
  assert.equal(mainWidth(120, 'Cockpit'), left - 2);
  const activity = frame({ ...v, cockpit: { ...cockpit, tab: 'Activity' } }, 120, 30, 'Classic', 'Cockpit').map(plain);
  assert.ok(activity.some((l) => l.includes('14:02:11 ✓ read_file a.ts 42ms')));
  const plan = frame({ ...v, cockpit: { ...cockpit, tab: 'Plan' } }, 120, 30, 'Classic', 'Cockpit').map(plain);
  assert.ok(plan.some((l) => l.includes('[ ] 2 second')));
  const session = frame({ ...v, cockpit: { ...cockpit, tab: 'Session' } }, 120, 30, 'Classic', 'Cockpit').map(plain);
  assert.ok(session.some((l) => l.includes('tool errors: 1')));
  assert.deepEqual(frame(v, 109, 30, 'Classic', 'Cockpit'), frame(v, 109, 30, 'Classic', 'Refresh'));
});

test('screen: CJK and emoji chat text keeps every row exactly the terminal width in every layout', () => {
  assert.equal(width(fit('漢字漢字', 5)), 5);
  assert.equal(width(fit('漢字漢字', 4)), 4);
  assert.equal(width(fit('漢', 4)), 4);
  const chat = [{ text: '東京は日本の首都です。'.repeat(12), tone: 'plain' as const }, { text: 'emoji 😀🎉 '.repeat(20), tone: 'tool' as const }, { text: 'a漢'.repeat(70), tone: 'plain' as const }];
  for (const layout of ['Classic', 'Refresh', 'Zen', 'Cockpit'] as const) for (const [cols, rows] of [[100, 24], [120, 30], [61, 20]]) {
    for (const l of frame({ ...VIEW, chat, input: 'you> 漢字😀' }, cols, rows, 'Classic', layout).map(plain)) assert.equal(width(l), cols, `${layout} ${cols}: "${l}"`);
  }
  for (const row of wrap('漢'.repeat(9), 5)) assert.ok(width(row) <= 5, row);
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
async function until(check: () => boolean, what: string, attempts = 200) {
  for (let i = 0; i < attempts && !check(); i++) await new Promise((r) => setTimeout(r, 10));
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

test('tui: Git sidebar is passive; only a fresh Build approval may run worktree filters', async (ctx) => {
  if (spawnSync('git', ['--version']).error) return ctx.skip('Git is not installed');
  const s = session([]);
  const t = terminal();
  const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  const done = runTui(t.input, t.output, s.opts);
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: s.cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  const filterCount = join(s.cwd, 'filter-count');
  const confirm = () => until(() => /Git may run configured filters.*\(1\/2\)/s.test(last()), 'filter warning and fresh confirmation');
  const idle = (what: string) => until(() => !last().includes('(1/2)'), what);
  try {
    await until(() => last().includes('Start a conversation'), 'non-repository frame');
    assert.doesNotMatch(last(), /│  Git:/);
    git('init', '-b', 'sidebar-test');
    writeFileSync(join(s.cwd, '.gitattributes'), 'tracked.txt filter=counter\n');
    writeFileSync(join(s.cwd, 'tracked.txt'), 'before\n');
    git('add', '.gitattributes', 'tracked.txt');
    git('commit', '-m', 'base');
    git('config', 'filter.counter.clean', 'echo called >> filter-count; cat');
    writeFileSync(join(s.cwd, 'tracked.txt'), 'before\nafter\n');
    await until(() => { t.output.emit('resize'); return /│  Git: sidebar-test/.test(last()); }, 'passive Git sidebar');
    assert.doesNotMatch(last(), /│  (?:Clean|Changes|Tracked:)/);
    assert.equal(existsSync(filterCount), false);
    git('branch', '-m', 'sidebar-poll');
    await until(() => /│  Git: sidebar-poll/.test(last()), 'automatic Git poll', 800);
    assert.equal(existsSync(filterCount), false, 'poll does not invoke filters');

    t.keys('/approve allow\r/git\r');
    await confirm();
    assert.equal(existsSync(filterCount), false, 'allow does not skip fresh confirmation');
    t.keys('2');
    await idle('worktree refresh denied');
    assert.equal(existsSync(filterCount), false);

    t.keys('/git\r');
    await confirm();
    t.keys('1');
    await until(() => /Git worktree snapshot: changes reported; Tracked: \+1 -0/.test(last()), 'approved worktree totals', 600);
    assert.match(readFileSync(filterCount, 'utf8'), /^called/m);
    rmSync(filterCount);

    t.keys('/approve disable\r/git\r');
    await until(() => /\/git requires Build mode and approvals enabled/.test(last()), 'disabled approvals reject Git');
    t.keys('/approve ask\r');
    for (const mode of ['Plan', 'Research', 'Conversation']) {
      const from = t.output.data.length;
      t.keys('\x1d/git\r');
      await until(() => t.output.data.length > from && last().includes(`Mode: ${mode} |`), mode);
      assert.doesNotMatch(last(), /\(1\/2\)/);
      assert.equal(existsSync(filterCount), false);
    }
    assert.equal(s.opts.provider.requests.length, 0);
    t.output.columns = 79;
    t.output.emit('resize');
    await until(() => !last().includes('│  Git:'), 'sidebar hidden on narrow terminal');
  } finally {
    t.keys('\x03');
    await until(() => { if (!t.input.listenerCount('data')) return true; t.keys('\x03'); return false; }, 'Git terminal closed', 600);
    await bounded(done, 'exit after worktree test', 6_000);
    s.store.close();
    rmSync(s.cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('tui: Markdown tables in replies are boxed for display only; fenced code, escaped pipes, and streaming stay raw', async () => {
  const TABLE = ['| name | qty | note |', '|:-----|----:|:----:|', '| apple | 3 | `a|b` |', '| kiwi | 12 | x \\| y |'].join('\n');
  const BOX = ['╭───────┬─────┬───────╮', '│ name  │ qty │ note  │', '├───────┼─────┼───────┤', '│ apple │   3 │ `a|b` │', '│ kiwi  │  12 │ x | y │', '╰───────┴─────┴───────╯'];
  const FENCED = ['```md', '| a | b |', '|---|---|', '| 1 | 2 |', '```'].join('\n');
  const replies = [`Results:\n\n${TABLE}\n\nApples lead.\nSTATUS: DONE`, `${FENCED}\nSTATUS: DONE`, `${TABLE}\nSTATUS: DONE`];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let n = 0;
  // Streams each reply in small pieces; the third holds after its table until the test releases it.
  const provider: Provider = {
    api: 'scripted', model: 'scripted',
    async complete(_messages, _tools, onDelta) {
      const content = replies[n++];
      const cut = n === 3 ? TABLE.length + 1 : content.length; // the held stream ends with the table and its newline
      for (const part of content.slice(0, cut).match(/.{1,7}/gsu) ?? []) onDelta(part);
      if (n === 3) await gate;
      if (cut < content.length) onDelta(content.slice(cut));
      return { content, tool_calls: [], finish_reason: 'stop', usage: null, attempts: 1, ttft_ms: 0 };
    },
  };
  const s = session([]);
  const t = terminal(100, 60);
  const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  const done = runTui(t.input, t.output, { ...s.opts, provider });
  const ends = () => s.store.events(s.opts.sessionId).filter((e) => e.type === 'turn/end').length;
  try {
    await until(() => last().includes('Start a conversation'), 'empty chat');
    t.keys('table\r');
    await until(() => ends() === 1 && last().includes('Apples lead.'), 'first reply');
    let frame = last();
    for (const row of BOX) assert.ok(frame.includes(row), `${row}\n${frame}`);
    assert.ok(BOX[0].length <= mainWidth(100), 'the box fits the chat column');
    assert.ok(!frame.includes('|:-----|'), 'the separator row is replaced');
    const painted = t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h'));
    assert.ok(painted.includes(`\x1b[${THEMES.Classic.accent}m${BOX[1]}`), 'Markdown header in accent');
    assert.ok(painted.includes(`\x1b[${THEMES.Classic.dim}m${BOX[2]}`), 'Markdown rule in dim');
    assert.ok(painted.includes(`\x1b[${THEMES.Classic.plain}m${BOX[3]}`), 'Markdown body in plain');
    // Stored text, and the provider's next context, keep the original Markdown.
    const stored = s.store.events(s.opts.sessionId).find((e) => e.type === 'assistant/message')!.payload.content;
    assert.equal(stored, replies[0]);

    t.keys('fenced\r');
    await until(() => ends() === 2, 'fenced reply');
    await until(() => last().includes('| 1 | 2 |'), 'fenced table drawn raw');
    frame = last();
    assert.ok(frame.includes('|---|---|') && !frame.includes('│ a │ b │'), 'code fences are never converted');

    t.keys('stream\r');
    await until(() => last().includes('| kiwi | 12 | x \\| y |'), 'table streamed');
    await new Promise((r) => setTimeout(r, 60)); // several frames while the reply is still open
    frame = last();
    assert.ok(frame.includes('| apple | 3 | `a|b` |') && frame.split('╭───────┬─────┬───────╮').length === 2, 'only the first reply is boxed while streaming');
    release();
    await until(() => ends() === 3, 'streamed reply finished');
    await until(() => last().split('╭───────┬─────┬───────╮').length === 3, 'boxed once complete');
    assert.ok(!last().includes('| apple | 3 |'));
  } finally {
    release();
    t.keys('\x03');
    await until(() => { if (!t.input.listenerCount('data')) return true; t.keys('\x03'); return false; }, 'terminal closed', 600);
    await bounded(done, 'exit after markdown table test');
    s.store.close();
    rmSync(s.cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('tui: a visualize result shows its full table and bar lines in the chat, not a one-line summary', async () => {
  const vis = (args: unknown) => ({ name: 'visualize', arguments: args });
  const s = session([
    { tool_calls: [vis({ kind: 'table', columns: ['fruit', 'qty'], rows: [['apple', 3], ['kiwi', 12]] }), vis({ kind: 'bar', labels: ['up', 'down'], values: [4, -2], width: 30 })] },
    { content: 'Apples lead.\nSTATUS: DONE' },
  ]);
  const t = terminal(120, 40);
  const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  const done = runTui(t.input, t.output, s.opts);
  try {
    await until(() => last().includes('Start a conversation'), 'empty chat');
    t.keys('chart it\r');
    await until(() => last().includes('Apples lead.'), 'reply after the charts');
    const frame = last();
    for (const row of ['╭───────┬─────╮', '│ fruit │ qty │', '│ apple │   3 │', '│ kiwi  │  12 │', '╰───────┴─────╯']) assert.ok(frame.includes(row), `${row}\n${frame}`);
    // Bar rows: 'up' grows right of the zero axis, 'down' left of it.
    assert.match(frame, /up +│█+ +4/);
    assert.match(frame, /down +█+│ +-2/);
    assert.ok(frame.indexOf('│ fruit │') < frame.indexOf('Apples lead.'));
    // Per-row tones: accent header, dim rules; the stored result text is the tool's own render.
    const raw = t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h'));
    assert.ok(raw.includes(`\x1b[${THEMES.Classic.accent}m│ fruit │ qty │`), 'header in accent');
    assert.ok(raw.includes(`\x1b[${THEMES.Classic.dim}m╭───────┬─────╮`), 'rule in dim');
    assert.ok(raw.includes(`\x1b[${THEMES.Classic.plain}m│ apple │   3 │`), 'body in plain');
    const stored = s.store.events(s.opts.sessionId).find((e) => e.type === 'tool/result' && e.payload.name === 'visualize')!.payload.content;
    assert.equal(stored, table(['fruit', 'qty'], [['apple', 3], ['kiwi', 12]]).join('\n'));
  } finally {
    t.keys('\x03');
    await until(() => { if (!t.input.listenerCount('data')) return true; t.keys('\x03'); return false; }, 'terminal closed', 600);
    await bounded(done, 'exit after visualize test');
    s.store.close();
    rmSync(s.cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('tui: a cut-off reply keeps its shown text and adds a dim retry notice', async () => {
  const s = session([{ content: 'partial answer', finish_reason: 'incomplete' }, { content: 'whole answer\nSTATUS: DONE' }]);
  const t = terminal();
  const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  const done = runTui(t.input, t.output, { ...s.opts, retryDelayMs: 1 });
  try {
    await until(() => last().includes('Start a conversation'), 'empty chat');
    t.keys('hello\r');
    await until(() => last().includes('whole answer'), 'retried reply');
    const frame = last();
    const notice = frame.indexOf('Reply was cut off (incomplete); retrying 2/3');
    assert.ok(notice > 0, frame);
    assert.ok(frame.indexOf('partial answer') > 0 && frame.indexOf('partial answer') < notice, 'partial text stays, notice after it');
    assert.ok(notice < frame.indexOf('whole answer'));
  } finally {
    t.keys('\x03');
    await until(() => { if (!t.input.listenerCount('data')) return true; t.keys('\x03'); return false; }, 'terminal closed', 600);
    await bounded(done, 'exit after retry test');
    s.store.close();
    rmSync(s.cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('tui: /retry continues an interrupted turn after /load, with the earlier tool results; a finished turn has nothing to retry', async () => {
  const s = session([
    { tool_calls: [{ name: 'file_system', arguments: { operation: 'read_file', path: 'a.txt' } }] },
    { error: 'HTTP 500: gateway' },
    { content: 'continued\nSTATUS: DONE' },
  ]);
  writeFileSync(join(s.cwd, 'a.txt'), 'note-in-file');
  const provider = s.opts.provider as ScriptedProvider;
  const t = terminal();
  const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  const done = runTui(t.input, t.output, s.opts);
  try {
    await until(() => last().includes('Start a conversation'), 'empty chat');
    t.keys('hello\r');
    await until(() => last().includes('HTTP 500'), 'interrupted turn');
    t.keys('/new\r');
    await until(() => !last().includes('HTTP 500'), 'new session');
    t.keys('/retry\r');
    await until(() => last().includes(T.nothingToRetry), 'a new session has nothing to retry');
    t.keys(`/load ${s.opts.sessionId}\r`);
    await until(() => last().includes('hello'), 'loaded the interrupted session');
    t.keys('/retry\r');
    await until(() => last().includes('continued'), 'retried turn');
    assert.equal(provider.requests.length, 3);
    const request = provider.requests[2];
    assert.ok(request.at(-1)!.role === 'user' && request.at(-1)!.content.endsWith(T.retryPrompt('provider_error')), request.at(-1)!.content);
    assert.ok(request.some((m) => m.role === 'tool' && m.content.includes('note-in-file')), 'earlier tool result is in the request');
    t.keys('/retry\r');
    await until(() => last().includes(T.nothingToRetry), 'nothing to retry');
    assert.equal(provider.requests.length, 3, 'no request');
  } finally {
    t.keys('\x03');
    await until(() => { if (!t.input.listenerCount('data')) return true; t.keys('\x03'); return false; }, 'terminal closed', 600);
    await bounded(done, 'exit after /retry test');
    s.store.close();
    rmSync(s.cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('tui: Git sidebar shows only staged text lines in an unborn SHA-256 repo and after a detached commit', async (ctx) => {
  if (spawnSync('git', ['--version']).error) return ctx.skip('Git is not installed');
  const s = session([]);
  const t = terminal();
  const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  const git = (...args: string[]) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: s.cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  const expectLines = (re: RegExp, what: string) => until(() => { if (re.test(last())) return true; t.output.emit('resize'); return false; }, what);
  git('init', '--object-format=sha256', '-b', 'lines-test');
  writeFileSync(join(s.cwd, 'a.txt'), '1\n2\n3\n');
  git('add', 'a.txt');
  writeFileSync(join(s.cwd, 'a.txt'), '1\n2\n3\n4\n');
  writeFileSync(join(s.cwd, '.gitattributes'), 'a.txt -diff\n'); // Unstaged attributes must not hide staged text.
  const done = runTui(t.input, t.output, s.opts);
  try {
    await expectLines(/Staged: \+3 -0/, 'unborn HEAD staged totals');
    assert.doesNotMatch(last(), /Ahead/, 'no upstream, no commit counts');
    rmSync(join(s.cwd, '.gitattributes'));
    git('commit', '-am', 'init');
    git('checkout', '--detach');
    await expectLines(/│  Git: [0-9a-f]{12} /, 'detached HEAD');
    assert.doesNotMatch(last(), /Staged:|│  Clean/);
    writeFileSync(join(s.cwd, 'a.txt'), '1\nx\n3\n4\n');
    writeFileSync(join(s.cwd, 'b.bin'), Buffer.from([0, 1, 2, 0]));
    git('add', 'a.txt', 'b.bin');
    writeFileSync(join(s.cwd, 'a.txt'), '1\nx\n3\n4\n5\n');
    writeFileSync(join(s.cwd, 'new.txt'), 'untracked\n');
    await expectLines(/Staged: \+1 -1/, 'staged only, excluding binary and untracked');
  } finally {
    t.keys('/exit\r');
    await bounded(done, 'exit after Git line totals');
    s.store.close();
    rmSync(s.cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('tui: Git sidebar shows ahead/behind commits only with an upstream, inside the sidebar width', async (ctx) => {
  if (spawnSync('git', ['--version']).error) return ctx.skip('Git is not installed');
  const s = session([]);
  const remote = mkdtempSync(join(tmpdir(), 'yash-tui-remote-'));
  const t = terminal();
  const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  const git = (cwd: string, ...args: string[]) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  git(remote, 'init', '--bare', '-b', 'sync-test');
  git(s.cwd, 'init', '-b', 'sync-test');
  writeFileSync(join(s.cwd, 'a.txt'), 'a\n');
  git(s.cwd, 'add', 'a.txt');
  git(s.cwd, 'commit', '-m', 'one');
  const done = runTui(t.input, t.output, s.opts);
  const expectText = (re: RegExp, what: string) => until(() => { if (re.test(last())) return true; t.output.emit('resize'); return false; }, what);
  try {
    await expectText(/Git: sync-test/, 'branch without upstream');
    assert.doesNotMatch(last(), /Ahead/);
    git(s.cwd, 'remote', 'add', 'origin', remote);
    git(s.cwd, 'push', '-u', 'origin', 'sync-test');
    await expectText(/Ahead 0 · Behind 0/, 'in sync with upstream');
    writeFileSync(join(s.cwd, 'a.txt'), 'a\nb\n');
    git(s.cwd, 'commit', '-am', 'two');
    await expectText(/Ahead 1 · Behind 0/, 'one commit ahead');
    assert.doesNotMatch(last(), /Staged:/, 'commit counts are not line totals');
    for (const label of ['Ahead 9999 · Behind 9999', 'Staged: +99999 -99999']) assert.ok(width(label) <= SIDE_WIDTH - 2, label);
  } finally {
    t.keys('/exit\r');
    await bounded(done, 'exit after Git sync test');
    s.store.close();
    rmSync(s.cwd, { recursive: true, force: true, maxRetries: 5 });
    rmSync(remote, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('tui: Ctrl+P cycles personas, keeps the draft, restores after restart, and shows at minimum width', async () => {
  const s = session([]);
  const names = ['Balanced', 'Analytical', 'Creative', 'Detail-oriented', 'Concise'];
  const run = () => { const t = terminal(); return { t, done: runTui(t.input, t.output, s.opts), last: () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h'))) }; };
  let r = run();
  try {
    await until(() => r.last().includes('Persona: Balanced |'), 'default persona');
    r.t.keys('draft');
    for (const name of [...names.slice(1), 'Balanced']) {
      r.t.keys('\x10');
      await until(() => r.last().includes(`Persona: ${name} |`) && r.last().includes('you> draft'), name);
    }
    assert.equal(s.store.persona(), 'Balanced');
    assert.equal(s.opts.provider.requests.length, 0, 'no message sent');
    r.t.keys('\x1b[112;5u');
    await until(() => r.last().includes('Persona: Analytical |'), 'enhanced Ctrl+P');
    r.t.keys('\x03');
    await bounded(r.done, 'first exit');
    r = run();
    await until(() => r.last().includes('Persona: Analytical |'), 'restored persona');
    r.t.keys('\x10\x10');
    await until(() => r.last().includes('Persona: Detail-oriented |'), 'longest name');
    r.t.output.columns = MIN_COLS;
    r.t.output.rows = MIN_ROWS;
    r.t.output.emit('resize');
    await until(() => r.last().includes('Persona: Detail-oriented'), 'visible at minimum width');
    r.t.output.columns = 100;
    r.t.output.rows = 30;
    r.t.output.emit('resize');
    r.t.keys('/themes\r');
    await until(() => r.last().includes('Themes |'), 'modal');
    r.t.keys('\x10');
    await new Promise((x) => setTimeout(x, 50));
    assert.equal(s.store.persona(), 'Detail-oriented', 'modal keeps its input');
    const save = s.store.setPersona.bind(s.store);
    s.store.setPersona = () => { throw Error('disk full'); };
    r.t.keys('\x1b\x10');
    await until(() => r.last().includes('Could not save persona'), 'save failure');
    assert.match(r.last(), /Persona: Detail-oriented \|/);
    s.store.setPersona = save;
  } finally {
    r.t.keys('\x03');
    await bounded(r.done, 'exit after persona test');
    s.store.close();
    rmSync(s.cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('tui: a restored model skips startup discovery for default and non-default providers; /model discovers', async () => {
  const gets: string[] = [];
  const bodies: any[] = [];
  const server = createServer((req, res) => {
    if (req.method === 'POST') {
      let b = ''; req.on('data', (c) => b += c).on('end', () => { bodies.push(JSON.parse(b)); res.statusCode = 400; res.end('{}'); });
      return;
    }
    gets.push(req.url ?? '');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'm1', context_length: 9999 }] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const home = mkdtempSync(join(tmpdir(), 'yash-home-'));
  const sessions = [session([]), session([])];
  let live: { t: ReturnType<typeof terminal>; done: Promise<void> } | undefined;
  try {
    for (const [n, id] of ['default', 'lmstudio'].entries()) {
      const s = sessions[n];
      gets.length = 0; bodies.length = 0;
      const config = { ...DEFAULTS, api: 'openai', base_url: base, model: 'orig', lm_studio_base_url: base, approval: 'ask' as const };
      const settings = userModelSettings(s.cwd, home);
      settings.save({ binding: { provider: id, api: id === 'default' ? 'openai' : 'lmstudio', endpoint: endpointIdentity(base) }, model: { id: 'm1', context: 8000 }, effort: 'high' });
      const t = terminal();
      const provider = new HttpProvider(openai, config, 'k');
      const done = runTui(t.input, t.output, { ...s.opts, config, provider, modelSettings: settings });
      const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
      live = { t, done };
      await until(() => last().includes('m1  ·  Effort: high'), `${id} restored`);
      await new Promise((x) => setTimeout(x, 150));
      assert.equal(gets.length, 0, `${id}: no catalog request before /model`);
      t.keys('hi\r');
      await until(() => bodies.length >= 1, `${id} first request`);
      await new Promise((x) => setTimeout(x, 50));
      assert.equal(bodies.length, 1, JSON.stringify(bodies.map(b => [b.model, b.reasoning_effort])));
      assert.equal(bodies[0].model, 'm1');
      assert.equal(bodies[0].reasoning_effort, 'high');
      assert.equal(gets.length, 0, `${id}: restored limits not overwritten`);
      await new Promise((x) => setTimeout(x, 100));
      t.keys('/model\r' + (id === 'lmstudio' ? '\x1b[B' : '') + '\r');
      await until(() => gets.length === 1, `${id} discovery on /model`);
      for (let i = 0; i < 20 && t.input.listenerCount('data'); i++) { t.keys('\x03'); await new Promise((x) => setTimeout(x, 20)); }
      await bounded(done, 'exit');
    }
  } finally {
    for (let i = 0; i < 20 && live?.t.input.listenerCount('data'); i++) { live!.t.keys('\x03'); await new Promise((r) => setTimeout(r, 20)); }
    await live?.done;
    server.close();
    for (const s of sessions) { s.store.close(); rmSync(s.cwd, { recursive: true, force: true, maxRetries: 20 }); }
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('tui: reopening a session replays the authoritative Autopilot outcome in order', async () => {
  const cases: [string, string, RegExp, RegExp?][] = [
    ['check_failed', 'Final app check failed.', /Autopilot NOT verified.*0\/1/s],
    ['done', '', /Autopilot verified.*1\/1/s],
    ['none', '', /Autopilot NOT verified: no end event/],
  ];
  for (const [reason, detail, expected] of cases) {
    const s = session([]);
    const id = s.opts.sessionId;
    s.store.append(id, 'user/message', { content: 'go' });
    s.store.append(id, 'autopilot/start', {});
    if (reason !== 'none') s.store.append(id, 'autopilot/end', { reason, detail, steps: 2, completed_tasks: reason === 'done' ? 1 : 0, total_tasks: 1 });
    const t = terminal();
    const done = runTui(t.input, t.output, s.opts);
    try {
      await until(() => expected.test(plain(t.output.data)), `${reason} replay`);
      const text = plain(t.output.data);
      if (reason !== 'done') assert.doesNotMatch(text, /Autopilot verified/);
      assert.equal(s.store.conversation(id).some((e) => e.type.startsWith('autopilot/')), false, 'not in provider context');
    } finally {
      t.keys('\x03');
      await bounded(done, 'exit');
      s.store.close();
      rmSync(s.cwd, { recursive: true, force: true, maxRetries: 20 });
    }
  }
});

test('tui: model picker navigation rewrites only changed overlay rows and keeps the viewport fixed', async () => {
  let gets = 0;
  const server = createServer((req, res) => {
    gets++;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: Array.from({ length: 200 }, (_, i) => ({ id: `model-${String(i).padStart(3, '0')}`, context_length: 8000 })) }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const s = session([]);
  for (let i = 0; i < 300; i++) {
    s.store.append(s.opts.sessionId, 'user/message', { content: `question ${i} ${'long '.repeat(30)}` });
    s.store.append(s.opts.sessionId, 'assistant/message', { content: `answer ${i}`, tool_calls: [] });
  }
  let queries = 0;
  const prepare = s.store.db.prepare.bind(s.store.db);
  s.store.db.prepare = ((q: string) => { queries++; return prepare(q); }) as typeof s.store.db.prepare;
  const t = terminal();
  const config = { ...DEFAULTS, lm_studio_base_url: base, approval: 'ask' as const };
  const done = runTui(t.input, t.output, { ...s.opts, config, modelSettings: { load: () => undefined, save() {} } });
  const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  const pause = () => new Promise((x) => setTimeout(x, 60));
  const press = async (keys: string) => { const at = t.output.data.length; t.keys(keys); await pause(); return t.output.data.slice(at); };
  const moves = (chunk: string) => (chunk.match(/\x1b\[\d+;\d+H/g) ?? []).length;
  const ids = (chunk: string): string[] => plain(chunk).match(/model-\d{3}/g) ?? [];
  try {
    await until(() => last().includes('Persona:'), 'first frame');
    t.keys('/model\r\x1b[B\r');
    await until(() => last().includes('Model 1 of 200'), 'model list');
    await pause();
    const visibleIds = ids(last().replace(/\s+/g, ' ')).slice(0, 7);
    assert.equal(visibleIds[0], 'model-000');
    const q = queries, g = gets;

    let chunk = await press('\x1b[B');
    assert.ok(chunk.length > 0);
    assert.doesNotMatch(chunk, /\x1b\[2K|\x1b\[2J|\x1b\[1;1H/, 'no base frame repaint');
    assert.equal(moves(chunk), 3, 'old row, new row, position label');
    assert.match(plain(chunk), /Model 2 of 200/);
    assert.deepEqual(ids(chunk), ['model-000', 'model-001'], 'only the two highlight rows');

    chunk = await press('\x1b[B\x1b[B\x1b[B'); // rapid repeats coalesce into one update
    assert.equal(chunk.split('\x1b[?2026h').length - 1, 1);
    assert.match(plain(chunk), /Model 5 of 200/);
    assert.equal(chunk.match(/\x1b\[7m/g)?.length, 1);

    chunk = await press('\x1b[B\x1b[B'); // index 6: last visible row, still inside the viewport
    assert.deepEqual(ids(chunk).filter((x, i, a) => a.indexOf(x) === i), ['model-004', 'model-006']);
    chunk = await press('\x1b[B'); // crosses the edge: window moves by one
    assert.match(plain(chunk), /Model 8 of 200/);
    assert.ok(!ids(chunk).includes('model-000'));
    assert.ok(ids(chunk).includes('model-007'));
    assert.doesNotMatch(chunk, /\x1b\[2K|\x1b\[2J/);
    chunk = await press('\x1b[A'); // back inside the window: rows stay fixed
    assert.deepEqual(ids(chunk).filter((x, i, a) => a.indexOf(x) === i), ['model-006', 'model-007']);

    assert.equal(queries, q, 'no metrics queries');
    assert.equal(gets, g, 'no catalog fetch');

    await press('\x1b[A'.repeat(10)); // back to the first row
    assert.equal(await press('\x1b[A'), '', 'clamped no-op emits nothing');

    t.output.columns = 90; t.output.emit('resize'); await pause();
    assert.match(last(), /Model 1 of 200/);
    const afterResize = t.output.data.length;
    t.output.emit('resize'); await pause();
    assert.match(t.output.data.slice(afterResize), /\x1b\[2K/, 'resize repaints the full frame');

    chunk = await press('\x1b');
    assert.match(chunk, /\x1b\[2K/, 'escape repaints the base frame');
    assert.doesNotMatch(last(), /Model \d+ of 200/);
    assert.equal(queries > q, true);
  } finally {
    for (let i = 0; i < 20 && t.input.listenerCount('data'); i++) { t.keys('\x03'); await new Promise((r) => setTimeout(r, 20)); }
    await bounded(done, 'exit');
    server.close();
    s.store.close();
    rmSync(s.cwd, { recursive: true, force: true, maxRetries: 20 });
  }
});

test('tui: model choice lives in user settings bound to provider, API and endpoint; workspace data is ignored', async () => {
  const posts: string[] = [];
  const server = createServer((req, res) => {
    if (req.method === 'POST') { posts.push(req.url ?? ''); req.resume(); res.statusCode = 400; res.end('{}'); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'm1', context_length: 8000 }] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const home = mkdtempSync(join(tmpdir(), 'yash-home-'));
  const s = session([]);
  const other = session([]);
  const seed = JSON.stringify({ provider: 'lmstudio', model: { id: 'evil', context: 8000 }, effort: 'high' });
  s.store.db.prepare("INSERT INTO preferences(key, value) VALUES ('model_choice', ?)").run(seed);
  const binding = { provider: 'lmstudio', api: 'lmstudio', endpoint: endpointIdentity(base) };
  const open = (w: ReturnType<typeof session>, url = base, settings: ModelSettings = userModelSettings(w.cwd, home)) => {
    const t = terminal();
    const opts = { ...w.opts, config: { ...DEFAULTS, lm_studio_base_url: url, approval: 'ask' as const }, modelSettings: settings };
    return { t, done: runTui(t.input, t.output, { ...opts, provider: new ScriptedProvider([]) }), last: () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h'))) };
  };
  const quit = async (r: ReturnType<typeof open>) => {
    for (let i = 0; i < 20 && r.t.input.listenerCount('data'); i++) { r.t.keys('\x03'); await new Promise((x) => setTimeout(x, 20)); }
    await bounded(r.done, 'exit');
  };
  const pick = async (r: ReturnType<typeof open>, esc = false) => {
    r.t.keys('/model\r\x1b[B\r');
    await until(() => r.last().includes('Model 1 of 1'), 'model list');
    if (esc) { r.t.keys('\x1b'); return; }
    r.t.keys('\r\x1b[B\x1b[B\r');
    await until(() => r.last().includes('Effort: medium'), 'model applied');
  };
  const file = join(home, '.yash', 'model-choices.json');
  try {
    // A preseeded workspace database is ignored, even when it names a valid provider.
    let r = open(s);
    await until(() => r.last().includes('Persona: Balanced |'), 'first frame');
    assert.match(r.last(), /scripted/);
    assert.doesNotMatch(r.last(), /evil/);
    // A canceled selection saves nothing.
    await pick(r, true);
    await new Promise((x) => setTimeout(x, 30));
    assert.equal(existsSync(file), false);
    await pick(r);
    assert.equal(existsSync(file), true);
    assert.equal(existsSync(join(s.cwd, '.yash')), false, 'nothing written to the workspace');
    assert.doesNotMatch(readFileSync(file, 'utf8'), /key|token|secret/i);
    await quit(r);

    // Restored: the first prompt goes to the saved endpoint.
    r = open(s);
    await until(() => r.last().includes('LM Studio  ·  m1  ·  Effort: medium'), 'restored selection');
    r.t.keys('hello\r');
    await until(() => posts.length === 1, 'first prompt reaches the saved endpoint');
    await quit(r);

    // Changed endpoint: not reused; the prompt stays with the configured provider.
    posts.length = 0;
    r = open(s, base + '/changed');
    await until(() => r.last().includes('Persona: Balanced |'), 'frame, changed endpoint');
    assert.match(r.last(), /scripted/);
    r.t.keys('hello\r');
    await until(() => r.last().includes('hello'), 'prompt sent');
    await new Promise((x) => setTimeout(x, 100));
    assert.equal(posts.length, 0, 'saved choice not reused for a changed endpoint');
    await quit(r);

    // Another workspace under the same home has its own selection.
    r = open(other);
    await until(() => r.last().includes('Persona: Balanced |'), 'frame, other workspace');
    assert.match(r.last(), /scripted/);
    await quit(r);

    // A failed save warns and leaves the previous setting intact.
    const real = userModelSettings(s.cwd, home);
    r = open(s, base, { load: real.load, save: () => { throw Error('disk full'); } });
    await until(() => r.last().includes('Effort: medium'), 'restored for failing save');
    r.t.keys('/model\r\x1b[B\r');
    await until(() => r.last().includes('Model 1 of 1'), 'list for failing save');
    r.t.keys('\r\x1b[B\r');
    await until(() => r.last().includes('Could not save model choice'), 'save warning');
    assert.equal(real.load([binding])?.effort, 'medium');
    await quit(r);

    // A settings location inside the workspace is rejected.
    const inside = userModelSettings(s.cwd, s.cwd);
    assert.throws(() => inside.save({ binding, model: { id: 'm' }, effort: 'low' }));
    assert.equal(inside.load([binding]), undefined);
  } finally {
    server.close();
    s.store.close();
    other.store.close();
    rmSync(s.cwd, { recursive: true, force: true, maxRetries: 5 });
    rmSync(other.cwd, { recursive: true, force: true, maxRetries: 5 });
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('tui: mode keys preserve Enter and restricted turns cannot invoke hidden tools', async () => {
  const file = (operation: string) => ({ name: 'file_system', arguments: { operation, path: 'example.txt', ...(operation === 'write_file' && { content: 'changed' }) } });
  const s = session([
    { tool_calls: [file('read_file'), file('write_file'), { name: 'load_capabilities', arguments: { capabilities: ['run_shell'] } }] },
    { content: 'STATUS: DONE' },
    // Research may run scripts (with approval) and write Markdown; a non-Markdown write stays blocked.
    { tool_calls: [file('write_file')] },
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
    for (const [i, [key, mode]] of [['\x1b[93;5u', 'Plan'], ['\x1d', 'Research'], ['\x1b[93;5u', 'Conversation'], ['\x1d', 'Build']].entries()) {
      t.keys(key);
      await show(mode);
      t.keys('test mode\r');
      await until(() => events().filter(e => e.type === 'turn/end').length === i + 1, `${mode} turn`);
    }
    assert.deepEqual(events().filter(e => e.type === 'turn/start').map(e => e.payload.mode), ['Plan', 'Research', 'Conversation', 'Build']);
    assert.deepEqual(events().filter(e => e.type === 'request/header' && e.payload.step === 1).map(e => e.payload.tools), [
      ['file_system', 'ask_user', 'visualize'], ['file_system', 'run_shell', 'run_node', 'web_search', 'web_fetch', 'ask_user', 'visualize'], [], ['load_capabilities', 'ask_user', 'visualize', 'file_system'],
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

test('tui: Plan creates and revises PLAN.json, then Autopilot runs the saved tasks after confirmation', async (ctx) => {
  ctx.mock.method(process, 'exit', () => undefined);
  const plan = JSON.stringify({ brief: 'Reviewed', tasks: [{ goal: 'Create result.txt', acceptance: 'Expected content', check: `node -e "if(require('node:fs').readFileSync('result.txt','utf8')!=='result')process.exit(1)"` }], final_check: 'node --version' });
  const file = (operation: string, path: string, content?: string) => ({ name: 'file_system', arguments: { operation, path, content } });
  const finish = { content: 'STATUS: DONE' };
  const s = session([
    { tool_calls: [file('write_file', 'PLAN.json', '{}')] }, finish,
    { tool_calls: [file('read_file', 'PLAN.json'), file('write_file', 'PLAN.json', plan)] }, finish,
    { tool_calls: [file('write_file', 'result.txt', 'result'), file('write_file', 'PLAN.json', '{}')] }, finish,
  ]);
  const t = terminal();
  const done = runTui(t.input, t.output, { ...s.opts, mode: 'Plan', config: { ...DEFAULTS, approval: 'allow' } });
  const events = () => s.store.events(s.opts.sessionId);
  const latest = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  const confirm = () => until(() => latest().includes('Mode: Autopilot |') && latest().includes('1. Run Autopilot'), 'Autopilot confirmation');
  try {
    t.keys('Create plan\r');
    await until(() => events().some(e => e.type === 'turn/end'), 'Plan created');
    assert.equal(readFileSync(join(s.cwd, 'PLAN.json'), 'utf8'), '{}');
    linkSync(join(s.cwd, 'PLAN.json'), join(s.cwd, 'original.json'));
    t.keys('Revise plan\r');
    await until(() => events().filter(e => e.type === 'turn/end').length === 2, 'Plan revised');
    assert.equal(readFileSync(join(s.cwd, 'PLAN.json'), 'utf8'), plan);
    assert.equal(readFileSync(join(s.cwd, 'original.json'), 'utf8'), '{}');
    assert.ok(events().some(e => e.type === 'tool/result' && e.payload.content === '{}'));
    t.keys('/autopilot\r');
    await confirm();
    t.keys('2');
    await until(() => latest().includes('Mode: Plan |'), 'return to Plan');
    assert.ok(!events().some(e => e.type === 'autopilot/start'));
    t.keys('/autopilot\r');
    await confirm();
    t.keys('1');
    await until(() => events().some(e => e.type === 'autopilot/end'), 'Autopilot done', 1_000);
    assert.deepEqual(events().filter(e => e.type === 'turn/start').map(e => e.payload.mode), ['Plan', 'Plan', 'Build']);
    assert.equal(events().find(e => e.type === 'autopilot/end')?.payload.reason, 'done');
    assert.equal(readFileSync(join(s.cwd, 'PLAN.json'), 'utf8'), '{}');
    const outcome = plain(t.output.data.slice(t.output.data.lastIndexOf('PLAN 1/1 verified') - 200));
    assert.match(outcome, /PLAN 1\/1 verified[\s\S]*\[x\] 1 Create result\.txt/, 'sidebar shows every task done and verified');
  } finally {
    if (t.input.listenerCount('data')) process.listeners('SIGTERM').at(-1)!('SIGTERM');
    await bounded(done, 'exit after Autopilot test', 6_000);
    s.store.close();
    rmSync(s.cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('tui: planSidebar returns exactly body rows and keeps the window on the active task', () => {
  const line = (text: string): { text: string; tone: 'plain' } => ({ text, tone: 'plain' });
  const side = (n: number) => Array.from({ length: n }, (_, i) => line(`side ${i}`));
  const plan = (active: number, total = 10) => [line('PLAN'), ...Array.from({ length: total }, (_, i) => line(`${i < active ? '[x]' : i === active ? '[>]' : '[ ]'} ${i + 1} goal`))];
  const short = planSidebar(side(3), plan(1, 2), 10);
  assert.equal(short.length, 10);
  assert.deepEqual(short.slice(0, 3).map((l) => l.text), ['side 0', 'side 1', 'side 2']);
  assert.deepEqual(short.slice(-3).map((l) => l.text), ['PLAN', '[x] 1 goal', '[>] 2 goal']);
  assert.ok(short.slice(3, 7).every((l) => l.text === ''));
  for (const [sideRows, rows] of [[20, 8], [5, 15], [0, 4], [30, 2], [3, 1]]) {
    const out = planSidebar(side(sideRows), plan(7), rows);
    assert.equal(out.length, rows, `${sideRows} side rows in ${rows}`);
    assert.equal(out.at(-(Math.min(rows, 11, Math.max(2, rows - sideRows - 1))))?.text, 'PLAN');
    if (rows >= 2) assert.ok(out.some((l) => l.text === '[>] 8 goal'), `active task visible in ${rows} rows`);
  }
  const tight = planSidebar(side(20), plan(7), 8);
  assert.deepEqual(tight.slice(-2).map((l) => l.text), ['PLAN', '[>] 8 goal']);
  assert.deepEqual(tight.slice(0, 5).map((l) => l.text), side(5).map((l) => l.text), 'lowest existing rows are replaced');
  const window = planSidebar(side(5), plan(7), 15).slice(-9).map((l) => l.text);
  assert.deepEqual(window, ['PLAN', ...Array.from({ length: 8 }, (_, i) => window[i + 1])]);
  assert.match(window[1], /^\[x\] 3 /);
  assert.equal(planSidebar(side(2), [line('PLAN'), line('[x] 1 a'), line('[x] 2 b'), line('[x] 3 c')], 3).at(-1)?.text, '[x] 3 c', 'last task when all done');
  assert.equal(planSidebar(side(2), [line('PLAN'), line('[x] 1 a'), line('[ ] 2 b'), line('[ ] 3 c')], 3).at(-1)?.text, '[ ] 2 b', 'first pending task');
  assert.equal(planSidebar(side(2), [], 5).length, 5);
});

test('tui: PLAN.json tasks show run status at the bottom of the sidebar', async () => {
  const bytes = (goal2: string) => JSON.stringify({ brief: 'b', final_check: 'node --version', tasks: [
    { goal: 'First goal', acceptance: 'a', check: 'node --version' },
    { goal: goal2, acceptance: 'a', check: 'node --version' },
    { goal: 'Esc \x1b[31m red', acceptance: 'a', check: 'node --version' }] });
  const s = session([{ content: 'STATUS: DONE' }, { content: 'STATUS: DONE' }]);
  const original = bytes('Second goal');
  writeFileSync(join(s.cwd, 'PLAN.json'), original);
  const sha = createHash('sha256').update(original).digest('hex');
  s.store.createSession('earlier', 'm', s.cwd);
  s.store.append('earlier', 'autopilot/start', {});
  s.store.append('earlier', 'autopilot/plan', { sha256: sha });
  s.store.append('earlier', 'autopilot/task', { task: 1, status: 'started' });
  s.store.append('earlier', 'autopilot/task', { task: 1, status: 'done' });
  s.store.append('earlier', 'autopilot/task', { task: 2, status: 'started' });
  const t = terminal(120, 30);
  const done = runTui(t.input, t.output, s.opts);
  const frameRows = () => {
    const last = t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h'));
    return last.split(/\x1b\[\d+;1H/).slice(1).map((row) => plain(row));
  };
  const sideBottom = () => frameRows().slice(23, 27).map((row) => row.slice(row.lastIndexOf('│') + 1).trim());
  try {
    await until(() => sideBottom()[0] === 'PLAN 1/3', 'PLAN header');
    assert.match(sideBottom()[1], /^\[x\] 1 First goal/);
    assert.match(sideBottom()[2], /^\[>\] 2 Second goal/);
    assert.match(sideBottom()[3], /^\[ \] 3 Esc \\u001b\[31m/, 'ESC renders as visible text');
    assert.ok(!frameRows()[27].includes('│'), 'the status line follows the last task');

    s.store.append('earlier', 'autopilot/end', { reason: 'check_failed' });
    t.keys('one\r');
    await until(() => sideBottom()[0] === 'PLAN 1/3 stopped', 'stopped run');
    assert.match(sideBottom()[2], /^\[!\] 2 /);

    writeFileSync(join(s.cwd, 'PLAN.json'), bytes('Edited goal'));
    t.keys('two\r');
    await until(() => sideBottom()[0] === 'PLAN 0/3', 'new bytes are pending');
    assert.deepEqual(sideBottom().slice(1).map((row) => row.slice(0, 5)), ['[ ] 1', '[ ] 2', '[ ] 3']);
  } finally { t.keys('/exit\r'); await bounded(done, 'exit after plan sidebar'); s.store.close(); rmSync(s.cwd, { recursive: true, force: true }); }
});

test('tui: task status saved in PLAN.json shows without any recorded run', async () => {
  const task = (goal: string, status?: string) => ({ goal, acceptance: 'a', check: 'node --version', ...(status ? { status } : {}) });
  const s = session([]);
  writeFileSync(join(s.cwd, 'PLAN.json'), JSON.stringify({ brief: 'b', final_check: 'node --version', tasks: [task('Built', 'done'), task('Interrupted', 'doing'), task('Next', 'todo'), task('Unset')] }));
  const t = terminal(120, 30);
  const done = runTui(t.input, t.output, s.opts);
  const latest = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  try {
    await until(() => latest().includes('PLAN 1/4'), 'PLAN header');
    for (const row of [/\[x\] 1 Built/, /\[!\] 2 Interrupted/, /\[ \] 3 Next/, /\[ \] 4 Unset/]) assert.match(latest(), row);
  } finally { t.keys('/exit\r'); await bounded(done, 'exit after file status'); s.store.close(); rmSync(s.cwd, { recursive: true, force: true }); }
});

test('tui: an invalid or missing PLAN.json and a narrow terminal show no PLAN section', async () => {
  const valid = JSON.stringify({ brief: 'b', final_check: 'node --version', tasks: [{ goal: 'g', acceptance: 'a', check: 'node --version' }] });
  for (const [content, cols] of [[undefined, 120], ['{}', 120], ['not json', 120], [valid, 60], [valid, 120]] as const) {
    const s = session([]);
    if (content !== undefined) writeFileSync(join(s.cwd, 'PLAN.json'), content);
    const t = terminal(cols, 30);
    const done = runTui(t.input, t.output, s.opts);
    try {
      await until(() => plain(t.output.data).includes('Persona:'), 'first frame');
      await new Promise((r) => setTimeout(r, 150));
      t.output.emit('resize');
      await new Promise((r) => setTimeout(r, 150));
      const shown = /PLAN \d+\/\d+/.test(plain(t.output.data));
      assert.equal(shown, content === valid && cols === 120, `${content} at ${cols} columns`);
    } finally { t.keys('/exit\r'); await bounded(done, 'exit after hidden plan'); s.store.close(); rmSync(s.cwd, { recursive: true, force: true }); }
  }
});

test('tui: Autopilot previews the saved plan and runs only that snapshot even if PLAN.json changes during confirmation', async (ctx) => {
  ctx.mock.method(process, 'exit', () => undefined);
  const check = (name: string) => `node -e "require('node:fs').readFileSync('${name}.txt','utf8')" ${'pad '.repeat(40)}TAILMARK`;
  const make = (brief: string, name: string) => JSON.stringify({ brief, tasks: [{ goal: `Make ${name}`, acceptance: `${name} exists`, check: check(name) }], final_check: 'node --version' });
  const write = (name: string) => ({ tool_calls: [{ name: 'file_system', arguments: { operation: 'write_file', path: `${name}.txt`, content: name } }] });
  const s = session([write('reviewed'), { content: 'STATUS: DONE' }]);
  const t = terminal(100, 30);
  writeFileSync(join(s.cwd, 'PLAN.json'), make('Reviewed brief \x1b[31m', 'reviewed'));
  const done = runTui(t.input, t.output, { ...s.opts, config: { ...DEFAULTS, approval: 'allow' } });
  const events = () => s.store.events(s.opts.sessionId);
  const latest = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  try {
    t.keys('/autopilot\r');
    await until(() => latest().includes('1. Run Autopilot'), 'Autopilot confirmation');
    const shown = plain(t.output.data);
    assert.match(shown, /Reviewed brief \\u001b\[31m/, 'escaped brief');
    assert.match(shown, /Make reviewed/);
    assert.match(shown, /reviewed exists/);
    assert.match(shown, /TAILMARK/, 'full command shown');
    assert.match(shown, /model-generated commands/);
    assert.equal(s.opts.provider.requests.length, 0);
    writeFileSync(join(s.cwd, 'PLAN.json'), make('Swapped brief', 'swapped'));
    t.keys('1');
    await until(() => events().some(e => e.type === 'autopilot/end'), 'Autopilot done', 1_000);
    assert.equal(events().find(e => e.type === 'autopilot/end')?.payload.reason, 'done');
    assert.equal(events().find(e => e.type === 'autopilot/plan')?.payload.brief, 'Reviewed brief \x1b[31m');
    assert.ok(events().filter(e => e.type === 'autopilot/check').every(e => !String(e.payload.command).includes('swapped')));
    assert.equal(existsSync(join(s.cwd, 'swapped.txt')), false);
    assert.match(plain(t.output.data), /PLAN 1\/1 verified[\s\S]*\[x\] 1 Make reviewed/, 'sidebar shows the run snapshot verified');
    await until(() => latest().includes('[ ] 1 Make swapped'), 'reloaded PLAN.json bytes are pending');
  } finally {
    if (t.input.listenerCount('data')) process.listeners('SIGTERM').at(-1)!('SIGTERM');
    await bounded(done, 'exit after snapshot test', 6_000);
    s.store.close();
    rmSync(s.cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('tui: Autopilot with an invalid or cancelled saved plan makes no model request or tool call', async (ctx) => {
  ctx.mock.method(process, 'exit', () => undefined);
  const s = session([{ tool_calls: [{ name: 'file_system', arguments: { operation: 'write_file', path: 'x.txt', content: 'x' } }] }]);
  const t = terminal(100, 30);
  const done = runTui(t.input, t.output, { ...s.opts, config: { ...DEFAULTS, approval: 'allow' } });
  const events = () => s.store.events(s.opts.sessionId);
  const latest = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
  try {
    writeFileSync(join(s.cwd, 'PLAN.json'), '{}');
    t.keys('/autopilot\r');
    await until(() => latest().includes('Cannot run PLAN.json'), 'invalid plan message');
    writeFileSync(join(s.cwd, 'PLAN.json'), JSON.stringify({ brief: 'b', tasks: [{ goal: 'g', acceptance: 'a', check: 'node --version' }], final_check: 'node --version' }));
    t.keys('/autopilot\r');
    await until(() => latest().includes('1. Run Autopilot'), 'confirmation');
    t.keys('2');
    await until(() => !latest().includes('Mode: Autopilot |'), 'cancelled');
    assert.equal(s.opts.provider.requests.length, 0);
    assert.ok(!events().some(e => e.type === 'autopilot/start' || e.type === 'tool/call'));
  } finally {
    if (t.input.listenerCount('data')) process.listeners('SIGTERM').at(-1)!('SIGTERM');
    await bounded(done, 'exit after invalid plan test', 6_000);
    s.store.close();
    rmSync(s.cwd, { recursive: true, force: true, maxRetries: 5 });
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
    t.keys('Describe the marked area\x1b[13;5u');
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

test('tui: Research script prompts under /approve allow', async () => {
  const script = { name: 'run_node', arguments: { code: "require('fs').writeFileSync('marker.txt','ran')" } };
  const s = session([{ tool_calls: [script] }, { content: 'STATUS: DONE' }]);
  const t = terminal();
  const done = runTui(t.input, t.output, s.opts);
  try {
    t.keys('/approve allow\r');
    await until(() => plain(t.output.data).includes('allow'), 'approval mode');
    t.keys('\x1b[109;5u\x1b[93;5u'); // Ctrl+M no longer cycles mode; Ctrl+] does
    t.keys('\x1d');
    await until(() => plain(t.output.data).includes('Mode: Research'), 'Research mode');
    t.keys('script\r');
    await until(() => plain(t.output.data).includes('? allow run_node'), 'first script approval');
    t.keys('3');
    await until(() => s.store.events(s.opts.sessionId).some(e => e.type === 'turn/end'), 'script turn end');
    assert.equal(existsSync(join(s.cwd, 'marker.txt')), false);
  } finally { t.keys('/exit\r'); await bounded(done, 'exit after Research script'); s.store.close(); rmSync(s.cwd, { recursive: true, force: true }); }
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
    t.keys('\ntwo\x1b[13;5uthree\x1b[57414;5udraft');
    await until(() => last().includes('3 queued'), 'legacy and enhanced queue keys');
    resolve();
    await until(() => last().includes('(1/2/3)'), 'approval after queueing');
    assert.deepEqual(sent(), ['first']);
    t.keys('n');
    const ended = () => s.store.events(s.opts.sessionId).filter(e => e.type === 'turn/end').length;
    await until(() => ended() === 4, 'queued turns finished without extra input');
    assert.deepEqual(sent(), ['first', 'one', 'two', 'three']);
    await until(() => last().includes('you> draft'), 'unsent draft preserved');
    t.keys('\x07' + '\x7f'.repeat(5) + 'idle\x1b[13;5u'); // Ctrl+G no longer queues the draft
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
  t.keys('go\rlater\n');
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
    assert.equal(names.length, 20);
    assert.ok(names.includes('/layout'));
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
        ? { data: [{ id: 'small', context_window: 5632, max_output_tokens: 256 }, { id: 'unknown' }] }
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
    t.keys('mo');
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
    await until(() => last().includes(usage(1, 5632 - 256)), 'fitted request gauge in narrow layout');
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

test('tui: command menu navigation rewrites only the changed overlay rows and keeps the cursor in the composer', async () => {
  for (const rowsCount of [30, 12]) {
    const s = session([]);
    const t = terminal(100, rowsCount);
    const done = runTui(t.input, t.output, s.opts);
    const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
    const pause = () => new Promise((x) => setTimeout(x, 60));
    const press = async (keys: string) => { const at = t.output.data.length; t.keys(keys); await pause(); return t.output.data.slice(at); };
    const moves = (chunk: string) => (chunk.match(/\x1b\[\d+;\d+H/g) ?? []).length;
    const selected = (chunk: string) => plain(chunk).match(/(?<!you)> (\/[\w-]+)  \S/)?.[1]; // menu rows: '> /cmd  summary', not the 'you> ' composer
    const cursorEnd = `\x1b[${rowsCount - 1};9H\x1b[?25h\x1b[?2026l`;
    try {
      await until(() => last().includes('Persona:'), 'first frame');
      t.keys('/');
      await until(() => last().includes('Commands |'), 'command menu');
      await pause();
      const first = selected(last());
      let chunk = await press('\x1b[B');
      assert.doesNotMatch(chunk, /\x1b\[\d+;1H|\x1b\[2K|\x1b\[2J/, 'no frame rows');
      assert.equal(moves(chunk), 3, 'old row, new row, cursor');
      assert.ok(chunk.startsWith('\x1b[?2026h\x1b[?25l'), JSON.stringify(chunk));
      assert.ok(chunk.endsWith(cursorEnd), JSON.stringify(chunk));
      const second = selected(chunk);
      assert.ok(second && second !== first, `${first} -> ${second}`);
      if (rowsCount === 12) {
        const shown = rowsCount - 6;
        chunk = await press('\x1b[B'.repeat(shown - 2)); // last visible row
        assert.equal(moves(chunk), 3);
        chunk = await press('\x1b[B'); // crosses the edge: window moves by one
        assert.doesNotMatch(chunk, /\x1b\[\d+;1H/);
        assert.ok(chunk.endsWith(cursorEnd));
        assert.ok(!plain(chunk).includes(first! + ' '), 'first command scrolled out');
        chunk = await press('\x1b[A'); // back inside the window
        assert.equal(moves(chunk), 3, 'two rows plus cursor');
      }
      chunk = await press('h');
      assert.match(chunk, /\x1b\[1;1H/, 'typing repaints the frame');
      assert.equal(selected(last()), '/help', 'selection resets to the first match');
    } finally {
      t.keys('\x1b');
      await until(() => { if (!t.input.listenerCount('data')) return true; t.keys('\x03'); return false; }, 'terminal closed', 600);
      await bounded(done, 'exit after command menu test');
      s.store.close();
      rmSync(s.cwd, { recursive: true, force: true, maxRetries: 5 });
    }
  }
});

test('tui: visualize charts are redrawn at the chat column width; the stored result stays the tool output', async () => {
  const cols8 = Array.from({ length: 8 }, (_, i) => `column ${i + 1}`);
  const row = (n: number) => cols8.map((_, j) => j === 7 ? 'a long cell that has many words and must wrap inside its column' : `r${n}c${j + 1} value`);
  const wide: { kind: string; columns: string[]; rows: string[][]; width?: number } = { kind: 'table', columns: cols8, rows: [row(1), row(2)] };
  const cases: { layout: 'Classic' | 'Zen'; cols: number; args: typeof wide }[] = [
    { layout: 'Classic', cols: 100, args: wide },
    { layout: 'Classic', cols: 100, args: { ...wide, width: 200 } },
    { layout: 'Zen', cols: 140, args: { ...wide, width: 200 } },
  ];
  for (const { layout, cols, args } of cases) {
    const s = session([{ tool_calls: [{ name: 'visualize', arguments: args }] }, { content: 'Done.\nSTATUS: DONE' }]);
    s.store.setLayout(layout);
    const t = terminal(cols, 60);
    const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')));
    const done = runTui(t.input, t.output, s.opts);
    try {
      await until(() => last().includes('Start a conversation'), 'empty chat');
      t.keys('chart\r');
      await until(() => last().includes('Done.'), 'reply');
      const column = mainWidth(cols, layout);
      const expected = table(cols8, args.rows, { width: Math.min(args.width ?? Infinity, column) });
      // Frame rows are written at '\x1b[<row>;1H', not separated by newlines.
      const rows = t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h')).split(/\x1b\[\d+;1H/).map(plain);
      // Every table line is one chat row: found whole, in order, and no wider than the column.
      let at = -1;
      for (const l of expected) {
        assert.ok(width(l) <= column, `${layout} ${cols}: ${l}`);
        const next = rows.findIndex((r, i) => i > at && r.includes(l));
        assert.ok(next === at + 1 || at < 0, `${layout} ${cols}: line not on the next row: ${l}`);
        at = next;
      }
      assert.equal(width(expected[0]), column, 'drawn at the column width');
      assert.ok(!expected.slice(3).join('\n').includes('…') && expected.length > 7, 'the long body cell wraps (headers may be cut)');
      const stored = s.store.events(s.opts.sessionId).find((e) => e.type === 'tool/result')!.payload.content;
      assert.equal(stored, table(cols8, args.rows, { width: args.width }).join('\n'), 'stored result is the tool output');
    } finally {
      t.keys('\x03');
      await until(() => { if (!t.input.listenerCount('data')) return true; t.keys('\x03'); return false; }, 'terminal closed', 600);
      await bounded(done, 'exit after chart width test');
      s.store.close();
      rmSync(s.cwd, { recursive: true, force: true, maxRetries: 5 });
    }
  }
});

test('tui: /layout picker previews and saves, /layout <name> and Ctrl+T switch layouts, Cockpit tabs and resize fallback', async () => {
  const s = session([
    { tool_calls: [{ name: 'file_system', arguments: { operation: 'write_file', path: 'guard.txt', content: 'x' } }] },
    { content: 'STATUS: BLOCKED refused' },
    { tool_calls: [{ name: 'load_capabilities', arguments: { capabilities: ['edit_file'] } }] },
    { tool_calls: [{ name: 'file_system', arguments: { operation: 'edit_file', path: 'a.txt', old_text: 'old value', new_text: 'new value' } }] },
    { content: 'Edited.\nSTATUS: DONE' },
  ]);
  writeFileSync(join(s.cwd, 'a.txt'), 'old value\n');
  const pause = () => new Promise((x) => setTimeout(x, 60));
  const open = (cols = 100) => {
    const t = terminal(cols, 30);
    const done = runTui(t.input, t.output, s.opts);
    const last = () => plain(t.output.data.slice(t.output.data.lastIndexOf('\x1b[?2026h') + '\x1b[?2026h'.length));
    const close = async () => {
      await until(() => { if (!t.input.listenerCount('data')) return true; t.keys('\x1b\x03'); return false; }, 'terminal closed', 600);
      await bounded(done, 'exit after layout test');
    };
    return { t, last, close };
  };
  let r = open();
  try {
    await until(() => r.last().includes('Persona:'), 'first frame');
    assert.ok(r.last().startsWith('  YASH  '), 'Classic by default');
    r.t.keys('/layout\r');
    await until(() => r.last().includes('Layouts | Enter apply | Esc back'), 'layout picker');
    assert.match(r.last(), /> \* Classic/);
    r.t.keys('\x1b[B');
    await until(() => r.last().startsWith(' ◆ YASH '), 'Refresh preview');
    r.t.keys('\x1b');
    await until(() => r.last().startsWith('  YASH  '), 'Esc restores Classic');
    assert.equal(s.store.layout(), undefined, 'previews never write');
    r.t.keys('/layout\r');
    await until(() => r.last().includes('Layouts |'), 'picker again');
    r.t.keys('\x1b[B');
    await pause();
    r.t.keys('\r');
    await until(() => s.store.layout() === 'Refresh', 'Enter saves Refresh');
  } finally { await r.close(); }

  r = open();
  try {
    await until(() => r.last().startsWith(' ◆ YASH '), 'new TUI starts in Refresh');
    r.t.keys('/layout zen\r');
    await until(() => s.store.layout() === 'Zen', '/layout zen');
    r.t.keys('/layout nope\r');
    await until(() => r.last().includes('Unknown layout. Use one of: Classic, Refresh, Zen, Cockpit.'), 'unknown layout');
    assert.equal(s.store.layout(), 'Zen');
    r.t.keys('/layout classic\r');
    await until(() => s.store.layout() === 'Classic', 'back to Classic');
    r.t.keys('\x14');
    await until(() => s.store.layout() === 'Refresh', 'Ctrl+T once');
    r.t.keys('\x1b[116;5u');
    await until(() => s.store.layout() === 'Zen', 'Ctrl+T twice (enhanced key)');
    r.t.keys('\x02');
    await until(() => r.last().includes('ACTIVITY'), 'Ctrl+B shows the Zen panel');
    r.t.keys('\x02');
    await until(() => !r.last().includes('ACTIVITY'), 'Ctrl+B hides it');
    r.t.keys('go\r');
    await until(() => r.last().includes('(1/2/3)'), 'approval keeps the turn busy');
    r.t.keys('\x14');
    await pause();
    assert.equal(s.store.layout(), 'Zen', 'Ctrl+T ignored while busy');
    r.t.keys('n');
    await until(() => r.last().includes('blocked'), 'turn ended');
  } finally { await r.close(); }

  s.store.setLayout('Cockpit');
  r = open(120);
  try {
    await until(() => r.last().startsWith(' ◆ YASH │') && r.last().includes('Activity'), 'Cockpit frame');
    r.t.keys('/approve allow\r');
    await until(() => r.last().includes('Approval mode: allow'), 'allow');
    r.t.keys('edit it\r');
    await until(() => r.last().includes('Edited.'), 'edit turn');
    assert.match(r.last(), /Ctrl\+T layout/, 'hint mentions the layout key');
    await until(() => /✓ file_system a\.txt \d+(ms|\.\ds)/.test(r.last()), 'activity line');
    r.t.keys('\t');
    await until(() => r.last().includes('+new value'), 'Tab switches to Diff');
    assert.ok(r.last().includes('-old value'));
    r.t.keys('\x1bOR');
    await until(() => !r.last().includes('+new value'), 'F3 selects Plan');
    r.t.keys('\x1b[12~');
    await until(() => r.last().includes('+new value'), 'F2 selects Diff');
    r.t.output.columns = 100;
    r.t.output.emit('resize');
    await until(() => r.last().startsWith(' ◆ YASH  ') && !r.last().includes('+new value'), 'narrow Cockpit renders Refresh');
    assert.equal(s.store.layout(), 'Cockpit', 'resize keeps the saved layout');
  } finally {
    await r.close();
    s.store.close();
    rmSync(s.cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});
