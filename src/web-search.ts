// web_search backends, in order: Brave Search API, an optional self-hosted SearXNG, then an optional DuckDuckGo HTML fallback. The key comes from resolveKey (environment or key store) and is sent only
// as X-Subscription-Token to the configured URL; redirects are refused so the header never reaches another host.
import { execFile } from 'node:child_process';
import { addRedaction } from './db.ts';
import { executable, scrubbedEnv } from './tools.ts';
import { resolveKey } from './secrets.ts';
import { visible } from './text.ts';
import type { Config } from './config.ts';

export const BRAVE_KEY = 'YASH_BRAVE_API_KEY';
const MAX_BACKEND_MS = 30_000;
const MAX_RESPONSE_BYTES = 5_000_000;
type Ctx = { cwd: string; config: Config; signal?: AbortSignal };
type Out = { content: string; is_error?: boolean; meta?: Record<string, unknown> };
export type Result = { title: string; url: string; description: string };

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** Tags removed, then entities decoded; the result is plain text (still passed through visible() before display). */
const decodeEntities = (s: string) => s.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/gi, (m, e: string) => {
  if (e[0] !== '#') return NAMED[e.toLowerCase()] ?? m;
  const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
});
export const stripHtml = (s: string) => decodeEntities(s.replace(/<[^>]{0,2000}>/g, '')).replace(/\s+/g, ' ').trim();

