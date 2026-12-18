// Pure text renderers for tables, bar charts and line charts. No I/O; every function returns lines no wider than opts.width.
// Only single-cell box-drawing and block characters (U+2500-U+259F) are used, which legacy conhost draws at one column.
import { cellWidth, charCells, visible } from './text.ts';

// Table only: align per column (numeric columns default right); style of the frame (default rounded);
// wrap long body cells onto extra lines (default true; false cuts them with '…').
export type ChartOpts = { width?: number; height?: number; title?: string; align?: ('left' | 'right')[]; style?: 'rounded' | 'grid' | 'minimal'; wrap?: boolean };
export type Series = { name: string; values: number[] };

const PARTIAL = ['▏', '▎', '▍', '▌', '▋', '▊', '▉']; // 1/8 .. 7/8 of a cell, left-anchored
const MARKERS = ['●', '○', '◆', '◇', '▲'];
const NUMERIC = /^[-+]?(?:\d[\d,]*(?:\.\d*)?|\.\d+)%?$/;

const len = cellWidth;
// Cuts to at most w cells ending in '…'; a wide character that would cross the limit is dropped, and padding fills the cell.
const cut = (s: string, w: number) => {
  if (len(s) <= w) return s;
  if (w <= 0) return '';
  let out = '', n = 0;
  for (const c of s) { if (n + charCells(c) > w - 1) break; out += c; n += charCells(c); }
  return out + '…';
};
const padEnd = (s: string, w: number) => s + ' '.repeat(Math.max(0, w - len(s)));
const padStart = (s: string, w: number) => ' '.repeat(Math.max(0, w - len(s))) + s;
const clean = (v: unknown) => visible(v === null || v === undefined ? '' : String(v).replace(/\r\n|[\r\n\t]/g, ' '));
const clamp = (v: number | undefined, lo: number, hi: number, fallback: number) =>
  Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.floor(v!))) : fallback;
// At most 16 characters: exact integers below 1e15, 4 significant digits otherwise, exponent form for huge or tiny values.
function fmt(n: number): string {
  const a = Math.abs(n);
  if (a !== 0 && (a >= 1e15 || a < 1e-4)) return n.toExponential(3).replace(/\.?0+e/, 'e');
  return Number.isInteger(n) ? String(n) : String(Number(n.toPrecision(4)));
}
function finite(n: unknown, field: string): number {
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error(`${field} must be a finite number`);
  return n;
}
// A centered title over the chart body.
function titled(lines: string[], title: string | undefined, width: number): string[] {
  if (!title) return lines;
  const t = cut(clean(title), width);
  const w = Math.max(0, ...lines.map(len));
  return [' '.repeat(Math.max(0, Math.floor((w - len(t)) / 2))) + t, ...lines];
}

// Lines of at most w cells, broken at spaces; a word longer than w is broken hard.
function wrapCell(s: string, w: number): string[] {
  const out: string[] = [];
  let line = '';
  for (let word of s.split(' ')) {
    if (!word) continue;
    while (len(word) > w) {
      if (line) { out.push(line); line = ''; }
      let chunk = '', n = 0;
      for (const c of word) { if (n + charCells(c) > w) break; chunk += c; n += charCells(c); }
      // A wide character in a one-cell column cannot fit: show '…' for it.
      if (!chunk) { out.push('…'); word = word.slice(String.fromCodePoint(word.codePointAt(0)!).length); continue; }
      out.push(chunk);
      word = word.slice(chunk.length);
    }
    if (!word) continue;
    if (!line) line = word;
    else if (len(line) + 1 + len(word) <= w) line += ' ' + word;
    else { out.push(line); line = word; }
  }
  if (line || !out.length) out.push(line);
  return out;
}

const FRAMES = {
  grid: { top: ['┌', '┬', '┐'], bottom: ['└', '┴', '┘'] },
  rounded: { top: ['╭', '┬', '╮'], bottom: ['╰', '┴', '╯'] },
};

