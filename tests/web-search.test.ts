import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, copyFileSync, linkSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './fake-protector.ts'; // OS protectors replaced: the store's master key lives in the temp home
import { DEFAULTS, type Config } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { openSecrets } from '../src/secrets.ts';
import { TOOL_SCHEMAS, execute } from '../src/tools.ts';
import { runTurn, startSession } from '../src/loop.ts';
import { ScriptedProvider } from '../src/provider.ts';

const KEY = 'brave-test-key-0123456789';
const cwd = mkdtempSync(join(tmpdir(), 'yash-web-'));
delete process.env.YASH_BRAVE_API_KEY;

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
async function withServer(handler: Handler, fn: (url: string, seen: IncomingMessage[]) => Promise<void>) {
  const seen: IncomingMessage[] = [];
  const server = createServer((req, res) => { seen.push(req); handler(req, res); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/res/v1/web/search`, seen); }
  finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
}
const json = (body: unknown, status = 200): Handler => (_req, res) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
const RESULTS = { web: { results: [
  { title: '<strong>Node</strong> &amp; crypto', url: 'https://nodejs.org/api/crypto.html', description: 'AES-<b>GCM</b> &lt;docs&gt; &#x41;&#66; \x1b[31m' },
  { title: 'Bad scheme', url: 'javascript:alert(1)', description: 'dropped' },
  { title: 'Second', url: 'https://example.org/2', description: '' },
] } };
const search = (url: string, args: Record<string, unknown> = { query: 'node crypto' }, extra: Partial<Config> = {}, signal?: AbortSignal) =>
  execute('web_search', JSON.stringify(args), { cwd, signal, approve: async () => 'allowed', config: { ...DEFAULTS, approval: 'allow', web_search_url: url, web_search_fallback: '', ...extra } });

test('web_search: not exposed in Build, and a Build call is blocked without a request', async () => {
  assert.ok(!TOOL_SCHEMAS.some(({ name }) => name === 'web_search'));
  process.env.YASH_BRAVE_API_KEY = KEY;
  try {
    await withServer(json(RESULTS), async (url, seen) => {
      const store = new Store(':memory:');
      try {
        const provider = new ScriptedProvider([{ tool_calls: [{ name: 'web_search', arguments: { query: 'q' } }] }, { content: 'STATUS: DONE' }]);
        const sessionId = startSession(store, provider.model, cwd);
        const result = await runTurn({ store, provider, sessionId, cwd, approve: async () => 'allowed', config: { ...DEFAULTS, approval: 'allow', web_search_url: url } }, 'search');
        assert.equal(result.reason, 'done');
        const header = store.events(sessionId).find((e) => e.type === 'request/header')!.payload;
        assert.ok(!header.tools.includes('web_search'));
        assert.match(store.events(sessionId).find((e) => e.type === 'tool/result')!.payload.content, /web_search is not available in Build mode/);
        assert.equal(seen.length, 0);
      } finally { store.close(); }
    });
  } finally { delete process.env.YASH_BRAVE_API_KEY; }
});

test('web_search: a missing key returns a clear error and makes no request', async () => {
  await withServer(json(RESULTS), async (url, seen) => {
    const r = await search(url);
    assert.equal(r.is_error, true);
    assert.match(r.content, /YASH_BRAVE_API_KEY is not set.*yash keys set YASH_BRAVE_API_KEY/);
    assert.equal(seen.length, 0);
  });
});

test('web_search: invalid arguments and rejected approval make no request', async () => {
  process.env.YASH_BRAVE_API_KEY = KEY;
  try {
    await withServer(json(RESULTS), async (url, seen) => {
      for (const args of [{ query: '' }, { query: 'a\nb' }, { query: 'x'.repeat(401) }, { query: 'q', count: 0 }, { query: 'q', count: 21 }, { query: 'q', count: 2.5 }, { query: 'q', count: '5' }, { query: 'q', extra: 1 }])
        assert.equal((await search(url, args)).is_error, true, JSON.stringify(args));
      assert.match((await search(url, { query: 'q' }, { approval: 'disable' })).content, /approval rejected/);
      assert.equal(seen.length, 0);
    });
  } finally { delete process.env.YASH_BRAVE_API_KEY; }
});

test('web_search: sends key header and params; formats and strips entries; key never reaches events', async () => {
  process.env.YASH_BRAVE_API_KEY = KEY;
  try {
    await withServer(json(RESULTS), async (url, seen) => {
      const r = await search(url, { query: '  node crypto ', count: 3 });
      assert.equal(r.is_error, false, r.content);
      const req = seen[0];
      assert.equal(req.method, 'GET');
      assert.equal(req.headers['x-subscription-token'], KEY);
      assert.equal(req.headers.accept, 'application/json');
      assert.equal(req.headers.authorization, undefined);
      const q = new URL(req.url!, 'http://x').searchParams;
      assert.deepEqual([q.get('q'), q.get('count')], ['node crypto', '3']);
      assert.equal(r.content, 'Source: Brave\n1. Node & crypto\n   https://nodejs.org/api/crypto.html\n   AES-GCM <docs> AB \\u001b[31m\n2. Second\n   https://example.org/2');
      assert.ok(!JSON.stringify(r).includes(KEY));
      assert.equal((await search(url, { query: 'q' })).is_error, false);
      assert.equal(new URL(seen[1].url!, 'http://x').searchParams.get('count'), '5', 'default count');
    });
    // A server that echoes the key cannot push it into results or the session log.
    await withServer(json({ web: { results: [{ title: `leak ${KEY}`, url: `https://example.org/?k=${KEY}`, description: KEY }] } }), async (url) => {
      const r = await search(url);
      assert.ok(!r.content.includes(KEY) && r.content.includes('[REDACTED]'));
      const store = new Store(':memory:');
      try {
        store.createSession('s', 'm', cwd);
        store.append('s', 'tool/call', { name: 'web_search', arguments: JSON.stringify({ query: KEY }) });
        store.append('s', 'tool/result', { name: 'web_search', ...r, raw: `X-Subscription-Token: ${KEY}` });
        assert.ok(!JSON.stringify(store.events('s')).includes(KEY));
      } finally { store.close(); }
    });
  } finally { delete process.env.YASH_BRAVE_API_KEY; }
});

