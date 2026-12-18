import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

import { visible } from './text.ts';

// An MCP entry takes either 'args' (required string arguments) or schema 'server' (the server's own inputSchema from tools/list).
export type McpRegistration = { kind: 'mcp'; url: string; tool: string; args?: string[]; schema?: 'server'; api_key_env?: string };
// One entry per MCP server: each allowlisted tool is exposed as `<id>_<tool>` with the server's schema. Nothing outside tools is exposed.
export type McpServerRegistration = { kind: 'mcp_server'; url: string; tools: string[]; api_key_env?: string };
export type Registration = { description: string } & (
  { kind: 'function'; path: string; args: string[] } |
  McpRegistration |
  McpServerRegistration |
  { kind: 'skill'; path: string }
);
export type RegistrationTool = { id: string; entry: Registration; tool?: string };

/** Callable names: the registration ID, or `<id>_<tool>` for each allowlisted tool of an mcp_server entry. */
export function registrationTools(registrations: Record<string, Registration>): Map<string, RegistrationTool> {
  const out = new Map<string, RegistrationTool>();
  for (const [id, entry] of Object.entries(registrations)) {
    if (entry.kind === 'mcp_server') for (const tool of entry.tools) out.set(`${id}_${tool}`, { id, entry, tool });
    else out.set(id, { id, entry });
  }
  return out;
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const name = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(v) && !Object.hasOwn(Object.prototype, v);
const argList = (args: unknown) => Array.isArray(args) && args.length <= 32 && args.every(name) && new Set(args).size === args.length;
const MCP_KEYS = new Set(['kind', 'description', 'url', 'tool', 'args', 'schema', 'api_key_env']);
const MCP_SERVER_KEYS = new Set(['kind', 'description', 'url', 'tools', 'api_key_env']);
const keyEnv = (entry: Record<string, unknown>) => !('api_key_env' in entry) || (typeof entry.api_key_env === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(entry.api_key_env));
const path = (v: unknown): v is string => typeof v === 'string' && isAbsolute(v) && !/[\p{Cc}]/u.test(v);
function endpoint(v: unknown) {
  if (typeof v !== 'string' || /[\s\p{Cc}]/u.test(v)) return false;
  const url = URL.parse(v);
  return !!url && !url.username && !url.password && !url.search && !url.hash &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)));
}

export function validRegistrations(value: unknown): value is Record<string, Registration> {
  if (!record(value)) return false;
  const valid = Object.entries(value).every(([id, entry]) => {
    if (!name(id) || !id.startsWith('ext_') || !record(entry)) return false;
    const { kind, description, args } = entry;
    if (typeof description !== 'string' || !description.trim() || description.length > 200 || /[\p{Cc}]/u.test(description)) return false;
    const keys = Object.keys(entry).sort().join(',');
    if (kind === 'skill') return keys === 'description,kind,path' && path(entry.path);
    if (kind === 'function') return keys === 'args,description,kind,path' && argList(args) && path(entry.path);
    if (kind === 'mcp_server') {
      const tools = entry.tools;
      return Object.keys(entry).every((k) => MCP_SERVER_KEYS.has(k)) && endpoint(entry.url) && keyEnv(entry) &&
        Array.isArray(tools) && tools.length >= 1 && tools.length <= 64 && tools.every(name) && new Set(tools).size === tools.length;
    }
    if (kind !== 'mcp' || !Object.keys(entry).every((k) => MCP_KEYS.has(k)) || !endpoint(entry.url) || !name(entry.tool) || !keyEnv(entry)) return false;
    return 'args' in entry ? !('schema' in entry) && argList(args) : entry.schema === 'server';
  });
  if (!valid) return false;
  // Exposed mcp_server names follow the name rule (at most 64 characters) and clash with no registration ID or other exposed name.
  const ids = Object.keys(value);
  const exposed = Object.entries(value as Record<string, Record<string, unknown>>).flatMap(([id, entry]) => entry.kind === 'mcp_server' ? (entry.tools as string[]).map((t) => `${id}_${t}`) : []);
  const all = [...ids, ...exposed];
  return exposed.every(name) && new Set(all).size === all.length;
}

// MCP protocol versions this client speaks; it offers the newest.
const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
type McpEntry = Pick<McpRegistration, 'url'>;
type Rpc = (method: string, params: object) => Promise<Record<string, unknown>>;
type McpSession = { rpc: (method: string, params: object, signal: AbortSignal) => Promise<Record<string, unknown>>; close: (signal: AbortSignal) => void };

