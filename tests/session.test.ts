import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULTS, type Config } from '../src/config.ts';
import { T } from '../src/text.ts';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApprover, gitStatus, gitTotals, gitWorktree, hasGit, makeProvider, planState, providerChoices, type ApprovalAsk } from '../src/session.ts';
import type { SavedPlan } from '../src/autopilot.ts';
import type { Mode } from '../src/text.ts';
import type { Provider } from '../src/types.ts';

const base = { ...DEFAULTS, base_url: 'http://127.0.0.1:9/v1', model: 'm' } as Config;
const initial: Provider = { api: 'openai', model: 'm', async complete() { throw new Error('unused'); } };
const opts = { cwd: process.cwd(), warn: () => {} };

test('providerChoices: without profiles gives default plus LM Studio', () => {
  const [def, local, ...rest] = providerChoices(base, initial, opts);
  assert.equal(rest.length, 0);
  assert.equal(def.id, 'default');
  assert.equal(def.provider, initial);
  assert.equal(def.config, base);
  assert.equal(local.id, 'lmstudio');
  assert.equal(local.config.base_url, DEFAULTS.lm_studio_base_url);
  assert.equal(local.config.provider_name, 'LM Studio');
  assert.equal(local.config.api, 'lmstudio');
});

test('providerChoices: configured profiles, default first', () => {
  const providers = {
    a: { provider_name: 'A', api: 'openai', base_url: 'http://127.0.0.1:9/v1', model: 'ma', api_key_env: 'A_KEY' },
    b: { provider_name: 'B', api: 'anthropic', base_url: 'http://127.0.0.1:9/v1', model: 'mb', api_key_env: 'B_KEY' },
  } as Config['providers'];
  const choices = providerChoices({ ...base, providers, default_provider: 'a' }, initial, opts);
  assert.deepEqual(choices.map((c) => c.id), ['a', 'b']);
  assert.equal(choices[0].provider, initial);
  assert.equal(choices[1].config.default_provider, 'b');
  assert.equal(choices[1].config.model, 'mb');
  assert.equal(choices[1].provider.api, 'anthropic');
});

test('providerChoices: key resolves on first request, not at construction', async () => {
  const seen: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  delete process.env.SESSION_TEST_KEY;
  try {
    const providers = { a: { provider_name: 'A', api: 'openai', base_url: url, model: 'm', api_key_env: 'SESSION_TEST_KEY' }, z: { provider_name: 'Z', api: 'openai', base_url: url, model: 'm', api_key_env: 'SESSION_TEST_KEY' } } as Config['providers'];
    const [, z] = providerChoices({ ...base, providers, default_provider: 'a' }, initial, opts);
    process.env.SESSION_TEST_KEY = 'late-key'; // set only after construction
    await z.provider.complete([{ role: 'user', content: 'hi' }], [], () => {}, AbortSignal.timeout(10_000)).catch(() => {});
    assert.equal(seen[0], 'Bearer late-key');
  } finally {
    delete process.env.SESSION_TEST_KEY;
    server.close();
  }
});

// An approver whose choose answers from a list and records each prompt.
function approverWith(answers: (number | undefined)[], o: { mode?: Mode; config?: Config; provider?: Provider } = {}) {
  const asks: { ask: ApprovalAsk; count: number; approval: boolean }[] = [];
  const approver = createApprover({ config: () => o.config ?? base, mode: () => o.mode ?? 'Build', provider: () => o.provider ?? initial,
    choose: async (ask, count, _signal, approval) => { asks.push({ ask, count, approval }); return answers.shift(); } });
  return { approver, asks };
}
const live = () => new AbortController().signal;
const shell = { command: 'echo hi' };

test('createApprover: choice 2 grants, later calls auto-allow; clearGrants prompts again', async () => {
  const { approver, asks } = approverWith([2, 3]);
  assert.equal(await approver.approve('run_shell', shell, 'p', live()), 'allowed');
  assert.equal(await approver.approve('run_shell', shell, 'p', live()), 'allowed');
  assert.equal(asks.length, 1);
  assert.deepEqual(asks[0].ask, { kind: 'tool', label: asks[0].ask.kind === 'tool' ? asks[0].ask.label : '', args: JSON.stringify(shell, null, 2), review: undefined });
  assert.equal(asks[0].count, 3);
  assert.equal(asks[0].approval, true);
  approver.clearGrants();
  assert.equal(await approver.approve('run_shell', shell, 'p', live()), 'rejected');
  assert.equal(asks.length, 2);
});