test('web_search: a stored key is used when the environment variable is unset', async () => {
  await openSecrets({ cwd }).set('YASH_BRAVE_API_KEY', 'stored-brave-key-abcdef');
  try {
    await withServer(json(RESULTS), async (url, seen) => {
      assert.equal((await search(url)).is_error, false);
      assert.equal(seen[0].headers['x-subscription-token'], 'stored-brave-key-abcdef');
      process.env.YASH_BRAVE_API_KEY = KEY;
      assert.equal((await search(url)).is_error, false);
      assert.equal(seen[1].headers['x-subscription-token'], KEY, 'environment wins');
    });
  } finally {
    delete process.env.YASH_BRAVE_API_KEY;
    await openSecrets({ cwd }).remove('YASH_BRAVE_API_KEY');
  }
});

test('web_search: redirects are not followed; non-2xx, malformed JSON, missing results fail with status only', async () => {
  process.env.YASH_BRAVE_API_KEY = KEY;
  try {
    await withServer((req, res) => {
      if (req.url!.startsWith('/elsewhere')) return json(RESULTS)(req, res);
      res.writeHead(302, { location: '/elsewhere' }); res.end();
    }, async (url, seen) => {
      const r = await search(url);
      assert.equal(r.is_error, true);
      assert.match(r.content, /redirect refused/);
      assert.equal(seen.length, 1, 'redirect target never requested');
    });
    const body = `secret body ${'x'.repeat(10)}`;
    for (const [handler, pattern] of [
      [json(body, 500), /Brave HTTP 500\./],
      [json(body, 404), /Brave HTTP 404\./],
      [json('{not json'), /HTTP 200, invalid JSON/],
      [json({ web: {} }), /HTTP 200, no web\.results/],
    ] as const) {
      await withServer(handler, async (url) => {
        const r = await search(url);
        assert.equal(r.is_error, true);
        assert.match(r.content, pattern);
        assert.ok(!r.content.includes('secret body') && !r.content.includes('content-type'));
      });
    }
  } finally { delete process.env.YASH_BRAVE_API_KEY; }
});