// The raw-string check matters: the URL parser turns 'http:///go/v1/x' into host 'go' and 'http:example.com' into a valid URL.
export const httpUrl = (s: string) => {
  if (!/^https?:\/\/[^/\\?#@\s]/i.test(s)) return false; // a non-empty host right after '//'
  try { return ['http:', 'https:'].includes(new URL(s).protocol); } catch { return false; }
};

/** Numbered entries, whole entries only, never longer than max chars. */
export function formatResults(results: Result[], max: number, header = ''): string {
  let out = header;
  results.forEach((r, i) => {
    const entry = `${out ? '\n' : ''}${i + 1}. ${visible(r.title) || '(untitled)'}\n   ${visible(r.url)}${r.description ? '\n   ' + visible(r.description) : ''}`;
    if (out.length + entry.length <= max || out === header) out += entry; // the first entry is always shown, cut if needed
  });
  return out.slice(0, max);
}

// Reads at most limit bytes; a larger body counts as malformed instead of filling memory.
async function readCapped(res: Response, limit: number): Promise<string | undefined> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { await reader.cancel().catch(() => {}); return; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export type Attempt = { ok: true; results: Result[] } | { ok: false; reason: string; status?: number };

/** One bounded GET. Failures report only a status or a fixed reason, never the body or headers. */
export async function getText(url: URL, headers: Record<string, string>, ctx: Ctx): Promise<{ ok: true; status: number; text: string } | { ok: false; reason: string; status?: number }> {
  const timeout = AbortSignal.timeout(Math.min(ctx.config.request_timeout_ms, MAX_BACKEND_MS));
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  try {
    const res = await fetch(url, { headers, signal, redirect: 'error', credentials: 'omit' });
    if (!res.ok) { await res.body?.cancel().catch(() => {}); return { ok: false, reason: `HTTP ${res.status}`, status: res.status }; }
    const text = await readCapped(res, MAX_RESPONSE_BYTES);
    return text === undefined ? { ok: false, reason: 'response too large', status: res.status } : { ok: true, status: res.status, text };
  } catch {
    return { ok: false, reason: ctx.signal?.aborted ? 'cancelled' : timeout.aborted ? 'timed out' : 'network error or redirect refused' };
  }
}

export async function brave(query: string, count: number, ctx: Ctx): Promise<Attempt> {
  let note = '';
  const key = await resolveKey(BRAVE_KEY, { cwd: ctx.cwd, warn: () => { note = ' (key store unreadable)'; } });
  if (!key) return { ok: false, reason: `${BRAVE_KEY} is not set${note}` };
  addRedaction(key);
  const url = new URL(ctx.config.web_search_url);
  url.searchParams.set('q', query);
  url.searchParams.set('count', String(count));
  const got = await getText(url, { accept: 'application/json', 'x-subscription-token': key }, ctx);
  if (!got.ok) return got;
  let data: any;
  try { data = JSON.parse(got.text); } catch { return { ok: false, reason: `HTTP ${got.status}, invalid JSON`, status: got.status }; }
  const list = data?.web?.results;
  if (!Array.isArray(list)) return { ok: false, reason: `HTTP ${got.status}, no web.results`, status: got.status };
  const scrub = (v: unknown) => typeof v === 'string' ? stripHtml(v).replaceAll(key, '[REDACTED]') : '';
  const results = list.map((r: any) => ({ title: scrub(r?.title), url: typeof r?.url === 'string' ? r.url.replaceAll(key, '[REDACTED]') : '', description: scrub(r?.description) }))
    .filter((r: Result) => httpUrl(r.url)).slice(0, count);
  return { ok: true, results };
}

// ponytail: DuckDuckGo HTML scrape. Fragile: markup changes, bot challenges, or blocking break it without notice.
// Upgrade: a second search API backend with a key, resolved like YASH_BRAVE_API_KEY.
const DDG_AGENT = 'Mozilla/5.0';
const RESULT_LINK = /<a\b[^>]{0,1000}?class="[^"]{0,200}\bresult__a\b[^"]{0,200}"[^>]{0,1000}>([\s\S]{0,4000}?)<\/a>/g;
const SNIPPET = /class="[^"]{0,200}\bresult__snippet\b[^"]{0,200}"[^>]{0,1000}>([\s\S]{0,4000}?)<\/(?:a|div|td|span)>/;
const CHALLENGE = /anomaly-modal|challenge-form|bots use DuckDuckGo too|g-recaptcha|h-captcha/i;
const isDdg = (host: string) => host === 'duckduckgo.com' || host.endsWith('.duckduckgo.com');

/** Result target: duckduckgo.com/l/?uddg= links decode to their target; only http/https outside DuckDuckGo survive. */
export function ddgTarget(href: string): string | undefined {
  try {
    let u = new URL(decodeEntities(href), 'https://duckduckgo.com/');
    if (isDdg(u.hostname) && u.pathname === '/l/') {
      const target = u.searchParams.get('uddg');
      if (!target) return;
      u = new URL(target);
    }
    return (u.protocol === 'http:' || u.protocol === 'https:') && !isDdg(u.hostname) ? u.href : undefined;
  } catch { return; }
}

export function parseDdg(html: string, count: number): Result[] {
  const links = [...html.matchAll(RESULT_LINK)];
  const results: Result[] = [];
  for (const [i, m] of links.entries()) {
    if (results.length >= count) break;
    const href = /\bhref="([^"]{1,4000})"/.exec(m[0])?.[1];
    const url = href && ddgTarget(href);
    if (!url) continue;
    const end = links[i + 1]?.index ?? m.index! + m[0].length + 10_000;
    const snippet = SNIPPET.exec(html.slice(m.index! + m[0].length, Math.min(end, m.index! + m[0].length + 10_000)))?.[1] ?? '';
    results.push({ title: stripHtml(m[1]), url, description: stripHtml(snippet) });
  }
  return results;
}

export async function duckduckgo(query: string, count: number, ctx: Ctx): Promise<Attempt> {
  const url = new URL(ctx.config.duckduckgo_url);
  url.searchParams.set('q', query);
  const got = await getText(url, { accept: 'text/html', 'user-agent': DDG_AGENT }, ctx);
  if (!got.ok) return got;
  if (CHALLENGE.test(got.text)) return { ok: false, reason: `HTTP ${got.status}, bot challenge page`, status: got.status };
  const results = parseDdg(got.text, count);
  return results.length ? { ok: true, results } : { ok: false, reason: `HTTP ${got.status}, no parsable results`, status: got.status };
}

/** Self-hosted SearXNG JSON API (`format=json` must be enabled in its settings.yml). Keyless; no cookies. */
export async function searxng(query: string, count: number, ctx: Ctx): Promise<Attempt> {
  const base = ctx.config.searxng_url;
  const url = new URL('search', base.endsWith('/') ? base : base + '/');
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'json');
  const got = await getText(url, { accept: 'application/json' }, ctx);
  if (!got.ok) return got;
  let data: any;
  try { data = JSON.parse(got.text); } catch { return { ok: false, reason: `HTTP ${got.status}, invalid JSON (is format=json enabled?)`, status: got.status }; }
  if (!Array.isArray(data?.results)) return { ok: false, reason: `HTTP ${got.status}, no results array`, status: got.status };
  const results = data.results.map((r: any) => ({ title: typeof r?.title === 'string' ? stripHtml(r.title) : '', url: typeof r?.url === 'string' ? r.url : '',
    description: typeof r?.content === 'string' ? stripHtml(r.content) : '' })).filter((r: Result) => httpUrl(r.url)).slice(0, count);
  // Zero results usually means its upstream engines failed; report the count only, never engine messages.
  const down = Array.isArray(data.unresponsive_engines) ? data.unresponsive_engines.length : 0;
  return results.length ? { ok: true, results } : { ok: false, reason: `HTTP ${got.status}, no results${down ? ` (${down} engines unresponsive)` : ''}`, status: got.status };
}

