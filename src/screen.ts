// Pure layout for full-screen chat. No terminal I/O.
import { cellWidth, visible } from './text.ts';

export type Tone = 'plain' | 'dim' | 'tool' | 'ok' | 'error' | 'ask' | 'accent';
// role: who wrote the line; layouts that mark speakers use it, Classic ignores it.
export type Line = { text: string; tone: Tone; role?: 'you' | 'yash' };
// top: index of first wrapped chat row shown; undefined follows newest output. ctx: context use in percent (0-100), for layouts with a gauge.
// panel: Zen only, show the sidebar lines as a floating box over the frame.
// cockpit: Cockpit only, the right pane's active tab and its data; plan is the PLAN block (header, then tasks).
export const COCKPIT_TABS = ['Activity', 'Diff', 'Plan', 'Session'] as const;
export type CockpitTab = (typeof COCKPIT_TABS)[number];
export type View = { head: string; side: Line[]; summary: string; chat: Line[]; input: string; inputTone?: Tone; inputCursor?: number; hint: string; status?: string; top?: number; ctx?: number; panel?: boolean;
  cockpit?: { tab: CockpitTab; activity: Line[]; diff: Line[]; plan?: Line[] } };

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
export const LAYOUTS = ['Classic', 'Refresh', 'Zen', 'Cockpit'] as const;
export type Layout = (typeof LAYOUTS)[number];
export const COCKPIT_COLS = 110;
/** The layout actually drawn: Cockpit needs COCKPIT_COLS and falls back to Refresh; the saved choice is unchanged. */
export const effectiveLayout = (layout: Layout, cols: number): Layout => layout === 'Cockpit' && cols < COCKPIT_COLS ? 'Refresh' : layout;
export const SIDE_WIDTH = 30;
export const WIDE_COLS = 80; // below this, collapse session panel to one row
export const MIN_COLS = 40;
export const MIN_ROWS = 10;
const GUTTER = '  ';
const inline = (s: string) => visible(s).replace(/[\t\n]/g, ' ');
export const width = cellWidth;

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
      if (n && n + cw > w) { out.push(line); line = ''; n = 0; } // a wide character never splits; fit() pads the gap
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

const ZEN_COLS = 88;
const zen = (layout: Layout, cols: number) => effectiveLayout(layout, cols) === 'Zen';
/** Chat column width in cells at this terminal width. */
export const mainWidth = (cols: number, layout: Layout = 'Classic') => zen(layout, cols) ? Math.max(1, Math.min(ZEN_COLS, cols - 4))
  : effectiveLayout(layout, cols) === 'Cockpit' ? cockpitLeft(cols) - GUTTER.length
  : Math.max(1, cols - (cols >= WIDE_COLS ? SIDE_WIDTH + 1 : 0) - 2 * GUTTER.length);
// Cockpit: left area (gutter plus chat) of cols - floor(cols * 0.45) - 1 cells, a divider, then the right pane.
const cockpitPane = (cols: number) => Math.floor(cols * 0.45);
const cockpitLeft = (cols: number) => cols - cockpitPane(cols) - 1;
// Only the first wrapped row of a line keeps its role, so a speaker marker shows once. Zen puts the role on its own dim row instead.
const rowsOf = (chat: Line[], cols: number, layout: Layout = 'Classic'): Line[] => chat.flatMap((l) => [
  ...(zen(layout, cols) && l.role ? [{ text: l.role, tone: 'dim' as Tone }] : []),
  ...wrap(l.text, mainWidth(cols, layout)).map((text, i) => ({ text, tone: l.tone, ...(i === 0 && l.role && !zen(layout, cols) ? { role: l.role } : {}) }))]);

/** Chat rows visible at this terminal size. Refresh spends one more row on its input box; Zen has header, gap, box, and hint. */
export const bodyRows = (cols: number, rows: number, layout: Layout = 'Classic') => zen(layout, cols) ? rows - 6
  : effectiveLayout(layout, cols) === 'Cockpit' ? rows - 5
  : rows - (cols >= WIDE_COLS ? 2 : 3) - 3 - (effectiveLayout(layout, cols) === 'Refresh' ? 1 : 0);
/** Number of wrapped chat rows, for scrolling. */
export const chatRows = (chat: Line[], cols: number, layout: Layout = 'Classic') => rowsOf(chat, cols, layout).length;

export function composer(input: string, cols: number, cursor = input.length) {
  const { text, cells } = fitInput(input, Math.max(1, cols - 2 * GUTTER.length), cursor);
  return { text: GUTTER + text, column: GUTTER.length + cells + 1 };
}