// The first JSON-RPC message in an SSE body whose id matches. Other events (notifications, unrelated ids, bad JSON) are skipped.
async function sseReply(stream: ReadableStream<Uint8Array>, id: number, limit: number): Promise<unknown> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, buffer = '';
  const scan = (events: string[]) => {
    for (const event of events) {
      const data = event.split(/\r\n|\r|\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
      try {
        const message: unknown = JSON.parse(data);
        if (record(message) && message.id === id) return { message };
      } catch { /* not a JSON-RPC message */ }
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (!done) {
        bytes += value.byteLength;
        if (bytes > limit) throw Error('MCP response exceeds byte limit');
        buffer += decoder.decode(value, { stream: true });
      } else buffer += decoder.decode() + '\n\n';
      const events = buffer.split(/\r\n\r\n|\n\n|\r\r/);
      buffer = events.pop()!;
      const found = scan(events);
      if (found) return found.message;
      if (done) throw Error('MCP stream ended without a reply');
    }
  } finally { void reader.cancel().catch(() => {}); }
}

/**
 * Opens one MCP session: initialize and the initialized notification. close() sends the session DELETE when the server gave a session ID.
 * key, when given, goes only to entry.url as a Bearer token; redirects are refused so it never reaches another host.
 * Errors name an HTTP status or a fixed reason, never a response body.
 */
async function openMcpSession(entry: McpEntry, key: string | undefined, limit: number, signal: AbortSignal): Promise<McpSession> {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(key ? { authorization: `Bearer ${key}` } : {}) };
  const post = (method: string, params: object, id?: number, s = signal) => fetch(entry.url, {
    method: 'POST', headers: { ...headers }, redirect: 'error', signal: s,
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const result = async (res: Response, id: number) => {
    const type = res.headers.get('content-type')?.split(';')[0].trim();
    if (res.status === 401 || res.status === 403) {
      void res.body?.cancel().catch(() => {});
      throw Error(`MCP server refused authorization (HTTP ${res.status})`);
    }
    if (!res.ok || !res.body || (type !== 'application/json' && type !== 'text/event-stream')) {
      void res.body?.cancel().catch(() => {});
      throw Error(`MCP requires a JSON or event-stream response (HTTP ${res.status})`);
    }
    const reply = type === 'text/event-stream' ? await sseReply(res.body, id, limit) : JSON.parse(await readBounded(res.body, limit));
    if (!record(reply) || reply.jsonrpc !== '2.0' || reply.id !== id || 'error' in reply || !record(reply.result)) throw Error('Invalid or failed MCP reply');
    return reply.result;
  };
  const init = await post('initialize', { protocolVersion: MCP_VERSIONS[0], capabilities: {}, clientInfo: { name: 'YASH', version: '1' } }, 1);
  const session = init.headers.get('mcp-session-id');
  if (session) headers['mcp-session-id'] = session;
  const close = (s: AbortSignal) => {
    if (session) void fetch(entry.url, { method: 'DELETE', headers, redirect: 'error', signal: s }).then(res => res.body?.cancel()).catch(() => {});
  };
  try {
    const initialized = await result(init, 1);
    if (typeof initialized.protocolVersion !== 'string' || !MCP_VERSIONS.includes(initialized.protocolVersion) || !record(initialized.capabilities) || !record(initialized.capabilities.tools))
      throw Error('MCP server did not negotiate a supported tool protocol');
    headers['mcp-protocol-version'] = initialized.protocolVersion;
    const notice = await post('notifications/initialized', {});
    void notice.body?.cancel().catch(() => {});
    if (notice.status < 200 || notice.status > 299) throw Error(`MCP initialization notification failed (HTTP ${notice.status})`);
  } catch (e) { close(signal); throw e; }
  let id = 1;
  return { rpc: async (method, params, s) => { const n = ++id; return result(await post(method, params, n, s), n); }, close };
}

/** One session for fn, closed afterwards. */
async function mcpSession<T>(entry: McpEntry, key: string | undefined, limit: number, signal: AbortSignal, fn: (rpc: Rpc) => Promise<T>): Promise<T> {
  const session = await openMcpSession(entry, key, limit, signal);
  try { return await fn((method, params) => session.rpc(method, params, signal)); }
  finally { session.close(signal); }
}

const CLOSE_TIMEOUT_MS = 5000;
/**
 * mcp_server sessions for one turn: the first call to an entry opens its session, later calls reuse it, close() ends them all.
 * A call that throws (transport, HTTP, or protocol failure) drops the session, so the next call starts a fresh one.
 */
export class McpSessions {
  private open = new Map<string, Promise<McpSession>>();
  async call(id: string, entry: McpEntry, tool: string, args: Record<string, unknown>, limit: number, signal: AbortSignal, key?: string) {
    let pending = this.open.get(id);
    if (!pending) {
      const opened = openMcpSession(entry, key, limit, signal);
      this.open.set(id, pending = opened);
      opened.catch(() => { if (this.open.get(id) === opened) this.open.delete(id); });
    }
    const session = await pending;
    try {
      const reply = await session.rpc('tools/call', { name: tool, arguments: args }, signal);
      return { content: JSON.stringify(reply), is_error: reply.isError === true };
    } catch (e) {
      if (this.open.get(id) === pending) { this.open.delete(id); session.close(AbortSignal.timeout(CLOSE_TIMEOUT_MS)); }
      throw e;
    }
  }
  // Own deadline, not the turn's signal, so an aborted turn still ends its sessions.
  close() {
    for (const pending of this.open.values()) pending.then((s) => s.close(AbortSignal.timeout(CLOSE_TIMEOUT_MS)), () => {});
    this.open.clear();
  }
}

// Server schemas: at most 32 KB, depth 8, 64 top-level properties, allowed keywords only. Descriptions are server text the model reads: escaped and cut.
const SCHEMA_KEYWORDS = new Set(['type', 'properties', 'required', 'items', 'enum', 'description', 'default', 'minimum', 'maximum', 'minLength', 'maxLength',
  'minItems', 'maxItems', 'format', 'anyOf', 'oneOf', 'additionalProperties']);
export function sanitizeSchema(schema: unknown): Record<string, unknown> {
  if (!record(schema) || schema.type !== 'object') throw Error('schema is not an object schema');
  if (Buffer.byteLength(JSON.stringify(schema)) > 32 * 1024) throw Error('schema exceeds 32 KB');
  if (record(schema.properties) && Object.keys(schema.properties).length > 64) throw Error('schema has more than 64 properties');
  const clean = (node: unknown, depth: number): unknown => {
    if (depth > 8) throw Error('schema is nested deeper than 8 levels');
    if (!record(node)) return node; // boolean schemas
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (!SCHEMA_KEYWORDS.has(key)) continue;
      if (key === 'description') { if (typeof value === 'string') out[key] = visible(value).slice(0, 300); }
      else if (key === 'properties') {
        if (!record(value)) throw Error('schema properties must be an object');
        out[key] = Object.fromEntries(Object.entries(value).map(([prop, sub]) => [prop, clean(sub, depth + 1)]));
      } else if (key === 'anyOf' || key === 'oneOf') {
        if (!Array.isArray(value)) throw Error(`schema ${key} must be an array`);
        out[key] = value.map((sub) => clean(sub, depth + 1));
      } else if (key === 'items') out[key] = Array.isArray(value) ? value.map((sub) => clean(sub, depth + 1)) : clean(value, depth + 1);
      else if (key === 'additionalProperties') out[key] = clean(value, depth + 1);
      else out[key] = value;
    }
    return out;
  };
  const out = clean(schema, 1) as Record<string, unknown>;
  out.properties ??= {};
  out.required ??= [];
  return out;
}

