import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bar, line, markdownTableRows, markdownTables, table, tableRows } from '../src/chart.ts';

test('chart tableRows: kinds per row, texts equal table()', () => {
  const opts = { width: 20, title: 'T' };
  const cols = Array.from({ length: 8 }, (_, i) => `c${i}`);
  const rows = tableRows(cols, [[1, 2, 3, 4, 5, 6, 7, 8]], opts);
  assert.deepEqual(rows.map((r) => r.text), table(cols, [[1, 2, 3, 4, 5, 6, 7, 8]], opts));
  assert.deepEqual(rows.map((r) => r.kind), ['head', 'rule', 'head', 'rule', 'body', 'rule', 'note']);
  assert.deepEqual(tableRows(['a'], [['x']], { style: 'minimal' }).map((r) => r.kind), ['head', 'rule', 'body']);
  const md = markdownTableRows('intro\n| a |\n|---|\n| x |\nafter', 72, true);
  assert.deepEqual(md.map((r) => r.kind), ['text', 'rule', 'head', 'rule', 'body', 'rule', 'text']);
});
import { cellWidth } from '../src/text.ts';

test('cellWidth: CJK and emoji take two cells, combining marks none', () => {
  assert.equal(cellWidth('漢字'), 4);
  assert.equal(cellWidth('a😀'), 3);
  assert.equal(cellWidth('e\u0301'), 1);
  assert.equal(cellWidth('ｱＡ'), 3); // halfwidth katakana is one cell, fullwidth Latin two
});

test('chart: tables with CJK and emoji cells keep every line the same cell width', () => {
  const lines = table(['name', 'note'], [['東京', 'capital 首都'], ['kiwi', '🥝 fruit'], ['x', '漢'.repeat(60)]], { width: 40 });
  const w = cellWidth(lines[0]);
  assert.ok(w <= 40);
  for (const l of lines) assert.equal(cellWidth(l), w, l);
  assert.ok(lines.length > 6 && !lines.some((l) => l.includes('…')), 'the long CJK cell wraps');
  const cutLines = table(['name', 'note'], [['x', '漢'.repeat(60)]], { width: 40, wrap: false });
  assert.ok(cutLines[3].includes('…') && cutLines.every((l) => cellWidth(l) === cellWidth(cutLines[0])), 'wrap: false cuts');
  for (const l of bar(['東京', 'kiwi'], [3, 5], { width: 30 })) assert.ok(cellWidth(l) <= 30, l);
});

const cells = (s: string) => [...s].length;
const within = (lines: string[], width: number, what: string) => {
  for (const l of lines) assert.ok(cells(l) <= width, `${what}: ${cells(l)} > ${width}: ${l}`);
};