// Refresh input box: '│ ❯ ' + text + ' │'.
const BOX_LEFT = '│ ❯ ';
const boxTextWidth = (cols: number) => Math.max(1, cols - width(BOX_LEFT) - 2);
/** Terminal row and column (1-based) of the composer cursor in this layout. */
export function composerCursor(layout: Layout, input: string, cols: number, rows: number, cursor = input.length) {
  if (effectiveLayout(layout, cols) === 'Refresh') return { row: rows - 2, column: width(BOX_LEFT) + fitInput(input, boxTextWidth(cols), cursor).cells + 1 };
  if (zen(layout, cols)) {
    const { x, inner } = zenBox(cols);
    return { row: rows - 2, column: x + width(BOX_LEFT) + fitInput(input, inner, cursor).cells + 1 };
  }
  return { row: rows - 1, column: composer(input, cols, cursor).column };
}

/** The part of the input that fits w cells around the cursor; cells is the cursor offset within it. */
function fitInput(input: string, w: number, cursor: number) {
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
  return { text: left + right, cells };
}

/** One string per terminal row, painted from column 1; wide rows also position the sidebar explicitly. */
/**
 * Sidebar rows for one body: the existing sections on top, the PLAN block on the last rows.
 * When space runs short the PLAN block keeps its header and one task and replaces the lowest
 * existing rows; long task lists show a window holding the active task.
 */
export function planSidebar(side: Line[], plan: Line[], rows: number): Line[] {
  if (rows <= 0) return [];
  const blank: Line = { text: '', tone: 'plain' };
  if (!plan.length) return [...side, ...Array<Line>(rows).fill(blank)].slice(0, rows);
  const [header, ...tasks] = plan;
  const planRows = Math.min(rows, plan.length, Math.max(Math.min(2, plan.length), rows - side.length - 1));
  const shown = planRows - 1;
  let anchor = tasks.findIndex((t) => /^\[[>!]\]/.test(t.text)); // started, not done
  if (anchor < 0) anchor = tasks.findIndex((t) => t.text.startsWith('[ ]'));
  if (anchor < 0) anchor = tasks.length - 1;
  const start = Math.max(0, Math.min(anchor, tasks.length - shown));
  const block = [header, ...tasks.slice(start, start + shown)];
  const kept = side.slice(0, Math.max(0, rows - planRows - 1));
  return [...kept, ...Array<Line>(rows - kept.length - block.length).fill(blank), ...block];
}

export function frame(v: View, cols: number, rows: number, theme: Theme = 'Classic', layout: Layout = 'Classic'): string[] {
  if (cols < MIN_COLS || rows < MIN_ROWS)
    return Array.from({ length: rows }, (_, i) => fit(i ? '' : `terminal too small (need ${MIN_COLS}x${MIN_ROWS})`, cols));
  switch (effectiveLayout(layout, cols)) {
    case 'Refresh': return refreshFrame(v, cols, rows, theme);
    case 'Zen': return zenFrame(v, cols, rows, theme);
    case 'Cockpit': return cockpitFrame(v, cols, rows, theme);
    default: return classicFrame(v, cols, rows, theme);
  }
}

type Paint = ReturnType<typeof painter>;
// Header rows shared by Classic and Refresh: brand line, the one-row summary on narrow terminals, the divider.
function topRows(brandText: string, right: string, v: View, cols: number, paint: Paint): string[] {
  const wide = cols >= WIDE_COLS;
  const out = [paint('accent', brandText) + fit(inline(v.head), cols - width(brandText) - width(right)) + right];
  if (!wide) out.push(paint('dim', fit(GUTTER + inline(v.summary), cols)));
  out.push(paint('dim', wide ? '─'.repeat(cols - SIDE_WIDTH - 1) + '┬' + '─'.repeat(SIDE_WIDTH) : '─'.repeat(cols)));
  return out;
}

function classicFrame(v: View, cols: number, rows: number, theme: Theme): string[] {
  const paint = painter(theme);
  const out = topRows('  YASH  ', '', v, cols, paint);
  out.push(...chatBody(v, cols, bodyRows(cols, rows), paint, () => GUTTER));
  out.push(paint('dim', v.status ? fit(GUTTER + inline(v.status), cols) : '─'.repeat(cols)), paint(v.inputTone ?? 'plain', fit(composer(v.input, cols, v.inputCursor).text, cols)), paint('dim', fit(GUTTER + inline(v.hint), cols)));
  return out;
}

const TOOL_TONES = new Set<Tone>(['tool', 'ok', 'error']);
/** Five-cell context gauge, for example '▰▰▰▱▱ 58%'. */
export const gauge = (ctx: number) => {
  const p = Math.round(Math.min(100, Math.max(0, ctx)));
  const filled = Math.round(p / 20);
  return '▰'.repeat(filled) + '▱'.repeat(5 - filled) + ` ${p}%`;
};