test('web_search: abort and timeout fail', async () => {
  process.env.YASH_BRAVE_API_KEY = KEY;
  try {
    await withServer(() => {}, async (url) => {
      const started = Date.now();
      const r = await search(url, { query: 'q' }, { request_timeout_ms: 300 });
      assert.match(r.content, /Brave timed out/);
      assert.ok(Date.now() - started < 5_000);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 100);
      const c = await search(url, { query: 'q' }, {}, controller.signal);
      assert.equal(c.is_error, true);
      assert.match(c.content, /Brave cancelled/);
    });
  } finally { delete process.env.YASH_BRAVE_API_KEY; }
});

test('web_search: output is capped at max_output_chars', async () => {
  process.env.YASH_BRAVE_API_KEY = KEY;
  try {
    const many = { web: { results: Array.from({ length: 20 }, (_, i) => ({ title: `Title ${i} ${'t'.repeat(80)}`, url: `https://example.org/${i}`, description: 'd'.repeat(300) })) } };
    await withServer(json(many), async (url) => {
      const r = await search(url, { query: 'q', count: 20 }, { max_output_chars: 1000 });
      assert.equal(r.is_error, false);
      assert.ok(r.content.length <= 1000, String(r.content.length));
      assert.match(r.content, /^Source: Brave\n1\. Title 0/);
      assert.doesNotMatch(r.content, /20\. /);
      const tiny = await search(url, { query: 'q' }, { max_output_chars: 10 });
      assert.ok(tiny.content.length <= 10);
    });
  } finally { delete process.env.YASH_BRAVE_API_KEY; }
});

// Fallback: both backends are local servers. DuckDuckGo markup follows the real html.duckduckgo.com result shape.
const DDG_PAGE = `<html><body>
<div class="result results_links web-result"><div class="links_main result__body">
<h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fa%3Fx%3D1%26y%3D2&amp;rut=abc">Example <b>A</b> &amp; co</a></h2>
<a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fa">Snippet <b>one</b> &lt;tag&gt;</a>
</div></div>
<div class="result"><h2><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=javascript%3Aalert(1)&amp;rut=x">Evil</a></h2><a class="result__snippet">bad</a></div>
<div class="result"><h2><a rel="nofollow" class="result__a" href="javascript:alert(2)">Evil 2</a></h2></div>
<div class="result"><h2><a rel="nofollow" class="result__a" href="https://direct.example.net/b">Direct B</a></h2><div class="result__snippet">Second \x1b[31m snippet</div></div>
<div class="result"><h2><a rel="nofollow" class="result__a" href="https://example.com/c">Third</a></h2></div>
</body></html>`;
const DDG_RESULTS = '1. Example A & co\n   https://example.org/a?x=1&y=2\n   Snippet one <tag>\n2. Direct B\n   https://direct.example.net/b\n   Second \\u001b[31m snippet\n3. Third\n   https://example.com/c';
const html = (body: string, status = 200): Handler => (_req, res) => { res.writeHead(status, { 'content-type': 'text/html', 'set-cookie': 'x=1' }); res.end(body); };
async function withBoth(braveHandler: Handler, ddgHandler: Handler, fn: (search: (args?: Record<string, unknown>, extra?: Partial<Config>, signal?: AbortSignal) => ReturnType<typeof execute>, braveSeen: IncomingMessage[], ddgSeen: IncomingMessage[]) => Promise<void>) {
  await withServer(braveHandler, (braveUrl, braveSeen) => withServer(ddgHandler, (ddgUrl, ddgSeen) => fn((args = { query: 'node crypto' }, extra = {}, signal) =>
    execute('web_search', JSON.stringify(args), { cwd, signal, approve: async () => 'allowed',
      config: { ...DEFAULTS, approval: 'allow', web_search_url: braveUrl, duckduckgo_url: ddgUrl.replace('/res/v1/web/search', '/html/'), ...extra } }), braveSeen, ddgSeen)));
}