/** Table with a header row. Numeric columns are right-aligned; too-wide tables shrink their widest columns and wrap (or cut) body cells. */
export const table = (columns: string[], rows: unknown[][], opts: ChartOpts = {}): string[] => tableRows(columns, rows, opts).map((r) => r.text);

// Row kinds let a display colour the header, frame rules, and notes; a title counts as 'head'.
export type RowKind = 'rule' | 'head' | 'body' | 'note';
export type TableRow = { text: string; kind: RowKind };
export function tableRows(columns: string[], rows: unknown[][], opts: ChartOpts = {}): TableRow[] {
  const width = clamp(opts.width, 20, 200, 72);
  const style = opts.style ?? 'rounded';
  const minimal = style === 'minimal';
  if (!Array.isArray(columns) || !columns.length) throw new Error('columns must be a non-empty list');
  if (!Array.isArray(rows)) throw new Error('rows must be a list');
  // A row is padded or cut to the column count. Numbers must be finite.
  const cells = rows.map((row, i) => columns.map((_, j) => {
    const v = Array.isArray(row) ? row[j] : undefined;
    if (typeof v === 'number') finite(v, `rows[${i}][${j}]`);
    return clean(v);
  }));
  // Each column needs at least 1 cell of text plus its framing (3 boxed, 2 minimal); columns that cannot fit are dropped with a note.
  const shown = Math.min(columns.length, minimal ? Math.floor((width + 2) / 3) : Math.floor((width - 1) / 4));
  const head = columns.slice(0, shown).map(clean);
  const body = cells.map((r) => r.slice(0, shown));
  const numeric = head.map((_, j) => opts.align?.[j] ? opts.align[j] === 'right'
    : body.some((r) => r[j] !== '') && body.every((r) => r[j] === '' || NUMERIC.test(r[j].trim())));
  const budget = minimal ? width - 2 * (shown - 1) : width - 3 * shown - 1;
  const widths = head.map((h, j) => Math.min(budget, Math.max(1, len(h), ...body.map((r) => len(r[j])))));
  for (let total = widths.reduce((a, b) => a + b, 0); total > budget; total--) widths[widths.indexOf(Math.max(...widths))]--;
  const line = (cells: string[]) => {
    const padded = cells.map((c, j) => (numeric[j] ? padStart : padEnd)(c, widths[j]));
    return minimal ? padded.join('  ').trimEnd() : '│ ' + padded.join(' │ ') + ' │';
  };
  // The header is always cut; body rows wrap to their tallest cell unless wrap is false.
  const row = (r: string[]) => {
    if (opts.wrap === false) return [line(r.map((c, j) => cut(c, widths[j])))];
    const parts = r.map((c, j) => wrapCell(c, widths[j]));
    return Array.from({ length: Math.max(...parts.map((p) => p.length)) }, (_, k) => line(parts.map((p) => p[k] ?? '')));
  };
  const headLine = line(head.map((c, j) => cut(c, widths[j])));
  const rule = (l: string, m: string, r: string) => l + widths.map((w) => '─'.repeat(w + 2)).join(m) + r;
  const k = (kind: RowKind) => (text: string): TableRow => ({ text, kind });
  const bodyRows = body.flatMap(row).map(k('body'));
  const lines = minimal
    ? [k('head')(headLine), k('rule')('─'.repeat(widths.reduce((a, b) => a + b, 0) + 2 * (shown - 1))), ...bodyRows]
    : [k('rule')(rule(...FRAMES[style].top as [string, string, string])), k('head')(headLine), k('rule')(rule('├', '┼', '┤')), ...bodyRows,
      k('rule')(rule(...FRAMES[style].bottom as [string, string, string]))];
  if (shown < columns.length) lines.push(k('note')(cut(`(${columns.length - shown} more columns not shown)`, width)));
  const texts = titled(lines.map((l) => l.text), opts.title, width);
  return texts.length > lines.length ? [k('head')(texts[0]), ...lines] : lines;
}

