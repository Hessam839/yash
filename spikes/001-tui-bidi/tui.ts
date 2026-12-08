// Spike 001: does sketch C (full-screen, two columns, Persian text) survive a real terminal?
// Throwaway. Not product code. Reads its screen content from the sketch so both show the same data.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formTable, reorder, shape, visual } from './bidi.ts';

type Line = [stream: string, text: string, cls: string][];
type Cell = { r: number; c: number; w: number; text: string; sgr: string };
type State = { mode: 1 | 2 | 3 | 4; answer: 'pre' | 'yes' | 'no' };

const html = readFileSync(join(import.meta.dirname, '..', '..', 'sketches', '001-terminal-ui', 'index.html'), 'utf8');
const D = JSON.parse(/<script id="data" type="application\/json">(.*?)<\/script>/s.exec(html)![1]).C;

const SGR: Record<string, string> = { dim: '90', body: '90', call: '36', ok: '32', err: '31', ask: '33' };
const MODES = { 1: 'columns, text as is', 2: 'columns, each pane wrapped in bidi isolates', 3: 'stacked, no side column', 4: 'columns, app reorders and shapes' };
// Persian keyboard layout sends these for the same physical keys.
const KEYS: Record<string, string> = { 'غ': 'y', 'د': 'n', 'ض': 'q', 'ق': 'r', '۱': '1', '۲': '2', '۳': '3', '۴': '4' };
const ZERO_WIDTH = /[\p{M}\u200b-\u200f\u202a-\u202e\u2066-\u2069]/gu;
const RTL_FIRST = /^[^\p{L}]*[\u0590-\u08ff]/u;

// ponytail: every visible code point counts as one cell. Wrong for CJK and emoji; use a width table if those appear.
const width = (s: string) => [...s.replace(ZERO_WIDTH, '')].length;
const text = (l: Line) => l.map((x) => x[1]).join('').trimEnd();
const sgr = (l: Line) => SGR[l.find((x) => x[2])?.[2] ?? ''] ?? '0';

function wrap(s: string, w: number): string[] {
  const out: string[] = [];
  let cur = '';
  for (const word of s.split(' ')) {
    if (cur && width(cur) + 1 + width(word) > w) { out.push(cur); cur = word; } else cur = cur ? cur + ' ' + word : word;
    while (width(cur) > w) { const head = [...cur].slice(0, w).join(''); out.push(head); cur = cur.slice(head.length); }
  }
  return [...out, cur];
}

function cell(r: number, c: number, w: number, s: string, color: string, mode: number, rtl = RTL_FIRST.test(s)): Cell {
  let t = width(s) > w ? [...s].slice(0, w - 1).join('') + '…' : s;
  if (mode === 4) t = visual(t, rtl);
  const pad = ' '.repeat(w - width(t));
  if (mode === 2 && t) t = (rtl ? '\u2067' : '\u2066') + t + '\u2069';
  return { r, c, w, text: rtl ? pad + t : t + pad, sgr: color };
}

function frame(s: State, cols: number, rows: number): Cell[] {
  const stacked = s.mode === 3 || cols < 70;
  const sideW = stacked ? 0 : 30;
  const mainC = stacked ? 1 : sideW + 2;
  const mainW = cols - mainC + 1;
  const top = stacked ? 3 : 2;
  const height = rows - 4 - top + 1;
  const side: Line[] = D.side[s.answer];
  const pre: Line[] = D.chat.pre;
  const answer: Line = [['i', s.answer === 'pre' ? '' : s.answer === 'yes' ? 'y' : 'n', '']];
  const chat: Line[] = [...pre.slice(0, -1), [...pre.at(-1)!, ...answer], ...(s.answer === 'pre' ? [] : D.chat[s.answer])];
  const shown = chat.flatMap((l) => wrap(text(l), mainW).map((t) => ({ t, color: sgr(l), rtl: RTL_FIRST.test(text(l)) }))).slice(-height);

  const out = [cell(1, 1, cols, text(D.head), '7', s.mode)];
  if (stacked) out.push(cell(2, 1, cols, side.map(text).filter((t) => /: [۰-۹]/.test(t)).join(' | '), '90', s.mode));
  for (let i = 0; i < height; i++) {
    const line = shown[i];
    out.push(cell(top + i, mainC, mainW, line?.t ?? '', line?.color ?? '0', s.mode, line?.rtl));
    if (stacked) continue;
    out.push(cell(top + i, 1, sideW, side[i] ? text(side[i]) : '', side[i] ? sgr(side[i]) : '0', s.mode));
    out.push({ r: top + i, c: sideW + 1, w: 1, text: '│', sgr: '90' });
  }
  out.push({ r: rows - 3, c: 1, w: cols, text: '─'.repeat(cols), sgr: '90' });
  out.push(cell(rows - 2, 1, cols, text(D.input), '0', s.mode));
  out.push(cell(rows - 1, 1, cols, text(D.hint), '90', s.mode));
  out.push(cell(rows, 1, cols, `[spike] mode ${s.mode}: ${MODES[s.mode]} | 1 2 3 mode | y n answer | r reset | q quit`, '90', 1));
  return out;
}

const allLines = (): string[] =>
  [...new Set([D.head, D.input, D.hint, ...Object.values<Line[]>(D.chat).flat(), ...Object.values<Line[]>(D.side).flat()].map(text).filter(Boolean))];