test('web_search fallback: Brave 429, 500, 404, and timeout each fall back to parsed DuckDuckGo results with a source line', async () => {
  process.env.YASH_BRAVE_API_KEY = KEY;
  try {
    for (const [handler, reason] of [[json('busy', 429), 'HTTP 429'], [json('down', 500), 'HTTP 500'], [json('nope', 404), 'HTTP 404'], [() => {}, 'timed out']] as [Handler, string][]) {
      await withBoth(handler, html(DDG_PAGE), async (search, braveSeen, ddgSeen) => {
        const r = await search({ query: ' node crypto ', count: 3 }, { request_timeout_ms: 400 });
        assert.equal(r.is_error, false, r.content);
        assert.equal(r.content, `Source: DuckDuckGo (Brave unavailable: ${reason})\n${DDG_RESULTS}`);
        assert.equal(braveSeen.length, 1);
        assert.equal(ddgSeen.length, 1);
        const req = ddgSeen[0];
        assert.equal(req.method, 'GET');
        assert.equal(new URL(req.url!, 'http://x').pathname, '/html/');
        assert.equal(new URL(req.url!, 'http://x').searchParams.get('q'), 'node crypto');
        assert.equal(req.headers['x-subscription-token'], undefined, 'fallback never carries the Brave key');
        assert.equal(req.headers.cookie, undefined);
        assert.equal(req.headers['user-agent'], 'Mozilla/5.0');
        assert.ok(!JSON.stringify(r).includes(KEY));
      });
    }
    await withBoth(json('busy', 429), html(DDG_PAGE), async (search) => {
      const r = await search({ query: 'q', count: 1 });
      assert.equal(r.content, `Source: DuckDuckGo (Brave unavailable: HTTP 429)\n${DDG_RESULTS.split('\n2.')[0]}`, 'at most count results');
    });
  } finally { delete process.env.YASH_BRAVE_API_KEY; }
});

test('web_search fallback: a missing key falls back without a Brave request', async () => {
  await withBoth(json(RESULTS), html(DDG_PAGE), async (search, braveSeen, ddgSeen) => {
    const r = await search();
    assert.equal(r.is_error, false, r.content);
    assert.match(r.content, /^Source: DuckDuckGo \(Brave unavailable: YASH_BRAVE_API_KEY is not set\)\n1\. Example A/);
    assert.deepEqual([braveSeen.length, ddgSeen.length], [0, 1]);
  });
});

test('web_search fallback: Brave success and user cancel make no DuckDuckGo request', async () => {
  process.env.YASH_BRAVE_API_KEY = KEY;
  try {
    await withBoth(json(RESULTS), html(DDG_PAGE), async (search, braveSeen, ddgSeen) => {
      const r = await search();
      assert.match(r.content, /^Source: Brave\n1\. Node & crypto/);
      assert.deepEqual([braveSeen.length, ddgSeen.length], [1, 0]);
    });
    await withBoth(() => {}, html(DDG_PAGE), async (search, braveSeen, ddgSeen) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 100);
      const r = await search(undefined, {}, controller.signal);
      assert.equal(r.is_error, true);
      assert.match(r.content, /Brave cancelled/);
      assert.doesNotMatch(r.content, /DuckDuckGo/);
      assert.deepEqual([braveSeen.length, ddgSeen.length], [1, 0]);
    });
  } finally { delete process.env.YASH_BRAVE_API_KEY; }
});

test('web_search fallback: challenge, empty, non-2xx, and redirect pages fail; both failing lists each backend without bodies', async () => {
  process.env.YASH_BRAVE_API_KEY = KEY;
  try {
    const challenge = '<html><form id="challenge-form" action="/anomaly.js"><div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div></form></html>';
    for (const [handler, reason] of [
      [html(challenge, 202), 'HTTP 202, bot challenge page'],
      [html('<html><body><div class="no-results">No results.</div></body></html>'), 'HTTP 200, no parsable results'],
      [html('<a class="result__a" href="javascript:x()">only evil</a>'), 'HTTP 200, no parsable results'],
      [html('secret ddg body', 503), 'HTTP 503'],
      [(_req: IncomingMessage, res: ServerResponse) => { res.writeHead(302, { location: 'https://example.org/' }); res.end(); }, 'network error or redirect refused'],
    ] as [Handler, string][]) {
      await withBoth(json('secret brave body', 500), handler, async (search, _b, ddgSeen) => {
        const r = await search();
        assert.equal(r.is_error, true);
        assert.equal(r.content, `web_search failed: Brave HTTP 500; DuckDuckGo ${reason}.`);
        assert.equal(ddgSeen.length, 1);
      });
    }
  } finally { delete process.env.YASH_BRAVE_API_KEY; }
});

