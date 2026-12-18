// Pure layout for full-screen chat. No terminal I/O.
import { visible } from './text.ts';

export type Tone = 'plain' | 'dim' | 'tool' | 'ok' | 'error' | 'ask' | 'accent';
export type Line = { text: string; tone: Tone };
// top: index of first wrapped chat row shown; undefined follows newest output.
export type View = { head: string; side: Line[]; summary: string; chat: Line[]; input: string; inputTone?: Tone; inputCursor?: number; hint: string; status?: string; top?: number };

const SGR: Record<Tone, string> = { plain: '0', dim: '90', tool: '36', ok: '32', error: '31', ask: '33', accent: '1;36' };
export const THEMES = {
  Classic: SGR,
  Ocean: { ...SGR, accent: '1;94', tool: '96', ok: '92' },
  Ember: { ...SGR, accent: '1;33', tool: '93', ask: '95', error: '91' },
  Mono: { plain: '0', dim: '2', tool: '4', ok: '1', error: '1;7', ask: '7', accent: '1;4' },
  Forest: { ...SGR, accent: '1;92', tool: '32', ask: '93', error: '91' },
  Lavender: { ...SGR, accent: '1;95', tool: '35', ok: '92', ask: '93' },
  Sunset: { ...SGR, accent: '1;91', tool: '95', ok: '92', ask: '93' },
  Glacier: { ...SGR, accent: '1;96', tool: '94', ok: '92', error: '91' },
  Amber: { ...SGR, accent: '1;93', tool: '33', ok: '92', ask: '1;97' },
  Slate: { ...SGR, accent: '1;97', tool: '34', ok: '92', error: '91', ask: '93' },
};
export type Theme = keyof typeof THEMES;
export const SIDE_WIDTH = 30;
export const WIDE_COLS = 80; // below this, collapse session panel to one row
export const MIN_COLS = 40;
export const MIN_ROWS = 10;
const GUTTER = '  ';
const inline = (s: string) => visible(s).replace(/[\t\n]/g, ' ');
const ZERO_WIDTH = /[\p{M}\u200b-\u200f\u2066-\u2069]/gu;

// ponytail: one code point = one cell. Wrong for CJK and emoji (two cells). Upgrade: an East Asian Width table.
export const width = (s: string) => [...s.replace(ZERO_WIDTH, '')].length;

/** Pads or cuts to exactly w cells; a cut ends in an ellipsis. */
export function fit(s: string, w: number): string {
  if (w <= 0) return '';
  if (width(s) <= w) return s + ' '.repeat(w - width(s));
  let out = '';
  for (const c of s) {
    if (width(out + c) > w - 1) break;
    out += c;
  }
  return out + '…' + ' '.repeat(w - 1 - width(out));
}

/** Splits on newlines and hard-wraps at w cells. Control characters (ESC included) become visible text, so model output cannot drive the terminal. */
export function wrap(text: string, w: number): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = '';
    let n = 0;
    for (const c of visible(raw.replace(/\t/g, '  '))) {
      const cw = width(c);
      if (n + cw > w) { out.push(line); line = ''; n = 0; }
      line += c;
      n += cw;
    }
    out.push(line);
  }
  return out;
}

const style = (sgr: string, s: string) => `\x1b[${sgr}m${s}\x1b[0m`;
const painter = (theme: Theme) => (tone: Tone, s: string) => style(THEMES[theme][tone], s);

// Overlay rows are painted after the frame. Cursor moves avoid slicing ANSI or wide text underneath.
export const floatingBox = (lines: string[], cols: number, rows: number, theme: Theme = 'Classic') => floatingRows(lines, cols, rows, theme).join('');

/** One absolutely positioned string per overlay row, so callers can rewrite only the rows that changed. */
export function floatingRows(lines: string[], cols: number, rows: number, theme: Theme = 'Classic'): string[] {
  const paint = painter(theme);
  if (cols < MIN_COLS || rows < MIN_ROWS) return [];
  const w = Math.min(cols - 4, 68);
  const x = Math.floor((cols - w) / 2) + 1;
  const box = [paint('dim', `╭${'─'.repeat(w - 2)}╮`), ...lines.map((s, i) => {
    const text = ` ${fit(inline(s), w - 4)} `;
    return paint('dim', '│') + (s.startsWith('> ') ? style('7', text) : paint(i === 0 ? 'accent' : 'plain', text)) + paint('dim', '│');
  }), paint('dim', `╰${'─'.repeat(w - 2)}╯`)];
  const y = Math.max(1, Math.floor((rows - box.length) / 2) + 1);
  return box.map((s, i) => `\x1b[${y + i};${x}H${s}`);
}

