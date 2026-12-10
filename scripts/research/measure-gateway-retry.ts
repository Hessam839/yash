import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { anthropic } from '../../src/anthropic.ts';
import { loadConfig } from '../../src/config.ts';
import { openai } from '../../src/openai.ts';
import { HttpProvider, ProviderError } from '../../src/provider.ts';

const key = process.env.YASH_API_KEY;
assert(key, 'Set YASH_API_KEY in the process environment');
const base = loadConfig(process.argv[2] ?? 'yash.config.json');
const results = [];
for (const wire of [openai, anthropic]) {
  for (const [status, hint] of [[429, undefined], [503, undefined], [429, 'false'], [400, 'true']] as const) {
    const received: number[] = [];
    const upstreamStatuses: number[] = [];
    const upstream = new URL(base.base_url.replace(/\/+$/, '') + wire.path);
    const serve = createServer(async (req, res) => {
      try {
        if (req.method !== 'POST' || req.url !== wire.path || req.headers[wire.api === 'openai' ? 'authorization' : 'x-api-key'] !==
            (wire.api === 'openai' ? 'Bearer local-benchmark' : 'local-benchmark')) { res.writeHead(404).end(); return; }
        const body = await new Response(Readable.toWeb(req) as unknown as ReadableStream).text();
        received.push(performance.now());
        if (received.length === 1) {
          const headers: Record<string, string> = {};
          if (status === 429) headers['retry-after'] = '1';
          if (hint !== undefined) headers['x-should-retry'] = hint;
          res.writeHead(status, headers).end();
          return;
        }
        const reply = await fetch(upstream, { method: 'POST', headers: { ...wire.headers(key), 'content-type': 'application/json' },
          body, signal: AbortSignal.timeout(30_000), redirect: 'error' });
        upstreamStatuses.push(reply.status);
        if (!reply.ok) {
          await reply.body?.cancel();
          res.writeHead(reply.status).end();
          return;
        }
        res.writeHead(reply.status, { 'content-type': 'text/event-stream' });
        if (reply.body) await pipeline(reply.body, res);
        else res.end();
      } catch {
        if (res.headersSent) res.destroy();
        else res.writeHead(502).end();
      }
    });
    await new Promise<void>((resolve, reject) => serve.once('error', reject).listen(0, '127.0.0.1', resolve));
    try {
      const config = { ...base, api: wire.api, base_url: `http://127.0.0.1:${(serve.address() as AddressInfo).port}`,
        max_attempts: 2, request_timeout_ms: 35_000, max_tokens: 512 };
      const provider = new HttpProvider(wire, config, 'local-benchmark');
      const call = provider.complete([{ role: 'user', content: 'Reply with a short greeting.' }], [], () => {});
      if (hint === 'false') {
        await assert.rejects(call, (e: unknown) => e instanceof ProviderError && e.status === status);
        assert.equal(received.length, 1);
        assert.deepEqual(upstreamStatuses, []);
      } else {
        const reply = await call;
        assert.equal(reply.finish_reason, 'stop');
        assert.equal(reply.attempts, 2);
        assert.equal(received.length, 2);
        assert.deepEqual(upstreamStatuses, [200]);
      }
      const backoff_ms = received.length === 2 ? Math.round(received[1] - received[0]) : null;
      if (status === 429 && backoff_ms !== null) assert.ok(backoff_ms >= 990, `Retry-After floor ignored: ${backoff_ms} ms`);
      results.push({ api: wire.api, injected_status: status, retry_hint: hint ?? null, attempts: received.length, backoff_ms, upstream_statuses: upstreamStatuses });
    } finally {
      serve.closeAllConnections();
      await new Promise<void>((resolve) => serve.close(() => resolve()));
    }
  }
}
console.log(JSON.stringify({ source: 'fault-injection-proxy-with-live-gateway', generated_at: new Date().toISOString(), node: process.version,
  platform: process.platform, model: base.model, results }, null, 2));