test('web_search fallback: disabled fallback makes no DuckDuckGo request', async () => {
  process.env.YASH_BRAVE_API_KEY = KEY;
  try {
    await withBoth(json('busy', 429), html(DDG_PAGE), async (search, braveSeen, ddgSeen) => {
      const r = await search(undefined, { web_search_fallback: '' });
      assert.equal(r.content, 'web_search failed: Brave HTTP 429.');
      assert.deepEqual([braveSeen.length, ddgSeen.length], [1, 0]);
    });
  } finally { delete process.env.YASH_BRAVE_API_KEY; }
  await withBoth(json(RESULTS), html(DDG_PAGE), async (search, braveSeen, ddgSeen) => {
    assert.match((await search(undefined, { web_search_fallback: '' })).content, /YASH_BRAVE_API_KEY is not set.*yash keys set/);
    assert.deepEqual([braveSeen.length, ddgSeen.length], [0, 0]);
  });
});

// SearXNG sits between Brave and DuckDuckGo. Real response shape: { results: [{ title, url, content, engine }], unresponsive_engines: [[name, reason]] }.
const SEARX = { results: [
  { title: 'Searx <b>one</b>', url: 'https://one.example/a', content: 'first &amp; \x1b[31m', engine: 'bing' },
  { title: 'Bad', url: 'javascript:alert(1)', content: 'dropped' },
  { title: 'Two', url: 'https://two.example/b', content: '' },
], unresponsive_engines: [] };
async function withThree(braveHandler: Handler, searxHandler: Handler, ddgHandler: Handler,
  fn: (search: (extra?: Partial<Config>, signal?: AbortSignal) => ReturnType<typeof execute>, seen: { brave: IncomingMessage[]; searx: IncomingMessage[]; ddg: IncomingMessage[] }) => Promise<void>) {
  await withServer(searxHandler, (searxUrl, searx) => withBoth(braveHandler, ddgHandler, (search, brave, ddg) =>
    fn((extra = {}, signal) => search({ query: 'node crypto', count: 5 }, { searxng_url: searxUrl.replace('/res/v1/web/search', '/'), ...extra }, signal), { brave, searx, ddg })));
}

test('web_search SearXNG: Brave failure uses SearXNG before DuckDuckGo; its failure falls through; cancel and success stop', async () => {
  process.env.YASH_BRAVE_API_KEY = KEY;
  try {
    await withThree(json('busy', 429), json(SEARX), html(DDG_PAGE), async (search, seen) => {
      const r = await search();
      assert.equal(r.is_error, false, r.content);
      assert.equal(r.content, 'Source: SearXNG (Brave unavailable: HTTP 429)\n1. Searx one\n   https://one.example/a\n   first & \\u001b[31m\n2. Two\n   https://two.example/b');
      assert.deepEqual([seen.brave.length, seen.searx.length, seen.ddg.length], [1, 1, 0]);
      const req = new URL(seen.searx[0].url!, 'http://x');
      assert.deepEqual([req.pathname, req.searchParams.get('q'), req.searchParams.get('format')], ['/search', 'node crypto', 'json']);
      assert.equal(seen.searx[0].headers['x-subscription-token'], undefined, 'SearXNG never gets the Brave key');
      assert.equal(seen.searx[0].headers.cookie, undefined);
    });
    for (const [handler, reason] of [
      [json({ results: [], unresponsive_engines: [['bing', 'timeout'], ['brave', 'timeout']] }), 'HTTP 200, no results (2 engines unresponsive)'],
      [html('<html>format not allowed</html>'), 'HTTP 200, invalid JSON (is format=json enabled?)'],
      [json('forbidden secret body', 403), 'HTTP 403'],
    ] as [Handler, string][]) {
      await withThree(json('busy', 429), handler, html(DDG_PAGE), async (search, seen) => {
        const r = await search();
        assert.equal(r.is_error, false, r.content);
        assert.ok(r.content.startsWith(`Source: DuckDuckGo (Brave unavailable: HTTP 429; SearXNG ${reason})\n1. Example A`), r.content);
        assert.deepEqual([seen.brave.length, seen.searx.length, seen.ddg.length], [1, 1, 1]);
      });
      await withThree(json('busy', 429), handler, html('none', 500), async (search) => {
        const r = await search();
        assert.equal(r.content, `web_search failed: Brave HTTP 429; SearXNG ${reason}; DuckDuckGo HTTP 500.`);
        assert.doesNotMatch(r.content, /secret|bing/);
      });
    }
    await withThree(json('busy', 429), json(SEARX), html(DDG_PAGE), async (search, seen) => {
      assert.equal((await search({ web_search_fallback: '' })).is_error, false);
      const failed = await search({ web_search_fallback: '', searxng_url: '' });
      assert.equal(failed.content, 'web_search failed: Brave HTTP 429.', 'SearXNG disabled by an empty URL');
      assert.equal(seen.ddg.length, 0);
    });
    await withThree(json(RESULTS), json(SEARX), html(DDG_PAGE), async (search, seen) => {
      assert.match((await search()).content, /^Source: Brave\n/);
      assert.deepEqual([seen.searx.length, seen.ddg.length], [0, 0]);
    });
    await withThree(json('busy', 429), () => {}, html(DDG_PAGE), async (search, seen) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 150);
      const r = await search({}, controller.signal);
      assert.equal(r.content, 'web_search failed: Brave HTTP 429; SearXNG cancelled.');
      assert.deepEqual([seen.searx.length, seen.ddg.length], [1, 0], 'cancel stops before DuckDuckGo');
    });
  } finally { delete process.env.YASH_BRAVE_API_KEY; }
});