const mainWidth = (cols: number) => Math.max(1, cols - (cols >= WIDE_COLS ? SIDE_WIDTH + 1 : 0) - 2 * GUTTER.length);
const rowsOf = (chat: Line[], cols: number) => chat.flatMap((l) => wrap(l.text, mainWidth(cols)).map((text) => ({ text, tone: l.tone })));

/** Chat rows visible at this terminal size. */
export const bodyRows = (cols: number, rows: number) => rows - (cols >= WIDE_COLS ? 2 : 3) - 3;
/** Number of wrapped chat rows, for scrolling. */
export const chatRows = (chat: Line[], cols: number) => rowsOf(chat, cols).length;

export function composer(input: string, cols: number, cursor = input.length) {
  const w = Math.max(1, cols - 2 * GUTTER.length);
  const before = inline(input.slice(0, cursor));
  const parts = [...before];
  let cells = width(before), start = 0;
  const clipped = cells > w;
  if (clipped) {
    start = parts.length;
    cells = 1;
    while (start && cells + width(parts[start - 1]) <= w) cells += width(parts[--start]);
  }
  const left = (clipped ? '…' : '') + parts.slice(start).join('');
  let right = '';
  for (const c of inline(input.slice(cursor))) {
    if (cells + width(right) + width(c) > w) break;
    right += c;
  }
  return { text: GUTTER + left + right, column: GUTTER.length + cells + 1 };
}

/** One string per terminal row, painted from column 1; wide rows also position the sidebar explicitly. */
export function frame(v: View, cols: number, rows: number, theme: Theme = 'Classic'): string[] {
  const paint = painter(theme);
  if (cols < MIN_COLS || rows < MIN_ROWS)
    return Array.from({ length: rows }, (_, i) => fit(i ? '' : `terminal too small (need ${MIN_COLS}x${MIN_ROWS})`, cols));

  const wide = cols >= WIDE_COLS;
  const mainW = mainWidth(cols);
  const brand = '  YASH  ';
  const out = [paint('accent', brand) + fit(inline(v.head), cols - width(brand))];
  if (!wide) out.push(paint('dim', fit(GUTTER + inline(v.summary), cols)));
  out.push(paint('dim', wide ? '─'.repeat(cols - SIDE_WIDTH - 1) + '┬' + '─'.repeat(SIDE_WIDTH) : '─'.repeat(cols)));

  const body = bodyRows(cols, rows);
  const all = rowsOf(v.chat, cols);
  const last = Math.max(0, all.length - body);
  const start = v.top === undefined ? last : Math.min(last, Math.max(0, v.top));
  const chat = all.slice(start, start + body);
  const emptyAt = Math.floor((body - 2) / 3);
  if (!all.length) {
    chat[emptyAt] = { text: 'Start a conversation', tone: 'accent' };
    chat[emptyAt + 1] = { text: 'Type a task or / to browse commands.', tone: 'plain' };
  }
  for (let i = 0; i < body; i++) {
    const line = chat[i];
    const main = GUTTER + (line ? paint(line.tone, fit(line.text, mainW)) : ' '.repeat(mainW));
    if (!wide) { out.push(main + GUTTER); continue; }
    const item = v.side[i];
    const side = GUTTER + (item ? paint(item.tone, fit(inline(item.text), SIDE_WIDTH - GUTTER.length * 2)) : ' '.repeat(SIDE_WIDTH - GUTTER.length * 2)) + GUTTER;
    // Legacy Windows consoles count some combining marks and joiners as cells. Erase stale text and anchor the divider.
    out.push(`\x1b[2K${main}\x1b[${i + 3};${mainW + GUTTER.length + 1}H${GUTTER}` + paint('dim', '│') + side);
  }

  out.push(paint('dim', v.status ? fit(GUTTER + inline(v.status), cols) : '─'.repeat(cols)), paint(v.inputTone ?? 'plain', fit(composer(v.input, cols, v.inputCursor).text, cols)), paint('dim', fit(GUTTER + inline(v.hint), cols)));
  return out;
}
