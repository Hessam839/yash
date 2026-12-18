import { DatabaseSync } from 'node:sqlite';

// Closed vocabulary (fail-closed): an unknown type is a bug, not data.
export const EVENT_TYPES = ['system/message', 'user/message', 'turn/start', 'request/header', 'assistant/message',
  'assistant/attempt', 'tool/call', 'tool/result', 'turn/notice', 'turn/retry', 'turn/end',
  'autopilot/start', 'autopilot/plan', 'autopilot/task', 'autopilot/check', 'autopilot/end'] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export type EventRow = { session_id: string; seq: number; ts: string; type: EventType; payload: any };
export type SessionRow = { id: string; created_at: string; model: string; cwd: string; name?: string | null };

// ponytail: pattern redaction is the fallback layer (known key shapes only); exact key-store values are always redacted
// (loadRedactions at session start). Environment-only keys of unknown shape are not. Upgrade: entropy scan or allow-list logging.
const SECRET = /\b(sk-[A-Za-z0-9_-]{16,}|AKIA[A-Z0-9]{16}\b|gh[pousr]_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._~+\/-]{16,})/g;
const redactPattern = (s: string) => s.replace(SECRET, '[REDACTED]');
// Exact values of keys loaded from the key store. Applied per string value, never to serialized JSON, so a short value cannot corrupt structure.
const KNOWN = new Set<string>();
export const addRedaction = (value: string) => { if (value) KNOWN.add(value); };
export const redact = (s: string) => { for (const v of KNOWN) s = s.replaceAll(v, '[REDACTED]'); return redactPattern(s); };

