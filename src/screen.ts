// Pure layout for the full-screen chat (sketch C). No I/O: frame() returns finished rows, so it is tested without a terminal.
import { visible } from './text.ts';

export type Tone = 'plain' | 'dim' | 'tool' | 'ok' | 'error' | 'ask';
export type Line = { text: string; tone: Tone };
export type View = { head: string; side: Line[]; chat: Line[]; input: string; hint: string };

const SGR: Record<Tone, string> = { plain: '0', dim: '90', tool: '36', ok: '32', error: '31', ask: '33' };
export const SIDE_WIDTH = 30;
export const WIDE_COLS = 80; // below this the side panel collapses into one summary row
export const MIN_COLS = 40;
export const MIN_ROWS = 10;
const ZERO_WIDTH = /[\p{M}\u200b-\u200f\u2066-\u2069]/gu;

// ponytail: one code point = one cell. Wrong for CJK and emoji (two cells). Upgrade: an East Asian Width table.
export const width = (s: string) => [...s.replace(ZERO_WIDTH, '')].length;

/** Pads or cuts to exactly w cells; a cut ends in an ellipsis. */
export function fit(s: string, w: number): string {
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

const paint = (tone: Tone, s: string) => `\x1b[${SGR[tone]}m${s}\x1b[0m`;

/** One string per terminal row, each exactly `cols` cells wide once SGR codes are removed. */
export function frame(v: View, cols: number, rows: number): string[] {
  if (cols < MIN_COLS || rows < MIN_ROWS)
    return Array.from({ length: rows }, (_, i) => fit(i ? '' : `terminal too small (need ${MIN_COLS}x${MIN_ROWS})`, cols));

  const wide = cols >= WIDE_COLS;
  const mainW = wide ? cols - SIDE_WIDTH - 1 : cols;
  const out = [`\x1b[7m${fit(visible(v.head), cols)}\x1b[0m`];
  if (!wide) out.push(paint('dim', fit(v.side.map((l) => l.text).filter(Boolean).join(' | '), cols)));

  const body = rows - out.length - 3;
  const chat = v.chat.flatMap((l) => wrap(l.text, mainW).map((text) => ({ text, tone: l.tone }))).slice(-body); // newest at the bottom
  for (let i = 0; i < body; i++) {
    const main = chat[i] ? paint(chat[i].tone, fit(chat[i].text, mainW)) : ' '.repeat(mainW);
    if (!wide) { out.push(main); continue; }
    const side = v.side[i] ? paint(v.side[i].tone, fit(visible(v.side[i].text), SIDE_WIDTH)) : ' '.repeat(SIDE_WIDTH);
    out.push(side + paint('dim', '│') + main);
  }

  const input = width(v.input) < cols ? v.input : '…' + [...v.input].slice(-(cols - 2)).join(''); // keep the end being typed
  out.push(paint('dim', '─'.repeat(cols)), fit(visible(input), cols), paint('dim', fit(v.hint, cols)));
  return out;
}