test('web_search SearXNG: the approval label names every backend the query may reach', async () => {
  const { searchTargets } = await import('../src/web-search.ts');
  assert.equal(searchTargets(DEFAULTS), 'web_search (Brave or DuckDuckGo)');
  assert.equal(searchTargets({ ...DEFAULTS, searxng_url: 'http://192.168.60.98:8888/' }), 'web_search (Brave, SearXNG at 192.168.60.98:8888 or DuckDuckGo)');
  assert.equal(searchTargets({ ...DEFAULTS, web_search_fallback: '' }), 'web_search (Brave)');
});

// Installed search CLIs. A real ddgr/googler is not needed: output parsing is unit-tested, and process handling uses a fake binary.
test('web_search CLI: ddgr/googler JSON parses; missing or failing binaries fall through to the next backend', async () => {
  const { parseCliResults, searchCli } = await import('../src/web-search.ts');
  const out = JSON.stringify([{ title: '<b>One</b> &amp; co', url: 'https://one.example/', abstract: 'abs \x1b[31m' }, { title: 'Bad', url: 'javascript:x', abstract: '' }, { title: 'Two', url: 'http://two.example/', abstract: '' }]);
  assert.deepEqual(parseCliResults(out, 5), { ok: true, results: [{ title: 'One & co', url: 'https://one.example/', description: 'abs \x1b[31m' }, { title: 'Two', url: 'http://two.example/', description: '' }] });
  assert.deepEqual(parseCliResults(out, 1), { ok: true, results: [{ title: 'One & co', url: 'https://one.example/', description: 'abs \x1b[31m' }] });
  assert.deepEqual(parseCliResults('[]', 5), { ok: false, reason: 'no results' });
  assert.deepEqual(parseCliResults('[ERROR] blocked', 5), { ok: false, reason: 'invalid JSON output' });
  assert.deepEqual(parseCliResults('{"a":1}', 5), { ok: false, reason: 'invalid JSON output' });

  const bin = mkdtempSync(join(tmpdir(), 'yash-cli-bin-'));
  const path = process.env.PATH;
  try {
    process.env.PATH = bin; // nothing installed
    assert.deepEqual(await searchCli('ddgr', 'q', 5, { cwd, config: DEFAULTS }), { ok: false, reason: 'not installed' });
    // A binary named ddgr that rejects the arguments: node itself refuses '--json'.
    const fake = join(bin, process.platform === 'win32' ? 'ddgr.exe' : 'ddgr');
    try { linkSync(process.execPath, fake); } catch { copyFileSync(process.execPath, fake); }
    chmodSync(fake, 0o755);
    const failed = await searchCli('ddgr', '--help', 5, { cwd, config: DEFAULTS });
    assert.equal(failed.ok, false);
    assert.match((failed as { reason: string }).reason, /^exit code \d+$/);
    await withBoth(json('busy', 429), html(DDG_PAGE), async (search, _b, ddgSeen) => {
      process.env.YASH_BRAVE_API_KEY = KEY;
      const r = await search(undefined, { web_search_cli: ['ddgr', 'googler'] });
      assert.equal(r.is_error, false, r.content);
      assert.match(r.content, /^Source: DuckDuckGo \(Brave unavailable: HTTP 429; ddgr exit code \d+; googler not installed\)\n1\. Example A/);
      assert.equal(ddgSeen.length, 1);
    });
  } finally { process.env.PATH = path; delete process.env.YASH_BRAVE_API_KEY; rmSync(bin, { recursive: true, force: true }); }
  const { searchTargets } = await import('../src/web-search.ts');
  assert.equal(searchTargets({ ...DEFAULTS, web_search_cli: ['ddgr'] }), 'web_search (Brave, ddgr or DuckDuckGo)');
});