function refreshFrame(v: View, cols: number, rows: number, theme: Theme): string[] {
  const paint = painter(theme);
  const right = v.ctx === undefined || !Number.isFinite(v.ctx) ? ' ' : `  ctx ${gauge(v.ctx)} `;
  const out = topRows(' ◆ YASH  ', cols >= MIN_COLS + width(right) ? right : '', v, cols, paint);
  // Speaker marker and tool rail take the gutter, so wrapping matches Classic.
  out.push(...chatBody(v, cols, bodyRows(cols, rows, 'Refresh'), paint, (l) =>
    l?.role ? paint('accent', '▍') + ' ' : l && TOOL_TONES.has(l.tone) ? paint('dim', '┃') + ' ' : GUTTER));
  const w = boxTextWidth(cols);
  const input = fitInput(v.input, w, v.inputCursor ?? v.input.length).text;
  out.push(paint('dim', `╭${'─'.repeat(cols - 2)}╮`),
    paint('dim', '│') + paint('accent', ' ❯ ') + paint(v.inputTone ?? 'plain', fit(input, w)) + paint('dim', ' │'),
    paint('dim', `╰${'─'.repeat(cols - 2)}╯`));
  const status = v.status ? fit(inline(v.status), Math.min(width(inline(v.status)), Math.floor(cols / 2))) + GUTTER : '';
  out.push(paint('dim', fit(GUTTER + inline(v.hint), cols - width(status))) + paint('accent', status));
  return out;
}

// Zen input box: at most 60 cells, centred; x is the 0-based left column, inner the text width.
const zenBox = (cols: number) => {
  const w = Math.max(8, Math.min(60, cols - 4));
  return { w, x: Math.floor((cols - w) / 2), inner: w - width(BOX_LEFT) - 2 };
};
/** s cut to fit cols and centred; returns the left pad and the text, so callers can paint the text alone. */
const centred = (s: string, cols: number) => {
  const text = width(s) > cols ? fit(s, cols) : s;
  return { pad: ' '.repeat(Math.floor((cols - width(text)) / 2)), text, rest: (n: number) => ' '.repeat(Math.max(0, cols - n)) };
};

function zenFrame(v: View, cols: number, rows: number, theme: Theme): string[] {
  const paint = painter(theme);
  const brand = '◆ YASH  ';
  const head = fit(inline(v.head), Math.min(width(inline(v.head)), cols - width(brand)));
  const left = ' '.repeat(Math.floor((cols - width(brand) - width(head)) / 2));
  const out = [left + paint('accent', brand) + paint('dim', head) + ' '.repeat(cols - width(left) - width(brand) - width(head)), ' '.repeat(cols)];

  const zw = mainWidth(cols, 'Zen');
  const x = ' '.repeat(Math.floor((cols - zw) / 2));
  const after = ' '.repeat(cols - width(x) - zw);
  const body = bodyRows(cols, rows, 'Zen');
  const all = rowsOf(v.chat, cols, 'Zen');
  const last = Math.max(0, all.length - body);
  const start = v.top === undefined ? last : Math.min(last, Math.max(0, v.top));
  const chat = all.slice(start, start + body);
  if (!all.length) {
    const at = Math.floor((body - 2) / 3);
    chat[at] = { text: 'Start a conversation', tone: 'accent' };
    chat[at + 1] = { text: 'Type a task or / to browse commands.', tone: 'plain' };
  }
  for (let i = 0; i < body; i++) {
    const line = chat[i];
    out.push('\x1b[2K' + x + (line ? paint(line.tone, fit(line.text, zw)) : ' '.repeat(zw)) + after);
  }

  const box = zenBox(cols);
  const bx = ' '.repeat(box.x), bafter = ' '.repeat(cols - box.x - box.w);
  const input = fitInput(v.input, box.inner, v.inputCursor ?? v.input.length).text;
  out.push(bx + paint('dim', `╭${'─'.repeat(box.w - 2)}╮`) + bafter,
    bx + paint('dim', '│') + paint('accent', ' ❯ ') + paint(v.inputTone ?? 'plain', fit(input, box.inner)) + paint('dim', ' │') + bafter,
    bx + paint('dim', `╰${'─'.repeat(box.w - 2)}╯`) + bafter);
  const hint = centred(inline(v.status ? `${v.status}  ·  ${v.hint}` : v.hint), cols);
  out.push(hint.pad + paint('dim', hint.text) + hint.rest(width(hint.pad) + width(hint.text)));
  // ponytail: the panel is appended to the last row as positioned overlay text; it covers the chat until Ctrl+B hides it.
  if (v.panel && v.side.length) out[out.length - 1] += floatingRows(v.side.slice(0, Math.max(1, rows - 4)).map((l) => l.text), cols, rows, theme).join('');
  return out;
}