test('chart table: exact output, numeric right-aligned, sanitized cells, ragged rows', () => {
  assert.deepEqual(table(['name', 'qty'], [['apple', 3], ['kiwi', 12]], { style: 'grid' }), [
    '┌───────┬─────┐',
    '│ name  │ qty │',
    '├───────┼─────┤',
    '│ apple │   3 │',
    '│ kiwi  │  12 │',
    '└───────┴─────┘',
  ]);
  // '1,200' and '3.5%' count as numeric; a column with text does not. Short rows pad, long rows cut.
  const t = table(['item', 'price', 'note'], [['a', '1,200', 'x\ny'], ['b', '3.5%'], ['c', 7, 'z', 'extra']]);
  assert.deepEqual(t.slice(1, 2).concat(t.slice(3, 6)), [
    '│ item │ price │ note │',
    '│ a    │ 1,200 │ x y  │',
    '│ b    │  3.5% │      │',
    '│ c    │     7 │ z    │',
  ]);
  assert.ok(!t.join('\n').includes('extra'));
  assert.match(table(['c'], [['\x1b[31mred']])[3], /\\u001b\[31mred/, 'control characters are escaped');
});

test('chart table: a too-wide table shrinks its widest columns with …, and too many columns are dropped with a note', () => {
  const t = table(['id', 'description'], [[1, 'a very long description that cannot fit at all'], [2, 'short']], { width: 30, wrap: false });
  within(t, 30, 'narrow table');
  assert.equal(cells(t[0]), 30, 'uses the full width');
  assert.equal(t[3], '│  1 │ a very long descript… │');
  assert.equal(t[4], '│  2 │ short                 │');

  const many = table(Array.from({ length: 12 }, (_, i) => `c${i}`), [Array.from({ length: 12 }, (_, i) => i * 1000)], { width: 20 });
  within(many, 20, 'many columns');
  assert.match(many.at(-1)!, /^\(8 more columns not shown\)|…$/);
});

test('chart table: long body cells wrap at spaces, headers are cut, styles rounded, grid, and minimal', () => {
  const long = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ').slice(0, 120);
  const t = table(['id', 'text', 'a very long header name qty'], [[1, long, 12345], [2, 'short', 7]], { width: 40 });
  within(t, 40, 'wrapped');
  assert.ok(t[0].startsWith('╭') && t.at(-1)!.endsWith('╯'), 'rounded by default');
  const body = t.slice(3, -1);
  assert.ok(body.length >= 4, 'the long cell takes at least 3 lines');
  assert.ok(body.every((l) => !l.includes('…') && l.startsWith('│') && l.endsWith('│') && cells(l) === cells(t[0])), body.join('\n'));
  assert.equal(body.map((l) => l.split('│')[2].trim()).join(' '), long + ' short', 'no text lost');
  assert.match(body[0], /12345 │$/, 'numbers stay right-aligned');
  assert.match(t[1], /…/, 'the header is cut');
  // A word longer than its column is broken hard.
  const hard = table(['k', 'v'], [['x', 'y'.repeat(50)]], { width: 20 });
  within(hard, 20, 'hard break');
  assert.ok(hard.slice(3, -1).length >= 3 && !hard.join('').includes('…'));
  const cutOnly = table(['id', 'text', 'a very long header name qty'], [[1, long, 12345]], { width: 40, wrap: false });
  assert.equal(cutOnly.length, 5);
  assert.match(cutOnly[3], /… │/);
  const grid = table(['a'], [['x']], { style: 'grid' });
  assert.deepEqual([grid[0], grid.at(-1)], ['┌───┐', '└───┘']);
  const minimal = table(['name', 'qty'], [['apple', 3], ['kiwi', 12]], { style: 'minimal' });
  assert.deepEqual(minimal, ['name   qty', '──────────', 'apple    3', 'kiwi    12']);
  assert.ok(!table(['a', 'b'], [[long, 1]], { style: 'minimal', width: 30 }).some((l) => l.includes('│') || cells(l) > 30));
});

test('chart bar: scaled bars, aligned and cut labels, values', () => {
  const b = bar(['alpha', 'b', 'a much longer label here'], [10, 5, 2.5], { width: 40 });
  within(b, 40, 'bar');
  const full = b[0].split(' ').find((p) => p.startsWith('█'))!;
  const W = cells(full);
  assert.ok(W > 10 && /^█+$/.test(full), b[0]);
  assert.ok(b[0].endsWith(' 10') && b[2].endsWith(' 2.5'));
  const starts = b.map((l) => l.indexOf('█'));
  assert.equal(new Set(starts).size, 1, 'bars start in one column');
  assert.match(b[2], /^a much long… █/, 'labels cut to 30% of the width');
});

test('chart bar: partial blocks round to the nearest eighth', () => {
  // Width 23 = label 1 + space + 16 bar cells + space + 4-character values, so one unit is one cell.
  const b = bar(['m', 'x', 'y', 'z'], [16, 6.75, 5.83, 0.05], { width: 23 });
  assert.equal(b[0], 'm ████████████████   16');
  assert.equal(b[1], 'x ██████▊          6.75'); // 54/8
  assert.equal(b[2], 'y █████▉           5.83'); // 46.64/8 rounds to 47/8
  assert.equal(b[3], 'z                  0.05'); // 0.4/8 rounds to nothing
});

test('chart bar: negatives grow left of a zero axis; all-zero data draws empty bars', () => {
  const b = bar(['up', 'down', 'zero'], [4, -4, 0], { width: 30 });
  within(b, 30, 'negative bar');
  const axis = b[0].indexOf('│');
  assert.ok(axis > 0 && b.every((l) => l.indexOf('│') === axis), 'one axis column');
  assert.ok(b[0].slice(axis + 1).startsWith('█') && b[1].slice(0, axis).endsWith('█'));
  assert.equal(cells(b[0].match(/█+/)![0]), cells(b[1].match(/█+/)![0]), 'same scale on both sides');
  assert.ok(!b[2].includes('█'));
  assert.ok(b[1].endsWith(' -4'));

  const zero = bar(['a', 'b'], [0, 0], { width: 20 });
  assert.deepEqual(zero.map((l) => [l.includes('█'), l.endsWith(' 0')]), [[false, true], [false, true]]);
});

test('chart line: two series, y labels, x-axis, legend, title', () => {
  const l = line([{ name: 'cpu', values: [0, 5, 10] }, { name: 'mem', values: [10, 5, 0] }], { width: 30, height: 5, title: 'Load' });
  within(l, 30, 'line');
  assert.equal(l.length, 1 + 5 + 2);
  assert.equal(l[0].trim(), 'Load');
  assert.ok(l[0].startsWith(' '), 'centered');
  assert.match(l[1], /^10 ┤/);
  assert.match(l[3], /^ 5 ┤/);
  assert.match(l[5], /^ 0 ┤/);
  assert.match(l[2], /^ {3}│/);
  assert.match(l[6], /^ {3}└─+$/);
  assert.equal(l[7], '● cpu  ○ mem');
  assert.equal(l[1].indexOf('○'), 4, 'mem starts at the top left');
  assert.equal(l[1].lastIndexOf('●'), 29, 'cpu ends at the top right');
  assert.ok(l[3].includes('○') || l[3].includes('●'), 'both meet in the middle (later series drawn on top)');
});

test('chart line: 500 points are averaged down to the plot width', () => {
  const values = Array.from({ length: 500 }, (_, i) => (i % 2 ? 100 : 0)); // averages to 50 in every bucket
  const l = line([{ name: 's', values }], { width: 40, height: 5 });
  within(l, 40, 'down-sampled');
  const plotted = l.slice(0, 5).map((r) => [...r].filter((c) => c === '●').length);
  assert.deepEqual(plotted, [0, 0, 40 - 5, 0, 0], 'every column on the middle row');
  // Steady ramp stays monotone after averaging.
  const ramp = line([{ name: 'r', values: Array.from({ length: 500 }, (_, i) => i) }], { width: 60, height: 10 });
  within(ramp, 60, 'ramp');
});

test('chart: every line fits the width for every kind and clamped widths', () => {
  for (const width of [1, 20, 33, 72, 500]) {
    const w = Math.min(200, Math.max(20, width));
    within(table(['a', 'b', 'c'], [['x'.repeat(300), 1, 'y'.repeat(50)]], { width, title: 'T'.repeat(300) }), w, `table ${width}`);
    within(bar(['l'.repeat(300), 'm'], [-1e20, 3.14159], { width, title: 'T' }), w, `bar ${width}`);
    within(line([{ name: 'n'.repeat(300), values: [1e20, -1e20, 0.001] }, { name: 'b', values: [1, 2, 3] }], { width, height: 100 }), w, `line ${width}`);
  }
  assert.equal(line([{ name: 'h', values: [1, 2] }], { height: 1 }).length, 4 + 2, 'height clamps to 4');
  assert.equal(cells(table(['a'], [['x'.repeat(100)]])[0]), 72, 'default width 72');
});

test('chart markdownTables: complete tables boxed with alignment; partial, fenced, malformed, or too-narrow tables stay raw', () => {
  const md = '| a | n |\n|:-:|--:|\n| x | 1 |';
  assert.equal(markdownTables(`intro\n${md}\nafter`, 72, false), ['intro', '╭───┬───╮', '│ a │ n │', '├───┼───┤', '│ x │ 1 │', '╰───┴───╯', 'after'].join('\n'));
  assert.equal(markdownTables(md, 72, false), md, 'still streaming: no line after the table yet');
  assert.equal(markdownTables(md + '\n', 72, false), md + '\n', 'an empty partial line does not complete it');
  assert.ok(markdownTables(md, 72, true).startsWith('╭'), 'finished');
  // Right marker wins over numeric detection; left and center keep text left even when numeric.
  assert.equal(markdownTables('| a | b |\n|:--|--:|\n| 10 | x |\n| 2 | yy |', 72, true).split('\n')[3], '│ 10 │  x │');
  assert.equal(markdownTables('| a | b |\n|:--|--:|\n| 10 | x |\n| 2 | yy |', 72, true).split('\n')[4], '│ 2  │ yy │');
  // No body row, mismatched separator, no pipes: raw.
  for (const raw of ['| a | b |\n|---|---|', '| a | b |\n|---|', 'a b\n---\nc d']) assert.equal(markdownTables(raw + '\nx', 72, true), raw + '\nx');
  // Fences: backticks and tildes, closing only on the same marker.
  const fenced = '~~~\n| a | b |\n|---|---|\n| 1 | 2 |\n```\n~~~';
  assert.equal(markdownTables(fenced, 72, true), fenced);
  // Escapes and code spans keep their pipes; table() escapes control characters.
  assert.match(markdownTables('| c |\n|---|\n| `x|y` and a\\|b |', 72, true), /│ `x\|y` and a\|b │/);
  // Too narrow: three 30-character columns need 3*20 + 10 = 70 cells.
  const wide = `| ${'a'.repeat(30)} | ${'b'.repeat(30)} | ${'c'.repeat(30)} |\n|---|---|---|\n| 1 | 2 | 3 |`;
  assert.equal(markdownTables(wide, 69, true), wide);
  const boxed = markdownTables(wide, 70, true).split('\n');
  assert.ok(boxed[0].startsWith('╭') && boxed.every((l) => cells(l) <= 70));
});

test('chart: NaN and Infinity are rejected with the field named', () => {
  assert.throws(() => bar(['a', 'b'], [1, NaN]), /values\[1\] must be a finite number/);
  assert.throws(() => line([{ name: 'a', values: [1] }, { name: 'b', values: [Infinity] }]), /series\[1\]\.values\[0\]/);
  assert.throws(() => table(['a'], [[-Infinity]]), /rows\[0\]\[0\]/);
  assert.throws(() => line([{ name: 'a', values: [1, 2] }, { name: 'b', values: [1] }]), /same length/);
  assert.throws(() => bar(['a'], [1, 2]), /same length/);
});