// tools/list per url and key name, cached for 5 minutes including failures. Returns the raw inputSchema per tool name.
const LISTS = new Map<string, { at: number; tools: Promise<Map<string, unknown>> }>();
const LIST_TTL_MS = 5 * 60_000;
export function listMcpTools(entry: Pick<McpRegistration, 'url' | 'api_key_env'>, key: string | undefined, limit: number, signal: AbortSignal): Promise<Map<string, unknown>> {
  const id = `${entry.url}\0${entry.api_key_env ?? ''}`;
  const cached = LISTS.get(id);
  if (cached && Date.now() - cached.at < LIST_TTL_MS) return cached.tools;
  const tools = mcpSession(entry, key, limit, signal, async (rpc) => {
    const found = new Map<string, unknown>();
    let cursor: unknown;
    for (let page = 0; page < 10; page++) {
      const reply = await rpc('tools/list', cursor === undefined ? {} : { cursor });
      if (!Array.isArray(reply.tools)) throw Error('Invalid MCP tools/list reply');
      for (const tool of reply.tools) if (record(tool) && typeof tool.name === 'string' && !found.has(tool.name)) found.set(tool.name, tool.inputSchema);
      cursor = reply.nextCursor;
      if (typeof cursor !== 'string' || !cursor) break;
    }
    return found;
  });
  tools.catch(() => {}); // a cached failure must not surface as an unhandled rejection
  LISTS.set(id, { at: Date.now(), tools });
  return tools;
}
export const clearMcpToolLists = () => LISTS.clear();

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

// ponytail: explicit tool allowlist. kind 'mcp' opens one session per call; kind 'mcp_server' reuses one session per entry within a
// turn (McpSessions), never across turns. No server-initiated requests. Upgrade: keep sessions across turns if initialize cost matters.
export async function callMcp(entry: Pick<McpRegistration, 'url' | 'tool'>, args: Record<string, unknown>, limit: number, signal: AbortSignal, key?: string) {
  return mcpSession(entry, key, limit, signal, async (rpc) => {
    const reply = await rpc('tools/call', { name: entry.tool, arguments: args });
    return { content: JSON.stringify(reply), is_error: reply.isError === true };
  });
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