/**
 * Installed search CLI (ddgr or googler), run without a shell: the query is one argv entry after '--', so it is never parsed as a flag.
 * Both print a JSON array of { title, url, abstract } with --json. Scrubbed environment; bounded time and output.
 */
export function searchCli(name: string, query: string, count: number, ctx: Ctx): Promise<Attempt> {
  let file: string;
  try { file = executable(name); } catch { return Promise.resolve({ ok: false, reason: 'not installed' }); }
  const args = ['--json', '-n', String(Math.min(count, name === 'ddgr' ? 25 : 100)), '--', query];
  const timeout = Math.min(ctx.config.request_timeout_ms, MAX_BACKEND_MS);
  return new Promise((done) => {
    execFile(file, args, { env: scrubbedEnv(), timeout, maxBuffer: MAX_RESPONSE_BYTES, windowsHide: true, signal: ctx.signal, encoding: 'utf8' }, (error, stdout) => {
      if (error) {
        const e = error as NodeJS.ErrnoException & { killed?: boolean; code?: unknown };
        return done({ ok: false, reason: ctx.signal?.aborted ? 'cancelled' : e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'output too large'
          : e.killed ? 'timed out' : typeof e.code === 'number' ? `exit code ${e.code}` : 'could not run' });
      }
      done(parseCliResults(stdout, count));
    });
  });
}

/** ddgr/googler --json output: [{ title, url, abstract }]. Only http/https URLs survive. */
export function parseCliResults(stdout: string, count: number): Attempt {
  let list: unknown;
  try { list = JSON.parse(stdout); } catch { return { ok: false, reason: 'invalid JSON output' }; }
  if (!Array.isArray(list)) return { ok: false, reason: 'invalid JSON output' };
  const text = (v: unknown) => typeof v === 'string' ? stripHtml(v) : '';
  const results = list.map((r: any) => ({ title: text(r?.title), url: typeof r?.url === 'string' ? r.url : '', description: text(r?.abstract) }))
    .filter((r) => httpUrl(r.url)).slice(0, count);
  return results.length ? { ok: true, results } : { ok: false, reason: 'no results' };
}

const BLOCKS = /<(script|style|noscript|template|svg|head)\b[^>]{0,2000}>[\s\S]*?<\/\1\s*>/gi;
const BREAKS = /<\/?(?:p|div|br|li|ul|ol|tr|table|h[1-6]|section|article|header|footer|nav|main|aside|pre|blockquote|hr)\b[^>]{0,2000}>/gi;
/** Readable text from HTML: scripts and styles dropped, block tags become line breaks, other tags stripped, entities decoded. */
export function htmlText(html: string): string {
  return decodeEntities(html.replace(/<!--[\s\S]*?-->/g, '').replace(BLOCKS, ' ').replace(BREAKS, '\n').replace(/<[^>]{0,2000}>/g, ''))
    .split('\n').map((l) => l.replace(/[ \t\f\v\u00a0]+/g, ' ').trim()).filter(Boolean).join('\n');
}

