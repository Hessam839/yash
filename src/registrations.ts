import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

export type Registration = { description: string } & (
  { kind: 'function'; path: string; args: string[] } |
  { kind: 'mcp'; url: string; tool: string; args: string[] } |
  { kind: 'skill'; path: string }
);

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const name = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(v) && !Object.hasOwn(Object.prototype, v);
const path = (v: unknown): v is string => typeof v === 'string' && isAbsolute(v) && !/[\p{Cc}]/u.test(v);
function endpoint(v: unknown) {
  if (typeof v !== 'string' || /[\s\p{Cc}]/u.test(v)) return false;
  const url = URL.parse(v);
  return !!url && !url.username && !url.password && !url.search && !url.hash &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)));
}

export function validRegistrations(value: unknown): value is Record<string, Registration> {
  return record(value) && Object.entries(value).every(([id, entry]) => {
    if (!name(id) || !id.startsWith('ext_') || !record(entry)) return false;
    const { kind, description, args } = entry;
    if (typeof description !== 'string' || !description.trim() || description.length > 200 || /[\p{Cc}]/u.test(description)) return false;
    const keys = Object.keys(entry).sort().join(',');
    if (kind === 'skill') return keys === 'description,kind,path' && path(entry.path);
    if (!Array.isArray(args) || args.length > 32 || !args.every(name) || new Set(args).size !== args.length) return false;
    if (kind === 'function') return keys === 'args,description,kind,path' && path(entry.path);
    return kind === 'mcp' && keys === 'args,description,kind,tool,url' && endpoint(entry.url) && name(entry.tool);
  });
}

async function readBounded(stream: ReadableStream<Uint8Array>, limit: number) {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > limit) throw Error('MCP response exceeds byte limit');
      text += decoder.decode(value, { stream: true });
    }
  } finally { void reader.cancel().catch(() => {}); }
}

// ponytail: explicit tool allowlist, required string inputs, JSON POST responses only.
// Add SSE, server discovery, and more JSON Schema types when needed by configured servers.
export async function callMcp(entry: Extract<Registration, { kind: 'mcp' }>, args: Record<string, unknown>, limit: number, signal: AbortSignal) {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const protocol = '2025-03-26';
  const post = (method: string, params: object, id?: number) => fetch(entry.url, {
    method: 'POST', headers, redirect: 'error', signal,
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const result = async (res: Response, id: number) => {
    if (!res.ok || !res.body || res.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
      void res.body?.cancel().catch(() => {});
      throw Error(`MCP requires a JSON response (HTTP ${res.status})`);
    }
    const reply: unknown = JSON.parse(await readBounded(res.body, limit));
    if (!record(reply) || reply.jsonrpc !== '2.0' || reply.id !== id || 'error' in reply || !record(reply.result)) throw Error('Invalid or failed MCP reply');
    return reply.result;
  };
  const init = await post('initialize', { protocolVersion: protocol, capabilities: {}, clientInfo: { name: 'YASH', version: '1' } }, 1);
  const session = init.headers.get('mcp-session-id');
  if (session) headers['mcp-session-id'] = session;
  try {
    const initialized = await result(init, 1);
    if (initialized.protocolVersion !== protocol || !record(initialized.capabilities) || !record(initialized.capabilities.tools)) throw Error('MCP server did not negotiate supported tool protocol');
    headers['mcp-protocol-version'] = protocol;
    const notice = await post('notifications/initialized', {});
    void notice.body?.cancel().catch(() => {});
    if (notice.status !== 202) throw Error(`MCP initialization notification failed (HTTP ${notice.status})`);
    const reply = await result(await post('tools/call', { name: entry.tool, arguments: args }, 2), 2);
    return { content: JSON.stringify(reply), is_error: reply.isError === true };
  } finally {
    if (session) void fetch(entry.url, { method: 'DELETE', headers, redirect: 'error', signal }).then(res => res.body?.cancel()).catch(() => {});
  }
}

export async function readSkill(file: string, limit: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw Error('Expected a skill text file within the byte limit');
    const data = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < data.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(data, size, data.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > stat.size) throw Error('Skill file grew while reading');
    return new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, size));
  } finally { await handle.close(); }
}

// Trusted in-process code, not a sandbox. Import only after approval.
export async function callFunction(file: string, args: Record<string, unknown>, cwd: string, signal?: AbortSignal) {
  const { default: run } = await import(pathToFileURL(file).href);
  signal?.throwIfAborted();
  if (typeof run !== 'function') throw Error('Registered module must export a default function');
  const content: unknown = await run(args, { cwd, signal });
  if (typeof content !== 'string') throw Error('Registered function must return text');
  return { content };
}