export class Store {
  db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS sessions(
        id TEXT PRIMARY KEY, created_at TEXT NOT NULL, model TEXT NOT NULL, cwd TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events(
        session_id TEXT NOT NULL REFERENCES sessions(id), seq INTEGER NOT NULL, ts TEXT NOT NULL,
        type TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(session_id, seq));
      CREATE INDEX IF NOT EXISTS events_type ON events(type);
      CREATE TABLE IF NOT EXISTS session_names(
        session_id TEXT PRIMARY KEY REFERENCES sessions(id), cwd TEXT NOT NULL, name TEXT NOT NULL, UNIQUE(cwd, name));
      CREATE TABLE IF NOT EXISTS preferences(key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    // Audit log stays intact for metrics and crash recovery. Session replay reads only context fields.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='conversation'").get()) {
        const project = (row: string) => `SELECT ${row}.session_id, ${row}.seq, ${row}.ts, ${row}.type,
          CASE ${row}.type
            WHEN 'assistant/message' THEN json_object('content', ${row}.payload -> 'content', 'tool_calls', ${row}.payload -> 'tool_calls')
            WHEN 'tool/result' THEN json_object('content', ${row}.payload -> 'content', 'call_id', ${row}.payload -> 'call_id', 'name', ${row}.payload -> 'name', 'is_error', ${row}.payload -> 'is_error')
            ELSE ${row}.payload END`;
        const types = "('system/message','user/message','assistant/message','tool/call','tool/result')";
        this.db.exec(`CREATE TABLE conversation(session_id TEXT NOT NULL, seq INTEGER NOT NULL, ts TEXT NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(session_id, seq));
          INSERT INTO conversation ${project('e')} FROM events e WHERE e.type IN ${types};
          CREATE TRIGGER save_conversation AFTER INSERT ON events WHEN NEW.type IN ${types} BEGIN
            INSERT INTO conversation ${project('NEW')}; END;`);
      }
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); this.db.close(); throw e; }
  }

  theme(): string | undefined {
    const value = this.db.prepare("SELECT value FROM preferences WHERE key = 'theme'").get()?.value;
    return typeof value === 'string' ? value : undefined;
  }

  setTheme(theme: string): void {
    this.db.prepare("INSERT INTO preferences(key, value) VALUES ('theme', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(theme);
  }

  layout(): string | undefined {
    const value = this.db.prepare("SELECT value FROM preferences WHERE key = 'layout'").get()?.value;
    return typeof value === 'string' ? value : undefined;
  }

  setLayout(layout: string): void {
    this.db.prepare("INSERT INTO preferences(key, value) VALUES ('layout', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(layout);
  }

  persona(): string | undefined {
    const value = this.db.prepare("SELECT value FROM preferences WHERE key = 'persona'").get()?.value;
    return typeof value === 'string' ? value : undefined;
  }

  setPersona(persona: string): void {
    this.db.prepare("INSERT INTO preferences(key, value) VALUES ('persona', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(persona);
  }

  createSession(id: string, model: string, cwd: string): void {
    this.db.prepare('INSERT INTO sessions(id, created_at, model, cwd) VALUES (?, ?, ?, ?)').run(id, new Date().toISOString(), model, cwd);
  }

  session(id: string): SessionRow | undefined {
    return this.db.prepare('SELECT s.*, n.name FROM sessions s LEFT JOIN session_names n ON s.id = n.session_id WHERE s.id = ?').get(id) as SessionRow | undefined;
  }

  sessions(): SessionRow[] {
    return this.db.prepare('SELECT s.*, n.name FROM sessions s LEFT JOIN session_names n ON s.id = n.session_id ORDER BY created_at, s.id').all() as SessionRow[];
  }

  nameSession(id: string, cwd: string, name: string): boolean {
    return this.db.prepare(`INSERT OR IGNORE INTO session_names(session_id, cwd, name) VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET name = excluded.name
      WHERE NOT EXISTS (SELECT 1 FROM session_names WHERE cwd = excluded.cwd AND name = excluded.name AND session_id <> excluded.session_id)`)
      .run(id, cwd, name).changes === 1;
  }

  // Append-only. seq is assigned inside one INSERT statement, so it is contiguous from 0 per session.
  append(sessionId: string, type: EventType, payload: unknown): number {
    if (!EVENT_TYPES.includes(type)) throw new Error(`unknown event type: ${type}`);
    const row = this.db.prepare(`INSERT INTO events(session_id, seq, ts, type, payload)
      SELECT ?, COALESCE(MAX(seq) + 1, 0), ?, ?, ? FROM events WHERE session_id = ? RETURNING seq`)
      .get(sessionId, new Date().toISOString(), type, redactPattern(JSON.stringify(payload, (_, value) => typeof value === 'string' ? redact(value) : value)), sessionId) as { seq: number };
    return row.seq;
  }

  conversation(sessionId: string): EventRow[] {
    const rows = this.db.prepare(`SELECT c.* FROM conversation c WHERE c.session_id = ? AND NOT (
      c.type = 'tool/result' AND EXISTS (SELECT 1 FROM events e WHERE e.session_id = c.session_id AND e.seq = c.seq
        AND json_type(e.payload, '$.parent_call_id') = 'text')) ORDER BY c.seq`).all(sessionId) as EventRow[];
    return rows.map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
  }

  events(sessionId: string): EventRow[] {
    const rows = this.db.prepare('SELECT * FROM events WHERE session_id = ? ORDER BY seq').all(sessionId) as EventRow[];
    return rows.map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
  }

  planProgress(cwd: string, sha256: string): { done: number[]; started: number[]; ended: boolean; reason?: string } | undefined {
    // A run matches by the bytes it started from (autopilot/plan sha256) or the bytes its status writes left (autopilot/end plan_sha256).
    const match = this.db.prepare(`SELECT e.session_id, e.seq, e.type FROM events e JOIN sessions s ON s.id = e.session_id
      WHERE s.cwd = ? AND ((e.type = 'autopilot/plan' AND json_extract(e.payload, '$.sha256') = ?)
        OR (e.type = 'autopilot/end' AND json_extract(e.payload, '$.plan_sha256') = ?))
      ORDER BY e.ts DESC, e.seq DESC, e.rowid DESC LIMIT 1`).get(cwd, sha256, sha256) as { session_id: string; seq: number; type: string } | undefined;
    if (!match) return;
    const seq = match.type === 'autopilot/plan' ? match.seq : (this.db.prepare(`SELECT MAX(seq) AS seq FROM events
      WHERE session_id = ? AND type = 'autopilot/plan' AND seq < ?`).get(match.session_id, match.seq) as { seq: number | null }).seq;
    if (seq === null) return;
    const plan = { session_id: match.session_id, seq };
    const rows = this.db.prepare(`SELECT type, payload FROM events WHERE session_id = ? AND seq > ?
      AND type IN ('autopilot/task', 'autopilot/end', 'autopilot/start') ORDER BY seq`).all(plan.session_id, plan.seq) as { type: string; payload: string }[];
    const done = new Set<number>(), started = new Set<number>();
    let ended = false, reason: string | undefined;
    for (const row of rows) {
      if (row.type === 'autopilot/start') break;
      let payload: any;
      try { payload = JSON.parse(row.payload); } catch { continue; }
      if (row.type === 'autopilot/end') { ended = true; if (typeof payload?.reason === 'string') reason = payload.reason; break; }
      const task = payload?.task;
      if (!Number.isSafeInteger(task) || task < 1) continue;
      if (payload.status === 'started') { done.delete(task); started.add(task); }
      if (payload.status === 'done') { started.delete(task); done.add(task); }
    }
    return { done: [...done].sort((a, b) => a - b), started: [...started].sort((a, b) => a - b), ended, ...(reason === undefined ? {} : { reason }) };
  }

  close(): void {
    this.db.close();
  }
}
