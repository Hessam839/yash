// Spike: logical order -> visual order with explicit Arabic presentation forms, for terminals that do no bidi.
// ponytail: simplified bidi (one line, no explicit embeddings, levels 0..2 only). Upgrade path: full UAX #9.

const RIGHT_JOINING = 'آأؤإاةدذرزوىژ';   // these join only to the letter before them: two forms instead of four
const FORMS = new Map<string, [first: number, count: number]>();
// U+FE81..U+FEF4 hold these letters in this order, each as: isolated, final, then initial and medial if it has them.
let slot = 0xfe81;
for (const ch of 'آأؤإئابةتثجحخدذرزسشصضطظعغفقكلمنهوىي') {
  const count = RIGHT_JOINING.includes(ch) ? 2 : 4;
  FORMS.set(ch, [slot, count]);
  slot += count;
}
for (const [ch, first] of [['پ', 0xfb56], ['چ', 0xfb7a], ['ژ', 0xfb8a], ['ک', 0xfb8e], ['گ', 0xfb92], ['ی', 0xfbfc]] as const)
  FORMS.set(ch, [first, RIGHT_JOINING.includes(ch) ? 2 : 4]);
const LAM_ALEF: Record<string, number> = { 'آ': 0xfef5, 'أ': 0xfef7, 'إ': 0xfef9, 'ا': 0xfefb };
export const formTable = () => [...FORMS].map(([ch, [first, count]]) => [ch.codePointAt(0), first, count]);

const MARK = /\p{M}/u;

/** Replaces each Arabic letter with the presentation form its neighbours call for. Drops ZWNJ: the forms already say it. */
export function shape(s: string): string {
  const ch = [...s];
  const near = (i: number, step: number) => { do i += step; while (ch[i] !== undefined && MARK.test(ch[i])); return i; };
  let out = '';
  for (let i = 0; i < ch.length; i++) {
    const form = FORMS.get(ch[i]);
    if (ch[i] === '\u200c') continue;
    if (!form) { out += ch[i]; continue; }
    const joinsPrev = FORMS.get(ch[near(i, -1)])?.[1] === 4;
    const next = near(i, 1);
    if (ch[i] === 'ل' && LAM_ALEF[ch[next]]) { out += String.fromCharCode(LAM_ALEF[ch[next]] + (joinsPrev ? 1 : 0)); i = next; continue; }
    const joinsNext = form[1] === 4 && FORMS.has(ch[next]);
    out += String.fromCharCode(form[0] + (joinsPrev ? 1 : 0) + (joinsNext ? 2 : 0));
  }
  return out;
}

const DIGIT = /^[0-9۰-۹٠-٩]/;
const RTL = /^[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;
const FIRST_RTL = /^[^\p{L}]*[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/u;
const MIRROR: Record<string, string> = { '(': ')', ')': '(', '<': '>', '>': '<', '[': ']', ']': '[', '{': '}', '}': '{', '«': '»', '»': '«' };

/** Puts one line into left-to-right screen order. `rtl` is the direction of the line as a whole. */
export function reorder(s: string, rtl: boolean): string {
  const units = s.match(/\P{M}\p{M}*|\p{M}+/gu) ?? [];   // a character and its combining marks move as one
  const base = rtl ? 'R' : 'L';
  let strong = base;
  const kind = units.map((u) => {
    if (DIGIT.test(u)) return strong === 'L' ? 'L' : 'N';   // a number after Latin text is part of that text
    if (!/^\p{L}/u.test(u)) return '';
    return (strong = RTL.test(u) ? 'R' : 'L');
  });
  for (let i = 1; i < units.length - 1; i++)                // a separator inside a number belongs to the number
    if ('.,:/٫٬-'.includes(units[i]) && kind[i - 1] === 'N' && kind[i + 1] === 'N') kind[i] = 'N';

  const level = kind.map((k) => (k === 'R' ? 1 : k === 'N' ? 2 : k === 'L' ? (rtl ? 2 : 0) : -1));
  const dir = (i: number) => (i < 0 || i >= kind.length ? base : kind[i] === 'L' ? 'L' : 'R');
  for (let a = 0; a < kind.length; a++) {                // neutrals take the direction both neighbours share, else the line's
    if (kind[a]) continue;
    let b = a;
    while (b < kind.length && !kind[b]) b++;
    const d = dir(a - 1) === dir(b) ? dir(b) : base;
    level.fill(d === 'R' ? 1 : rtl ? 2 : 0, a, b);
    a = b - 1;
  }

  const out = units.map((u, i) => (level[i] % 2 ? MIRROR[u] ?? u : u));
  for (let l = Math.max(0, ...level); l > 0; l--)
    for (let a = 0; a < out.length; a++) {
      if (level[a] < l) continue;
      let b = a;
      while (b < out.length && level[b] >= l) b++;
      out.splice(a, b - a, ...out.slice(a, b).reverse());
      a = b;
    }
  return out.join('');
}

export const visual = (s: string, rtl = FIRST_RTL.test(s)) => reorder(shape(s), rtl);
