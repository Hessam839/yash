import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { anthropic } from '../../src/anthropic.ts';
import { loadConfig } from '../../src/config.ts';
import { Store } from '../../src/db.ts';
import { runTurn, startSession } from '../../src/loop.ts';
import { sessionMetrics } from '../../src/metrics.ts';
import { openai } from '../../src/openai.ts';
import { HttpProvider } from '../../src/provider.ts';

const key = process.env.YASH_API_KEY;
assert(key, 'Set YASH_API_KEY in the process environment');
const base = loadConfig(process.argv[2] ?? 'yash.config.json');
const tasks = [
  { name: 'area', before: 'n * n', after: 'n ** 2', expected: 9 },
  { name: 'offset', before: 'n + 0', after: 'n + 2', expected: 5 },
  { name: 'label', before: "'old-' + n", after: "'new-' + n", expected: 'new-3' },
];

async function measure(wire: typeof openai, task: typeof tasks[number]) {
  const cwd = mkdtempSync(join(tmpdir(), 'yash-long-'));
  const store = new Store(':memory:');
  try {
    const config = { ...base, api: wire.api, max_steps: 40, request_timeout_ms: 60_000, max_tokens: 4096, approval: 'ask' as const };
    const http = new HttpProvider(wire, config, key!);
    // Never expose shell execution to the live model. Approval also validates every edit.
    const provider = { api: wire.api, model: http.model, complete: (...[messages, tools, delta, signal]: Parameters<HttpProvider['complete']>) =>
      http.complete(messages, tools.filter(({ name }) => ['file_system', 'load_capabilities'].includes(name)), delta, signal) };
    const names = Array.from({ length: 10 }, (_, i) => `${task.name}-${i + 1}.mjs`);
    for (const name of names) writeFileSync(join(cwd, name), `export default (n) => ${task.before};\n`);
    const prompt = `Refactor a ten-module JavaScript fixture. First call load_capabilities for edit_file. Files in order: ${names.join(', ')}. For each file, call file_system with operation read_file, edit_file, then read_file again to verify. Replace exactly ${JSON.stringify(task.before)} with ${JSON.stringify(task.after)}. Benchmark requires EXACTLY ONE tool call per reply: do not parallelize or batch calls. This means 31 consecutive tool replies. Do not write tests or run commands; an external test will import every module with input 3. After the final verification, finish with STATUS: DONE.`;
    const sid = startSession(store, provider.model, cwd);
    const started = Date.now();
    const turn = await runTurn({ cwd, store, provider, sessionId: sid, config, signal: AbortSignal.timeout(480_000),
      approve: async (name, args) => name === 'file_system' && args.operation === 'edit_file' && typeof args.path === 'string' && names.includes(args.path)
        && args.old_text === task.before && args.new_text === task.after ? 'allowed' : 'rejected',
    }, prompt);
    const files_correct = names.every((name) => readFileSync(join(cwd, name), 'utf8') === `export default (n) => ${task.after};\n`);
    const check = files_correct && spawnSync(process.execPath, ['--input-type=module', '-e',
      `import assert from 'node:assert/strict'; for (const name of ${JSON.stringify(names)}) assert.equal((await import('./' + name)).default(3), ${JSON.stringify(task.expected)});`],
    { cwd, timeout: 5000 }).status === 0;
    const events = store.events(sid);
    const usage = events.filter((e) => e.type === 'assistant/message' || e.type === 'assistant/attempt')
      .map((e) => e.payload.usage?.prompt_tokens).filter((n): n is number => typeof n === 'number');
    const requests = events.filter((e) => e.type === 'request/header').map((e) => e.payload.request_chars as number);
    const metrics = sessionMetrics(store, sid) as Record<string, unknown>;
    return { api: wire.api, model: provider.model, task: task.name, session_id: sid, reason: turn.reason,
      steps: turn.steps, wall_ms: Date.now() - started, max_prompt_tokens: usage.length ? Math.max(...usage) : null,
      prompt_tokens_by_step: usage, request_chars_by_step: requests, max_request_chars: metrics.max_request_chars,
      usage_missing: metrics.usage_missing, tool_errors: metrics.tool_errors, verification_passed: check };
  } finally { store.close(); rmSync(cwd, { force: true, recursive: true }); }
}

const results = await Promise.all([openai, anthropic].flatMap((wire) => tasks.map((task) => measure(wire, task))));
console.log(JSON.stringify({ source: 'live-gateway', generated_at: new Date().toISOString(), node: process.version, results }, null, 2));
if (results.some((r) => r.reason !== 'done' || r.steps <= 25 || !r.verification_passed || r.max_prompt_tokens === null)) process.exitCode = 2;