/** One horizontal bar per label, scaled to the largest absolute value. Negative values grow left of a zero axis. */
export function bar(labels: string[], values: number[], opts: ChartOpts = {}): string[] {
  const width = clamp(opts.width, 20, 200, 72);
  if (!Array.isArray(labels) || !Array.isArray(values) || labels.length !== values.length) throw new Error('labels and values must be lists of the same length');
  values.forEach((v, i) => finite(v, `values[${i}]`));
  if (!values.length) return titled(['(no data)'], opts.title, width);
  const names = labels.map(clean);
  const shown = values.map(fmt);
  const valW = Math.max(...shown.map(len));
  let labelW = Math.max(1, Math.min(Math.max(...names.map(len)), Math.floor(width * 0.3)));
  let barW = width - labelW - valW - 2;
  if (barW < 5) { labelW = Math.max(1, labelW - (5 - barW)); barW = width - labelW - valW - 2; }
  const max = Math.max(...values.map(Math.abs));
  const negative = values.some((v) => v < 0);
  const positive = values.some((v) => v > 0);
  // With negatives, both sides share one scale around the axis column.
  const right = !negative ? barW : positive ? Math.floor((barW - 1) / 2) : 0;
  const left = negative ? (positive ? right : barW - 1) : 0;
  const eighths = (v: number, side: number) => (max === 0 ? 0 : Math.round((Math.abs(v) / max) * side * 8));
  const lines = values.map((v, i) => {
    let area: string;
    if (!negative) {
      const e = eighths(v, right);
      area = padEnd('█'.repeat(Math.floor(e / 8)) + (e % 8 ? PARTIAL[(e % 8) - 1] : ''), right);
    } else {
      // ponytail: negative bars use whole cells; Unicode has no right-anchored 1/8 steps besides ▕ and ▐.
      const neg = v < 0 ? '█'.repeat(Math.round(eighths(v, left) / 8)) : '';
      const e = v > 0 ? eighths(v, right) : 0;
      const pos = '█'.repeat(Math.floor(e / 8)) + (e % 8 ? PARTIAL[(e % 8) - 1] : '');
      area = padStart(neg, left) + '│' + padEnd(pos, right);
    }
    return (padEnd(cut(names[i], labelW), labelW) + ' ' + area + ' ' + padStart(shown[i], valW)).trimEnd();
  });
  return titled(lines, opts.title, width);
}

/** One or more named series of equal length on a grid with a y-axis (max, mid, min), an x-axis, and a legend. */
export function line(series: Series[], opts: ChartOpts = {}): string[] {
  const width = clamp(opts.width, 20, 200, 72);
  const height = clamp(opts.height, 4, 30, 10);
  if (!Array.isArray(series) || !series.length || series.length > MARKERS.length) throw new Error(`series must be a list of 1 to ${MARKERS.length} series`);
  const n = series[0]?.values?.length;
  series.forEach((s, i) => {
    if (!s || !Array.isArray(s.values) || s.values.length !== n || !n) throw new Error(`series[${i}].values must be a non-empty list, the same length as every series`);
    s.values.forEach((v, j) => finite(v, `series[${i}].values[${j}]`));
  });
  // y labels first: their width decides the plot width. Scale from the raw extremes, which averaging cannot exceed.
  const all = series.flatMap((s) => s.values);
  let max = Math.max(...all), min = Math.min(...all);
  if (max === min) { max += 1; min -= 1; } // a flat line sits in the middle
  const rowValue = (r: number) => max - (r * (max - min)) / (height - 1);
  const mid = Math.floor((height - 1) / 2);
  const labels = new Map([[0, fmt(max)], [mid, fmt(rowValue(mid))], [height - 1, fmt(min)]]);
  const labW = Math.max(...[...labels.values()].map(len));
  const plot = width - labW - 2;
  // More points than columns: average each column's bucket of points.
  const sample = (values: number[]) => n <= plot ? values : Array.from({ length: plot }, (_, j) => {
    const from = Math.floor((j * n) / plot), to = Math.floor(((j + 1) * n) / plot);
    let sum = 0;
    for (let k = from; k < to; k++) sum += values[k];
    return sum / (to - from);
  });
  const grid = Array.from({ length: height }, () => Array<string>(plot).fill(' '));
  series.forEach((s, i) => {
    const points = sample(s.values);
    points.forEach((v, k) => {
      const x = points.length === 1 ? 0 : Math.round((k * (plot - 1)) / (points.length - 1));
      grid[Math.round(((max - v) / (max - min)) * (height - 1))][x] = MARKERS[i];
    });
  });
  const lines = grid.map((cells, r) => (padStart(labels.get(r) ?? '', labW) + (labels.has(r) ? ' ┤' : ' │') + cells.join('')).trimEnd());
  lines.push(' '.repeat(labW) + ' └' + '─'.repeat(plot));
  lines.push(cut(series.map((s, i) => `${MARKERS[i]} ${clean(s.name)}`).join('  '), width));
  return titled(lines, opts.title, width);
}