const fetchExec = (url: unknown, extra: Partial<Config> = {}, signal?: AbortSignal) =>
  execute('web_fetch', JSON.stringify({ url }), { cwd, signal, approve: async () => 'allowed', config: { ...DEFAULTS, approval: 'allow', ...extra } });

test('web_fetch: returns readable page text, follows redirects, and fails cleanly', async () => {
  const page = `<html><head><title>Doc &amp; Title</title><style>.x{color:red}</style><script>alert("secret js")</script></head>
<body><nav>Menu</nav><h1>Heading</h1><p>First <b>para</b> &lt;ok&gt;</p><!-- hidden comment --><p>Esc \x1b[31m here</p><noscript>enable js</noscript></body></html>`;
  const handler: Handler = (req, res) => {
    const path = new URL(req.url!, 'http://x').pathname;
    if (path === '/moved') { res.writeHead(302, { location: '/page' }); return res.end(); }
    if (path === '/page') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'x=1' }); return res.end(page); }
    if (path === '/plain') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('  just text  '); }
    if (path === '/big') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('word '.repeat(5000)); }
    if (path === '/png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(Buffer.alloc(10)); }
    if (path === '/hang') return;
    res.writeHead(404, { 'content-type': 'text/html' }); res.end('secret 404 body');
  };
  await withServer(handler, async (url, seen) => {
    const base = url.replace('/res/v1/web/search', '');
    const r = await fetchExec(`${base}/moved`);
    assert.equal(r.is_error, false, r.content);
    assert.equal(r.content, `Source: ${base}/page\nTitle: Doc & Title\n\nMenu\nHeading\nFirst para <ok>\nEsc \\u001b[31m here`);
    assert.ok(!seen.some((req) => req.headers.cookie), 'no cookies sent');
    assert.equal((await fetchExec(`${base}/plain`)).content, `Source: ${base}/plain\n\njust text`);
    const big = await fetchExec(`${base}/big`, { max_output_chars: 300 });
    assert.equal(big.content.length <= 300, true);
    assert.match(big.content, /\[truncated: \d+ chars total\]$/);
    const missing = await fetchExec(`${base}/nope`);
    assert.deepEqual([missing.is_error, missing.content], [true, `web_fetch failed: HTTP 404 from ${base}/nope`]);
    assert.match((await fetchExec(`${base}/png`)).content, /^web_fetch failed: unsupported content type image\/png/);
    assert.equal((await fetchExec(`${base}/hang`, { request_timeout_ms: 300 })).content, 'web_fetch failed: timed out');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    assert.match((await fetchExec(`${base}/hang`, {}, controller.signal)).content, /cancelled/);
    const before = seen.length;
    for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'ftp://x/', 'not a url', `${base}/a b`, 'https://x/' + 'a'.repeat(2000)])
      assert.match((await fetchExec(bad)).content, /expected an http or https URL/, String(bad).slice(0, 30));
    assert.match((await fetchExec(5)).content, /must be a string; nothing was executed/);
    assert.equal(seen.length, before, 'invalid URLs make no request');
  });
});