/** Right-pane lines for the active Cockpit tab, exactly n rows. */
function cockpitPaneLines(v: View, n: number): Line[] {
  const c = v.cockpit ?? { tab: 'Session' as CockpitTab, activity: [], diff: [] };
  const empty = (text: string): Line[] => [{ text, tone: 'dim' }];
  const lines = c.tab === 'Activity' ? (c.activity.length ? c.activity.slice(-n) : empty('No tool activity yet.'))
    : c.tab === 'Diff' ? (c.diff.length ? c.diff.map((l): Line => ({ text: l.text, tone: l.text.startsWith('+') ? 'ok' : l.text.startsWith('-') ? 'error' : l.tone })) : empty('No edits yet.'))
    : c.tab === 'Plan' ? (c.plan?.length ? planSidebar([], c.plan, n) : empty('No PLAN.json.'))
    : v.side;
  return [...lines, ...Array<Line>(n).fill({ text: '', tone: 'plain' })].slice(0, n);
}

function cockpitFrame(v: View, cols: number, rows: number, theme: Theme): string[] {
  const paint = painter(theme);
  const left = cockpitLeft(cols), pane = cockpitPane(cols), mainW = mainWidth(cols, 'Cockpit');
  const brand = ' ◆ YASH │ ';
  const summary = fit(inline(v.summary), Math.min(width(inline(v.summary)), Math.floor(cols / 3)));
  const right = summary ? summary + ' ' : '';
  const out = [paint('accent', brand) + fit(inline(v.head), cols - width(brand) - width(right) - 1) + ' ' + paint('dim', right)];
  // Tab row: rule over the chat, then the tab names above the pane; the active tab is accent.
  const tab = v.cockpit?.tab ?? 'Session';
  const names = COCKPIT_TABS.map((t) => ` ${t} `);
  const used = names.reduce((n, s) => n + width(s), 0);
  out.push(paint('dim', '─'.repeat(left) + '┬') + (used <= pane
    ? COCKPIT_TABS.map((t, i) => paint(t === tab ? 'accent' : 'dim', names[i])).join('') + paint('dim', '─'.repeat(pane - used))
    : paint('accent', fit(` ${tab} `, pane))));

  const body = bodyRows(cols, rows, 'Cockpit');
  const all = rowsOf(v.chat, cols, 'Cockpit');
  const last = Math.max(0, all.length - body);
  const start = v.top === undefined ? last : Math.min(last, Math.max(0, v.top));
  const chat = all.slice(start, start + body);
  if (!all.length) {
    const at = Math.floor((body - 2) / 3);
    chat[at] = { text: 'Start a conversation', tone: 'accent' };
    chat[at + 1] = { text: 'Type a task or / to browse commands.', tone: 'plain' };
  }
  const side = cockpitPaneLines(v, body);
  for (let i = 0; i < body; i++) {
    const line = chat[i], item = side[i];
    const main = GUTTER + (line ? paint(line.tone, fit(line.text, mainW)) : ' '.repeat(mainW));
    // Anchor the divider and pane like the Classic sidebar, for legacy consoles.
    out.push(`\x1b[2K${main}\x1b[${i + 3};${left + 1}H` + paint('dim', '│') + ' ' + paint(item.tone, fit(inline(item.text), pane - 2)) + ' ');
  }
  out.push(paint('dim', '─'.repeat(left) + '┴' + '─'.repeat(pane)), paint(v.inputTone ?? 'plain', fit(composer(v.input, cols, v.inputCursor).text, cols)));
  const status = v.status ? fit(inline(v.status), Math.min(width(inline(v.status)), Math.floor(cols / 2))) + GUTTER : '';
  out.push(paint('dim', fit(GUTTER + inline(v.hint), cols - width(status))) + paint('accent', status));
  return out;
}

/** Chat body rows (and the sidebar on wide terminals); gutter draws the two cells before each chat row. */
function chatBody(v: View, cols: number, body: number, paint: Paint, gutter: (line: Line | undefined) => string): string[] {
  const out: string[] = [];
  const wide = cols >= WIDE_COLS;
  const mainW = mainWidth(cols);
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
    const main = gutter(line) + (line ? paint(line.tone, fit(line.text, mainW)) : ' '.repeat(mainW));
    if (!wide) { out.push(main + GUTTER); continue; }
    const item = v.side[i];
    const side = GUTTER + (item ? paint(item.tone, fit(inline(item.text), SIDE_WIDTH - GUTTER.length * 2)) : ' '.repeat(SIDE_WIDTH - GUTTER.length * 2)) + GUTTER;
    // Legacy Windows consoles count some combining marks and joiners as cells. Erase stale text and anchor the divider.
    out.push(`\x1b[2K${main}\x1b[${i + 3};${mainW + GUTTER.length + 1}H${GUTTER}` + paint('dim', '│') + side);
  }
  return out;
}