// ponytail: plain GET and regex text extraction; no JavaScript rendering. Pages built client-side return little text. Upgrade: a headless browser backend.
/** web_fetch: one http/https page as readable text. No cookies or keys; redirects followed (fetch caps them at 20). */
export async function webFetch(args: Record<string, unknown>, ctx: Ctx): Promise<Out> {
  const { url } = args;
  if (typeof url !== 'string' || url.length > 2000 || /\s/.test(url) || !httpUrl(url))
    return { content: 'expected an http or https URL of at most 2000 characters; nothing was fetched', is_error: true };
  const timeout = AbortSignal.timeout(Math.min(ctx.config.request_timeout_ms, MAX_BACKEND_MS));
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await fetch(url, { signal, redirect: 'follow', credentials: 'omit',
      headers: { 'user-agent': DDG_AGENT, accept: 'text/html,text/plain,application/json,application/xml;q=0.9,*/*;q=0.1' } });
  } catch {
    return { content: `web_fetch failed: ${ctx.signal?.aborted ? 'cancelled' : timeout.aborted ? 'timed out' : 'network error'}`, is_error: true };
  }
  const final = visible(res.url || url);
  const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!res.ok) { await res.body?.cancel().catch(() => {}); return { content: `web_fetch failed: HTTP ${res.status} from ${final}`, is_error: true, meta: { status: res.status } }; }
  if (type && !/^text\/|[/+](?:json|xml)$/.test(type)) { await res.body?.cancel().catch(() => {}); return { content: `web_fetch failed: unsupported content type ${visible(type)} from ${final}`, is_error: true, meta: { status: res.status } }; }
  let body: string | undefined;
  try { body = await readCapped(res, MAX_RESPONSE_BYTES); } catch { return { content: `web_fetch failed: ${ctx.signal?.aborted ? 'cancelled' : 'timed out'} reading ${final}`, is_error: true }; }
  if (body === undefined) return { content: `web_fetch failed: response from ${final} exceeds ${MAX_RESPONSE_BYTES} bytes`, is_error: true };
  const html = type === 'text/html' || type === 'application/xhtml+xml' || (!type && /<html[\s>]/i.test(body));
  const title = html ? htmlText(/<title\b[^>]{0,2000}>([\s\S]{0,2000}?)<\/title>/i.exec(body)?.[1] ?? '') : '';
  const text = visible(html ? htmlText(body) : body.trim());
  const header = `Source: ${final}${title ? `\nTitle: ${visible(title)}` : ''}\n\n`;
  const max = ctx.config.max_output_chars;
  const room = Math.max(0, max - header.length);
  return { content: (header + (text.length > room ? text.slice(0, Math.max(0, room - 40)) + `\n[truncated: ${text.length} chars total]` : text || '(no readable text)')).slice(0, max),
    meta: { status: res.status, chars: text.length } };
}

/** Approval label: names every backend the query may reach under this config. */
export function searchTargets(config: Config): string {
  const names = ['Brave', ...(config.searxng_url ? [`SearXNG at ${new URL(config.searxng_url).host}`] : []), ...config.web_search_cli,
    ...(config.web_search_fallback === 'duckduckgo' ? ['DuckDuckGo'] : [])];
  return `web_search (${names.length > 1 ? names.slice(0, -1).join(', ') + ' or ' + names.at(-1) : names[0]})`;
}

export async function webSearch(args: Record<string, unknown>, ctx: Ctx): Promise<Out> {
  const { query, count = 5 } = args;
  if (typeof query !== 'string' || !query.trim() || query.length > 400 || /[\r\n\0]/.test(query))
    return { content: 'expected a non-empty single-line query of at most 400 characters; nothing was searched', is_error: true };
  if (!Number.isInteger(count) || (count as number) < 1 || (count as number) > 20)
    return { content: 'expected count to be an integer from 1 to 20; nothing was searched', is_error: true };
  const q = query.trim(), n = count as number, max = ctx.config.max_output_chars;
  const first = await brave(q, n, ctx);
  const meta: Record<string, unknown> = { backend: 'brave', brave_status: first.ok ? undefined : first.status };
  if (first.ok) return { content: formatResults(first.results, max, 'Source: Brave') + (first.results.length ? '' : '\nNo results.'), meta: { ...meta, results: first.results.length } };
  const keyHint = first.reason.includes(BRAVE_KEY) ? ` Set the environment variable or run 'yash keys set ${BRAVE_KEY}'.` : '';
  const failures = [`Brave ${first.reason}`];
  // Each fallback runs only if the user has not cancelled: a cancel never sends the query to another backend.
  const backends: [string, typeof searxng][] = [
    ...(ctx.config.searxng_url ? [['SearXNG', searxng] as [string, typeof searxng]] : []),
    ...ctx.config.web_search_cli.map((name): [string, typeof searxng] => [name, (q, n, c) => searchCli(name, q, n, c)]),
    ...(ctx.config.web_search_fallback === 'duckduckgo' ? [['DuckDuckGo', duckduckgo] as [string, typeof searxng]] : []),
  ];
  for (const [name, run] of backends) {
    if (ctx.signal?.aborted) break;
    const next = await run(q, n, ctx);
    meta.backend = name.toLowerCase();
    meta[`${name.toLowerCase()}_status`] = next.ok ? undefined : next.status;
    if (next.ok) return { content: formatResults(next.results, max, visible(`Source: ${name} (${failures.join('; ').replace(/^Brave /, 'Brave unavailable: ')})`)), meta: { ...meta, results: next.results.length } };
    failures.push(`${name} ${next.reason}`);
  }
  return { content: `web_search failed: ${failures.join('; ')}.${keyHint}`, is_error: true, meta };
}