function check() {
  assert.equal(reorder('abc 12', false), 'abc 12');
  assert.equal(reorder('شما', true), 'امش');
  assert.equal(reorder('۱۶ نویسه', true), 'هسیون ۱۶');
  assert.equal(reorder('شناسه: s-306fb5f7', true), 's-306fb5f7 :هسانش');
  assert.equal(shape('سلام'), '\ufeb3\ufefc\ufee1');
  for (const s of allLines()) assert.equal(width(visual(s)), width(shape(s)), `reordering changed the width of "${s}"`);
  let frames = 0;
  for (const [cols, rows] of [[120, 30], [80, 24], [60, 20], [40, 12]])
    for (const mode of [1, 2, 3, 4] as const)
      for (const answer of ['pre', 'yes', 'no'] as const) {
        const used = new Set<string>();
        const cells = frame({ mode, answer }, cols, rows);
        for (const x of cells) {
          assert.equal(width(x.text), x.w, `width of "${x.text}"`);
          assert.ok(x.r >= 1 && x.r <= rows && x.c >= 1 && x.c + x.w - 1 <= cols, `out of bounds at ${x.r},${x.c}`);
          for (let i = 0; i < x.w; i++) { const k = `${x.r},${x.c + i}`; assert.ok(!used.has(k), `overlap at ${k}`); used.add(k); }
        }
        assert.equal(used.size, cols * rows, `unpainted cells at ${cols}x${rows} mode ${mode}`);
        if (answer === 'no') assert.ok(cells.some((x) => x.text.includes('approval rejected')), 'rejection line missing');
        frames++;
      }
  console.log(`check ok: ${frames} frames`);
}

function run() {
  // Optional start state, so a screenshot can be taken without key input: tui.ts [1|2|3] [pre|yes|no]
  const [mode, answer] = process.argv.slice(2);
  const s: State = { mode: mode === '2' ? 2 : mode === '3' ? 3 : mode === '4' ? 4 : 1, answer: answer === 'yes' || answer === 'no' ? answer : 'pre' };
  const out = process.stdout;
  const draw = () => {
    out.write('\x1b[2J');
    if (out.columns < 40 || out.rows < 12) out.write('\x1b[1;1Hterminal too small (need 40x12)');
    else out.write(frame(s, out.columns, out.rows).map((x) => `\x1b[${x.r};${x.c}H\x1b[${x.sgr}m${x.text}\x1b[0m`).join(''));
  };
  out.write('\x1b[?1049h\x1b[?25l');
  process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  out.on('resize', draw);
  process.stdin.on('data', (raw: string) => {
    const k = KEYS[raw] ?? raw.toLowerCase();
    if (k === 'q' || k === '\x03' || k === '\x04') {
      // Restore the terminal, then let the process end on its own so the write is flushed.
      out.off('resize', draw);
      out.write('\x1b[?25h\x1b[?1049l');
      process.stdin.setRawMode(false);
      process.stdin.pause();
      return;
    }
    if (k === '1' || k === '2' || k === '3' || k === '4') s.mode = Number(k) as State['mode'];
    else if ((k === 'y' || k === 'n') && s.answer === 'pre') s.answer = k === 'y' ? 'yes' : 'no';
    else if (k === 'r') s.answer = 'pre';
    draw();
  });
  draw();
}

// Measurement screen: every row is [red block][label][test string][red block]. A screenshot then shows, by pixel,
// how many cells each string really took and where its ink sits. No colour change inside a test string.
const PROBES: [name: string, s: string, cells: number][] = [
  ['ascii', 'abcdefghij', 10],
  ['order', 'ا'.repeat(5) + 'ش'.repeat(5), 10],   // thin letters first, wide letters last, in logical order
  ['joined', 'ش'.repeat(10), 10],
  ['zwnj', Array(10).fill('ش').join('\u200c'), 10],
  ['isolates', '\u2067abcdefgh\u2069', 8],
  ['digits', '۰۱۲۳۴۵۶۷۸۹', 10],
  ['hamza', 'هٔ'.repeat(5), 5],
  ['symbols', '…│▏٫«»─', 7],
  // What the app would send if it did the reordering itself: explicit forms, already in screen order.
  ['app-order', visual('ا'.repeat(5) + 'ش'.repeat(5), true), 10],
  ['app-joined', visual('ش'.repeat(10), true), 10],
  ['app-lamalef', visual('لا'.repeat(5), true), 5],
  ['app-words', visual('سلام دنیا', true), 8],
];
const RED = '\x1b[38;2;255;0;0m█\x1b[0m';

function probe() {
  const rows = [`\x1b[1;1H${RED}${'ref'.padEnd(19)}${RED.replace('█', '█'.repeat(10))}`];
  PROBES.forEach(([name, s], i) => rows.push(`\x1b[${2 * i + 3};1H${RED}${name.padEnd(19)}${s}${RED}`));
  process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[2J' + rows.join('') + `\x1b[${2 * PROBES.length + 3};1Hq quit`);
  process.stdin.setRawMode(true);
  process.stdin.once('data', () => { process.stdout.write('\x1b[?25h\x1b[?1049l'); process.stdin.setRawMode(false); process.stdin.pause(); });
}

if (process.argv.includes('--check')) check();
else if (process.argv[2] === 'probe' && process.stdout.isTTY && process.stdin.isTTY) probe();
else if (process.argv[2] === 'dump')   // input for an outside check of the reordering against a full bidi implementation
  console.log(JSON.stringify({ forms: formTable(), probes: PROBES.map(([name, s, cells]) => ({ name, cells, width: width(s) })),
    lines: allLines().map((s) => ({ s, rtl: RTL_FIRST.test(s), reordered: reorder(s, RTL_FIRST.test(s)), shaped: shape(s) })) }));
else if (!process.stdin.isTTY || !process.stdout.isTTY) { console.error('needs a real terminal: stdin and stdout must both be a TTY'); process.exitCode = 1; }
else run();