test('web_fetch: Research only; always asks even under allow; disable rejects', async () => {
  assert.ok(!TOOL_SCHEMAS.some((t) => t.name === 'web_fetch'), 'not in Build schemas');
  await withServer(json('{}'), async (url, seen) => {
    for (const [approval, markdownOnly, expected, prompted] of [
      ['allow', true, 'rejected', true], ['allow', false, 'allowed', false], ['disable', true, 'rejected', false]] as const) {
      let asked = 0;
      const r = await execute('web_fetch', JSON.stringify({ url }), { cwd, markdownOnly, approve: async () => { asked++; return 'rejected'; }, config: { ...DEFAULTS, approval } });
      assert.equal(r.meta?.approval, expected, `${approval} research=${markdownOnly}`);
      assert.equal(asked, prompted ? 1 : 0);
    }
    assert.equal(seen.length, 1, 'only the auto-allowed non-Research call reached the server');
  });
});

test('web_search fallback: uddg links decode and only http/https targets outside DuckDuckGo survive', async () => {
  const { ddgTarget } = await import('../src/web-search.ts');
  assert.equal(ddgTarget('//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fp%3Fa%3D1&amp;rut=z'), 'https://example.org/p?a=1');
  assert.equal(ddgTarget('https://duckduckgo.com/l/?uddg=http%3A%2F%2Fexample.org%2F'), 'http://example.org/');
  for (const bad of ['//duckduckgo.com/l/?uddg=javascript%3Aalert(1)', '//duckduckgo.com/l/?uddg=data%3Atext%2Fhtml%2Cx', '//duckduckgo.com/l/?rut=x',
    'javascript:alert(1)', 'https://duckduckgo.com/y.js?ad=1', '//duckduckgo.com/l/?uddg=https%3A%2F%2Fduckduckgo.com%2Fx', 'file:///etc/passwd'])
    assert.equal(ddgTarget(bad), undefined, bad);
});

test('httpUrl: needs an http(s) scheme and a non-empty host right after //', async () => {
  const { httpUrl } = await import('../src/web-search.ts');
  for (const good of ['https://example.com/a', 'HTTP://Example.com', 'http://127.0.0.1:8080/x']) assert.equal(httpUrl(good), true, good);
  for (const bad of ['http:///go/v1/AVRy', 'https:///x', 'http:example.com', 'http:/\\example.com', 'http:\\\\example.com', 'http://@example.com',
    'http://?q', 'http://#x', 'ftp://example.com', '', 'http:// example.com'])
    assert.equal(httpUrl(bad), false, bad);
});

test('web_search SearXNG: results with an empty host are dropped; web_fetch rejects them before any request', async () => {
  delete process.env.YASH_BRAVE_API_KEY;
  const noHost = { title: 'Redirect', url: 'http:///go/v1/AVRyBVv0GfcmayVI', content: 'no host' };
  const real = { title: 'Real', url: 'https://nodejs.org/en/about/previous-releases', content: 'ok' };
  await withThree(json('unused', 500), json({ results: [noHost, real] }), html(DDG_PAGE), async (search, seen) => {
    const r = await search();
    assert.equal(r.is_error, false, r.content);
    assert.equal(r.content, 'Source: SearXNG (Brave unavailable: YASH_BRAVE_API_KEY is not set)\n1. Real\n   https://nodejs.org/en/about/previous-releases\n   ok');
    assert.equal(seen.ddg.length, 0);
  });
  // Every result dropped: SearXNG reports no results and the next backend runs.
  await withThree(json('unused', 500), json({ results: [noHost] }), html(DDG_PAGE), async (search, seen) => {
    const r = await search();
    assert.ok(r.content.startsWith('Source: DuckDuckGo (Brave unavailable: YASH_BRAVE_API_KEY is not set; SearXNG HTTP 200, no results)'), r.content);
    assert.equal(seen.ddg.length, 1);
  });
  let fetched = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { fetched++; throw new Error('no request expected'); }) as typeof fetch;
  try {
    const r = await fetchExec('http:///go/v1/x');
    assert.equal(r.is_error, true);
    assert.match(r.content, /expected an http or https URL/);
  } finally { globalThis.fetch = realFetch; }
  assert.equal(fetched, 0, 'no request made');
});