test('createApprover: choice 1 allows once, other answers reject', async () => {
  const { approver, asks } = approverWith([1, undefined, 3]);
  assert.equal(await approver.approve('run_shell', shell, 'p', live()), 'allowed');
  assert.equal(await approver.approve('run_shell', shell, 'p', live()), 'rejected');
  assert.equal(await approver.approve('run_shell', shell, 'p', live()), 'rejected');
  assert.equal(asks.length, 3);
});

test('createApprover: Research scripts prompt every time, even after choice 2', async () => {
  const { approver, asks } = approverWith([2, 2], { mode: 'Research' });
  assert.equal(await approver.approve('run_shell', shell, 'p', live()), 'allowed');
  assert.equal(await approver.approve('run_shell', shell, 'p', live()), 'allowed');
  assert.equal(asks.length, 2);
});

test('createApprover: storage confirmation uses a 2-choice prompt and is never granted', async () => {
  const args = { scope: 'project', note: 'x' };
  const { approver, asks } = approverWith([1, 2]);
  assert.equal(await approver.approve('update_memory', args, 'p', live()), 'allowed');
  assert.equal(await approver.approve('update_memory', args, 'p', live()), 'rejected');
  assert.equal(asks.length, 2);
  assert.equal(asks[0].ask.kind, 'storage');
  assert.equal(asks[0].count, 2);
  assert.equal(asks[0].approval, false);
});

test('createApprover: aborted signal rejects without prompting; abort during the prompt rejects', async () => {
  const { approver, asks } = approverWith([1]);
  const done = new AbortController();
  done.abort();
  assert.equal(await approver.approve('run_shell', shell, 'p', done.signal), 'rejected');
  assert.equal(asks.length, 0);
  const later = new AbortController();
  let prompts = 0;
  const racing = createApprover({ config: () => base, mode: () => 'Build', provider: () => initial, choose: async () => { prompts++; later.abort(); return 2; } });
  assert.equal(await racing.approve('run_shell', shell, 'p', later.signal), 'rejected');
  await racing.approve('run_shell', shell, 'p', live());
  assert.equal(prompts, 2); // the aborted choice 2 granted nothing, so the next call prompts again
});

test('createApprover: smart mode passes the review text to choose', async () => {
  const reviewer: Provider = { api: 'openai', model: 'm', async complete() {
    return { content: 'APPROVE: harmless echo', tool_calls: [], finish_reason: 'stop' } as never;
  } };
  const { approver, asks } = approverWith([1], { config: { ...base, approval: 'smart' }, provider: reviewer });
  assert.equal(await approver.approve('run_shell', shell, 'p', live()), 'allowed');
  assert.equal(asks[0].ask.kind === 'tool' && asks[0].ask.review, T.reviewVerdict('APPROVE', 'harmless echo'));
});

test('createApprover: no choose gives unavailable', async () => {
  const approver = createApprover({ config: () => base, mode: () => 'Build', provider: () => initial });
  assert.equal(await approver.approve('run_shell', shell, 'p', live()), 'unavailable');
  assert.equal(await approver.approve('update_memory', { scope: 'project', note: 'x' }, 'p', live()), 'unavailable');
});

test('gitTotals: sums numstat entries and skips binary -\\t- lines', () => {
  assert.deepEqual(gitTotals(''), { added: 0, deleted: 0 });
  assert.deepEqual(gitTotals('3\t1\ta.ts\x00-\t-\timg.png\x0010\t0\tb.md\x00'), { added: 13, deleted: 1 });
});

