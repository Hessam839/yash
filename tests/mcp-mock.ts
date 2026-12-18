// Test helper: a local MCP server over HTTP. Records every request; behavior is set per server.
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

export type Seen = { method: string; auth?: string; version?: string; params?: any };
export type MockOpts = {
  version?: string;          // protocolVersion answered by initialize
  notifyStatus?: number;     // status for notifications/initialized
  sse?: boolean;             // answer requests as text/event-stream, with an unrelated message first
  status?: number;           // force this HTTP status on every POST
  pages?: { name: string; inputSchema: unknown }[][]; // tools/list pages, linked by nextCursor
  echoAuth?: boolean;        // tools/call result text repeats the Authorization header
};

export async function mcpMock(o: MockOpts = {}) {
  const seen: Seen[] = [];
  const deleted: (string | undefined)[] = []; // mcp-session-id of each DELETE, kept apart from seen
  const server = createServer(async (req: IncomingMessage, res) => {
    if (req.method === 'DELETE') { deleted.push(req.headers['mcp-session-id'] as string | undefined); res.end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    seen.push({ method: input.method, auth: req.headers.authorization, version: req.headers['mcp-protocol-version'] as string | undefined, params: input.params });
    if (o.status) { res.writeHead(o.status, { 'content-type': 'application/json' }).end('{"secret":"body"}'); return; }
    if (input.method === 'notifications/initialized') { res.writeHead(o.notifyStatus ?? 202).end(); return; }
    const pages = o.pages ?? [];
    const page = Number(input.params?.cursor ?? 0);
    const result = input.method === 'initialize' ? { protocolVersion: o.version ?? '2025-11-25', capabilities: { tools: {} } }
      : input.method === 'tools/list' ? { tools: pages[page] ?? [], ...(page + 1 < pages.length ? { nextCursor: String(page + 1) } : {}) }
      : { content: [{ type: 'text', text: o.echoAuth ? `auth was ${req.headers.authorization}` : `args ${JSON.stringify(input.params.arguments)}` }] };
    const reply = JSON.stringify({ jsonrpc: '2.0', id: input.id, result });
    if (input.method === 'initialize') res.setHeader('mcp-session-id', 'session-1');
    if (o.sse) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}\n\n`);
      res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 999, result: {} })}\n\n`);
      res.end(`event: message\ndata: ${reply}\n\n`);
    } else {
      res.writeHead(200, { 'content-type': 'application/json' }).end(reply);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  return { url, seen, deleted, close: () => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); } };
}
