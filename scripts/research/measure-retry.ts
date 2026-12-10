// Loopback HTTP measurement only. Does not measure a live provider or gateway.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { anthropic } from '../../src/anthropic.ts';
import { DEFAULTS } from '../../src/config.ts';
import { openai } from '../../src/openai.ts';
import { HttpProvider, ProviderError } from '../../src/provider.ts';

const results = [];
for (const [api, wire] of Object.entries({ openai, anthropic })) {
  for (const [status, hint] of [[429, undefined], [503, undefined], [429, 'false'], [400, 'true']] as const) {
    const received: number[] = [];
    const serve = createServer((req, res) => {
      req.resume().on('end', () => {
        received.push(performance.now());
        if (received.length === 1) {
          const headers: Record<string, string> = {};
          if (status === 429) headers['retry-after'] = '1';
          if (hint !== undefined) headers['x-should-retry'] = hint;
          res.writeHead(status, headers).end();
          return;
        }
        const events = api === 'openai' ? [
          { choices: [{ index: 0, delta: { content: 'STATUS: DONE' }, finish_reason: 'stop' }] },
        ] : [
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'STATUS: DONE' } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
          { type: 'message_stop' },
        ];
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(events.map((e) =>
          `${'type' in e ? `event: ${e.type}\n` : ''}data: ${JSON.stringify(e)}\n\n`).join(''));
      });
    });
    await new Promise<void>((resolve, reject) => serve.once('error', reject).listen(0, '127.0.0.1', resolve));
    try {
      const base_url = `http://127.0.0.1:${(serve.address() as AddressInfo).port}/v1`;
      const provider = new HttpProvider(wire, { ...DEFAULTS, api, base_url, model: 'loopback' }, 'test-only');
      const request = provider.complete([{ role: 'user', content: 'Report status.' }], [], () => {});
      if (hint === 'false') {
        await assert.rejects(request, (e: unknown) => e instanceof ProviderError && e.status === status);
        assert.equal(received.length, 1);
        results.push({ api, injected_status: status, retry_hint: hint, attempts: 1, backoff_ms: null });
        continue;
      }
      const reply = await request;
      assert.equal(reply.finish_reason, 'stop');
      assert.equal(reply.content, 'STATUS: DONE');
      assert.equal(reply.attempts, 2);
      assert.equal(received.length, 2);
      const backoff_ms = Math.round(received[1] - received[0]);
      if (status === 429) assert.ok(backoff_ms >= 990, `Retry-After floor ignored: ${backoff_ms} ms`);
      results.push({ api, injected_status: status, retry_hint: hint ?? null, attempts: reply.attempts, backoff_ms });
    } finally {
      serve.closeAllConnections();
      await new Promise<void>((resolve) => serve.close(() => resolve()));
    }
  }
}
console.log(JSON.stringify({ source: 'loopback-http', generated_at: new Date().toISOString(), node: process.version, platform: process.platform, results }, null, 2));