test('gitStatus and gitWorktree: temp repo with one modified file', { skip: !hasGit() && 'git not on PATH' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yash-session-git-'));
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  try {
    git('init', '-q', '-b', 'main');
    writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n');
    git('add', 'a.txt');
    git('commit', '-q', '-m', 'init');
    writeFileSync(join(dir, 'a.txt'), 'one\nTWO\nthree\n'); // 2 added, 1 deleted
    const clean = await gitWorktree(dir, { config: base });
    assert.deepEqual(clean, { dirty: true, tracked: { added: 2, deleted: 1 } });
    assert.deepEqual(await gitStatus(dir, { config: base }), { branch: 'main', staged: { added: 0, deleted: 0 }, ahead: undefined, behind: undefined });
    git('add', 'a.txt');
    assert.deepEqual((await gitStatus(dir, { config: base }))?.staged, { added: 2, deleted: 1 });
    assert.equal(await gitStatus(dir, { config: base, stopped: () => true }), undefined); // stopped: no Git call starts
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gitStatus: outside a repository gives no branch', { skip: !hasGit() && 'git not on PATH' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yash-session-nogit-'));
  try {
    assert.deepEqual(await gitStatus(dir, { config: base }), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('planState: task states and run outcome', () => {
  const task = (goal: string, status?: 'todo' | 'doing' | 'done') => ({ goal, acceptance: 'a', check: 'c', ...(status ? { status } : {}) });
  const saved = { sha256: 'h', plan: { brief: 'b', tasks: [task('one'), task('two', 'done'), task('three'), task('four', 'doing'), task('five')] } } as unknown as SavedPlan;
  const states = (p: Parameters<typeof planState>[1]) => planState(saved, p).tasks.map((t) => t.state);

  // No matching run: only file status counts.
  assert.deepEqual(planState(saved, undefined), { finished: 1, total: 5, outcome: undefined, tasks: [
    { n: 1, goal: 'one', state: 'pending' }, { n: 2, goal: 'two', state: 'done' }, { n: 3, goal: 'three', state: 'pending' },
    { n: 4, goal: 'four', state: 'failed' }, { n: 5, goal: 'five', state: 'pending' }] });
  // Running: done in the run, started and not ended.
  assert.deepEqual(states({ done: [1], started: [3], ended: false }), ['done', 'done', 'running', 'failed', 'pending']);
  // A file 'doing' task that the current run restarted is running, not failed.
  assert.deepEqual(states({ done: [], started: [4], ended: false }), ['pending', 'done', 'pending', 'running', 'pending']);
  // Ended: a started, unfinished task failed; the outcome is stopped unless the reason is done.
  const stopped = planState(saved, { done: [1], started: [3], ended: true, reason: 'check_failed' });
  assert.deepEqual(stopped.tasks.map((t) => t.state), ['done', 'done', 'failed', 'failed', 'pending']);
  assert.equal(stopped.outcome, 'stopped');
  assert.equal(stopped.finished, 2);
  const verified = planState(saved, { done: [1, 3, 4, 5], started: [], ended: true, reason: 'done' });
  assert.equal(verified.outcome, 'verified');
  assert.equal(verified.finished, 5);
});

test('layering: front ends, layout, and session logic stay separate', () => {
  const dir = join(import.meta.dirname, '..', 'src');
  const imports = new Map<string, string[]>();
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
    const source = readFileSync(join(dir, file), 'utf8');
    // static imports, re-exports, and dynamic import() of sibling modules
    const found = [...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]\.\/([^'"]+)['"]/g)].map((m) => m[1]);
    imports.set(file, found);
    if (file === 'session.ts') assert.doesNotMatch(source, /process\s*\.\s*(stdout|stderr)/, 'session.ts writes to the terminal');
  }
  assert.ok(imports.has('session.ts') && imports.has('screen.ts') && imports.has('tui.ts'));
  for (const [file, found] of imports) {
    if (file !== 'cli.ts') assert.ok(!found.includes('tui.ts'), `${file} imports tui.ts`);
    if (file !== 'tui.ts') assert.ok(!found.includes('screen.ts'), `${file} imports screen.ts`);
  }
  assert.deepEqual([...new Set(imports.get('screen.ts'))], ['text.ts'], 'screen.ts imports only text.ts');
  // chart.ts is a pure renderer: no node: modules, no packages, only text.ts.
  const chart = readFileSync(join(dir, 'chart.ts'), 'utf8');
  assert.deepEqual([...chart.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]), ['./text.ts'], 'chart.ts imports only text.ts');
  assert.doesNotMatch(chart, /\bprocess\b|\brequire\s*\(/, 'chart.ts does no I/O');
});

test('makeProvider: same errors as before, stub when allowUnavailable', async () => {
  assert.throws(() => makeProvider({ ...base, base_url: '' }, { key: 'k', keyEnv: 'K' }), { message: T.noConfig });
  assert.throws(() => makeProvider({ ...base, model: '' }, { key: 'k', keyEnv: 'K' }), { message: T.noConfig });
  assert.throws(() => makeProvider(base, { key: '', keyEnv: 'K' }), { message: T.noKey('K') });
  assert.equal(makeProvider(base, { key: '', keyEnv: '' }).model, 'm'); // no key needed
  const stub = makeProvider(base, { key: '', keyEnv: 'K', allowUnavailable: true });
  await assert.rejects(stub.complete([], [], () => {}), { message: T.noKey('K') });
  const noModel = makeProvider({ ...base, model: '' }, { key: 'k', keyEnv: 'K', allowUnavailable: true });
  assert.equal(noModel.model, ''); // a missing model is allowed when unavailable is allowed
  await assert.rejects(makeProvider({ ...base, base_url: '' }, { key: 'k', keyEnv: 'K', allowUnavailable: true }).complete([], [], () => {}), { message: T.noConfig });
});