// Cells of one Markdown table row. A '|' inside a backtick span or escaped as '\|' stays in its cell;
// undefined when the line has no splitting pipe.
function mdCells(line: string): string[] | undefined {
  const cells: string[] = [];
  let cell = '', tick = 0, pipes = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && line[i + 1] === '|') { cell += '|'; i++; continue; }
    if (c === '`') {
      let n = 1;
      while (line[i + n] === '`') n++;
      tick = tick === 0 ? n : tick === n ? 0 : tick; // a span closes on a run of the same length
      cell += line.slice(i, i + n);
      i += n - 1;
      continue;
    }
    if (c === '|' && !tick) { cells.push(cell.trim()); cell = ''; pipes++; continue; }
    cell += c;
  }
  if (!pipes) return;
  cells.push(cell.trim());
  if (/^\s*\|/.test(line)) cells.shift(); // leading and trailing pipes are optional
  if (/(?<!\\)\|\s*$/.test(line) && cells.at(-1) === '') cells.pop();
  return cells;
}
const SEPARATOR = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const MIN_CELL = 20;

/**
 * Display text with every complete GitHub-style Markdown table (header, dash/colon separator, one or more rows) boxed by table().
 * Complete: a line follows the table, or finished is true; a table still streaming stays raw. Fenced code is never converted.
 * A table that cannot give each column min(20, its natural width) cells inside width stays raw.
 * ponytail: center alignment is shown as left; add a centered pad in table() if needed.
 */
export const markdownTables = (text: string, width: number, finished: boolean): string =>
  markdownTableRows(text, width, finished).map((r) => r.text).join('\n');

/** markdownTables() line by line: table lines carry their row kind, every other line is kind text. */
export function markdownTableRows(text: string, width: number, finished: boolean): { text: string; kind: RowKind | 'text' }[] {
  const lines = text.split('\n');
  const out: { text: string; kind: RowKind | 'text' }[] = [];
  const raw = (text: string) => out.push({ text, kind: 'text' });
  let fence = '';
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(l)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && !l.trim().slice(marker.length).trim()) fence = '';
      raw(l);
      continue;
    }
    if (marker) { fence = marker; raw(l); continue; }
    const head = mdCells(l);
    const sep = lines[i + 1];
    const marks = sep !== undefined && SEPARATOR.test(sep) ? mdCells(sep) ?? [sep.trim()] : undefined;
    if (!head || !marks || marks.length !== head.length) { raw(l); continue; }
    let j = i + 2;
    const rows: string[][] = [];
    for (let r; j < lines.length && lines[j].trim() && (r = mdCells(lines[j])); j++) rows.push(r);
    const complete = finished || j < lines.length - 1 || (j < lines.length && lines[j] !== '');
    const natural = head.map((h, k) => Math.max(1, len(h), ...rows.map((r) => len(r[k] ?? ''))));
    const fits = width >= 20 && natural.reduce((a, w) => a + Math.min(MIN_CELL, w), 0) + 3 * head.length + 1 <= Math.min(width, 200);
    if (!rows.length || !complete || !fits) { raw(l); continue; }
    const align = marks.map((m) => (/-:\s*$/.test(m) && !/^\s*:/.test(m) ? 'right' : 'left') as 'left' | 'right');
    out.push(...tableRows(head, rows, { width, align }));
    i = j - 1;
  }
  return out;
}
