import type { Store } from './db.ts';

// No metrics table: every number is derived from the event log, so logs and metrics cannot disagree.
const j = (path: string) => `json_extract(payload, '$.${path}')`;
const MODEL = `type IN ('assistant/message', 'assistant/attempt')`;

export function sessionMetrics(store: Store, sessionId: string) {
  const totals = store.db.prepare(`SELECT
      COUNT(*) FILTER (WHERE type = 'turn/start') AS turns,
      COUNT(*) FILTER (WHERE type = 'request/header') AS steps,
      COUNT(*) FILTER (WHERE type = 'tool/call') AS tool_calls,
      COUNT(*) FILTER (WHERE type = 'tool/result' AND ${j('is_error')} = 1) AS tool_errors,
      COUNT(*) FILTER (WHERE type = 'tool/result' AND ${j('meta.approval')} IN ('rejected', 'unavailable')) AS approvals_denied,
      COUNT(*) FILTER (WHERE type = 'tool/result' AND ${j('meta.unknown')} = 1) AS unknown_effects,
      COUNT(*) FILTER (WHERE type = 'assistant/attempt') AS discarded_replies,
      COALESCE(SUM(${j('usage.prompt_tokens')}) FILTER (WHERE ${MODEL}), 0) AS prompt_tokens,
      COALESCE(SUM(${j('usage.completion_tokens')}) FILTER (WHERE ${MODEL}), 0) AS completion_tokens,
      SUM(${j('usage.cache_read_tokens')}) FILTER (WHERE ${MODEL}) AS cache_read_tokens,
      SUM(${j('usage.cache_write_tokens')}) FILTER (WHERE ${MODEL}) AS cache_write_tokens,
      COUNT(*) FILTER (WHERE ${MODEL} AND ${j('usage')} IS NULL) AS usage_missing,
      COALESCE(SUM(${j('attempts')} - 1) FILTER (WHERE ${MODEL}), 0) AS retries,
      COALESCE(MAX(${j('request_chars')}) FILTER (WHERE type = 'request/header'), 0) AS max_request_chars,
      COALESCE(SUM(${j('duration_ms')}) FILTER (WHERE ${MODEL}), 0) AS model_ms,
      COALESCE(SUM(${j('duration_ms')}) FILTER (WHERE type = 'tool/result'), 0) AS tool_ms,
      COALESCE(SUM(${j('duration_ms')}) FILTER (WHERE type = 'turn/end'), 0) AS turn_ms,
      AVG(${j('ttft_ms')}) FILTER (WHERE ${MODEL}) AS avg_ttft_ms
    FROM events WHERE session_id = ?`).get(sessionId) as Record<string, number | null>;
  const reasons = store.db.prepare(`SELECT ${j('reason')} AS reason, COUNT(*) AS n FROM events
    WHERE session_id = ? AND type = 'turn/end' GROUP BY 1`).all(sessionId) as { reason: string; n: number }[];
  const tools = store.db.prepare(`SELECT ${j('name')} AS name, COUNT(*) AS calls, SUM(${j('is_error')}) AS errors, SUM(${j('duration_ms')}) AS ms
    FROM events WHERE session_id = ? AND type = 'tool/result' GROUP BY 1 ORDER BY 1`).all(sessionId);
  return { session_id: sessionId, ...totals, end_reasons: Object.fromEntries(reasons.map((r) => [r.reason, r.n])), tools: tools.map((t) => ({ ...t })) }; // plain objects: SQLite rows have a null prototype
}
