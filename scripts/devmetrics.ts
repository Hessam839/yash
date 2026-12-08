// Development-process metrics for this repository, copied out of the Hermes session store.
// Only sizes, counts, timestamps and token totals are exported: message text never leaves Hermes.
//   node scripts/devmetrics.ts sync [label]                 sync sessions, usage and messages of this repo, and append a
//                                                          totals snapshot (run it at every gate, with the gate as label)
//   node scripts/devmetrics.ts run <label> -- <cmd> [args]  run a command (no shell) and record its result
// Needs Node >= 24.2 (import.meta.main).
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = join(import.meta.dirname, '..');
type Row = Record<string, any>;
const iso = (t: unknown) => (typeof t === 'number' ? new Date(t * 1000).toISOString() : (t ?? null));

// Merge, never overwrite: Hermes can prune old sessions, and rows exported earlier must survive that.
function save(file: string, rows: Row[], key: (r: Row) => string): Row[] {
  const all = new Map<string, Row>();
  if (existsSync(file)) for (const line of readFileSync(file, 'utf8').split('\n')) if (line) { const r = JSON.parse(line); all.set(key(r), r); }
  for (const r of rows) all.set(key(r), r);
  const merged = [...all.keys()].sort().map((k) => all.get(k)!);
  writeFileSync(file + '.tmp', merged.map((r) => JSON.stringify(r)).join('\n') + '\n');
  renameSync(file + '.tmp', file); // a crash mid-write cannot truncate the data already collected
  return merged;
}

// Sessions started in this repository, plus every subagent session below them.
const TREE = `WITH RECURSIVE tree(id) AS (
    SELECT id FROM sessions WHERE ?1 IN (lower(replace(coalesce(cwd, ''), '\\', '/')), lower(replace(coalesce(git_repo_root, ''), '\\', '/')))
    UNION SELECT s.id FROM sessions s JOIN tree t ON s.parent_session_id = t.id)`;

export function exportMetrics(home: string, out: string, label: string | null = null): void {
  const db = new DatabaseSync(join(home, 'state.db'), { readOnly: true });
  const root = ROOT.toLowerCase().replaceAll('\\', '/');
  const sessions: Row[] = db.prepare(`${TREE} SELECT s.id, s.parent_session_id AS parent, s.source, s.model, s.billing_provider AS provider,
      s.started_at, s.ended_at, s.end_reason, s.api_call_count AS api_calls, s.tool_call_count AS tool_calls, s.message_count AS messages,
      (SELECT m.content FROM messages m WHERE m.session_id = s.id AND m.role = 'user' ORDER BY m.id LIMIT 1) AS first
    FROM sessions s JOIN tree t ON t.id = s.id`).all(root).map(({ first, ...s }: Row): Row => {
    // The manager puts "CARD=<id> KIND=<implement|review|fix>" in every delegation goal; nothing else of the text is kept.
    const tag = /\bCARD=(P\d+\.S\d+\.T\d+)(?:\s+KIND=(\w+))?/.exec(String(first ?? ''));
    return { ...s, started_at: iso(s.started_at), ended_at: iso(s.ended_at), card: tag?.[1] ?? null, kind: tag?.[2] ?? null };
  });
  // All token accounting lives here. Summed because one model can be billed through several endpoints.
  const usage: Row[] = db.prepare(`${TREE} SELECT u.session_id AS session, u.model, u.billing_provider AS provider,
      CASE coalesce(u.task, '') WHEN '' THEN 'main' ELSE u.task END AS task, sum(u.api_call_count) AS api_calls,
      sum(u.input_tokens) AS input_tokens, sum(u.output_tokens) AS output_tokens, sum(u.cache_read_tokens) AS cache_read_tokens,
      sum(u.cache_write_tokens) AS cache_write_tokens, sum(u.reasoning_tokens) AS reasoning_tokens, min(u.first_seen) AS first_seen, max(u.last_seen) AS last_seen
    FROM session_model_usage u JOIN tree t ON t.id = u.session_id GROUP BY 1, 2, 3, 4`).all(root)
    .map((u: Row): Row => ({ ...u, first_seen: iso(u.first_seen), last_seen: iso(u.last_seen) }));
  const messages: Row[] = db.prepare(`${TREE} SELECT m.session_id AS session, m.id, m.timestamp AS ts, m.role, m.tool_name AS tool, m.finish_reason AS finish,
      length(coalesce(m.content, '')) AS chars, length(coalesce(m.tool_calls, '')) AS call_chars,
      max(length(coalesce(m.reasoning, '')), length(coalesce(m.reasoning_content, ''))) AS reasoning_chars
    FROM messages m JOIN tree t ON t.id = m.session_id`).all(root).map((m: Row): Row => ({ ...m, ts: iso(m.ts) }));
  db.close();

  mkdirSync(out, { recursive: true });
  const kept = {
    sessions: save(join(out, 'sessions.jsonl'), sessions, (r) => r.id),
    usage: save(join(out, 'usage.jsonl'), usage, (r) => [r.session, r.model, r.provider, r.task].join('|')),
    messages: save(join(out, 'messages.jsonl'), messages, (r) => `${r.session}|${String(r.id).padStart(12, '0')}`),
  };
  const totals: Record<string, Row> = {};
  for (const u of kept.usage) {
    const t = (totals[`${u.model} / ${u.task}`] ??= { api_calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0 });
    for (const k of Object.keys(t)) t[k] += u[k] ?? 0;
  }
  // Hermes keeps running totals only, so each sync appends a snapshot: the difference of two snapshots is the cost of the work between them.
  appendFileSync(join(out, 'snapshots.jsonl'), JSON.stringify({ ts: new Date().toISOString(), label, sessions: kept.sessions.length, messages: kept.messages.length,
    reasoning_chars: kept.messages.reduce((n, m) => n + m.reasoning_chars, 0), totals }) + '\n');
  console.table(totals);
}

// Gate results are measured here, never typed in by an agent.
export function run(label: string, argv: string[], out: string): number {
  const started = Date.now();
  const r = spawnSync(argv[0], argv.slice(1), { cwd: ROOT, encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'], maxBuffer: 64 * 1024 * 1024 });
  process.stdout.write(r.stdout ?? '');
  if (r.error) console.error(String(r.error));
  const count = (name: string) => { const m = new RegExp(`^(?:ℹ|#) ${name} (\\d+)`, 'm').exec(r.stdout ?? ''); return m ? Number(m[1]) : null; };
  mkdirSync(out, { recursive: true });
  appendFileSync(join(out, 'runs.jsonl'), JSON.stringify({ ts: new Date(started).toISOString(), label, command: argv.join(' '), exit_code: r.status,
    duration_ms: Date.now() - started, tests: count('tests'), pass: count('pass'), fail: count('fail'), error: r.error?.message ?? null }) + '\n');
  return r.status ?? 1;
}

if (import.meta.main) {
  const [command, label, dashes, ...argv] = process.argv.slice(2);
  const out = join(ROOT, 'devmetrics');
  if (command === 'run' && label && dashes === '--' && argv.length) process.exitCode = run(label, argv, out);
  else if (command === 'sync' && dashes === undefined) {
    const home = process.env.HERMES_HOME;
    if (!home || !existsSync(join(home, 'state.db'))) throw new Error('HERMES_HOME is not set or has no state.db');
    exportMetrics(home, out, label ?? null);
  } else {
    console.error('usage: node scripts/devmetrics.ts sync [label] | node scripts/devmetrics.ts run <label> -- <command> [args...]');
    process.exitCode = 1;
  }
}
