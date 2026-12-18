// UI-free session logic shared by the full-screen chat (tui.ts) and line mode (cli.ts). Returns plain data; never writes to the terminal.
import { readFileSync } from 'node:fs';
import { anthropic } from './anthropic.ts';
import type { SavedPlan } from './autopilot.ts';
import type { Config } from './config.ts';
import type { Store } from './db.ts';
import { openai } from './openai.ts';
import { HttpProvider, ScriptedProvider, type Wire } from './provider.ts';
import { reviewApproval } from './loop.ts';
import { resolveKey } from './secrets.ts';
import { T, type Mode } from './text.ts';
import { RESEARCH_ALWAYS_ASK, approvalKey, approvalLabel, executable, needsStorageConfirmation, runProcess, writesConfig, type Approval } from './tools.ts';
import { searchTargets } from './web-search.ts';
import type { Provider } from './types.ts';

export const WIRES: Record<string, Wire> = { openai, anthropic };

export type ProviderChoice = { id: string; provider: Provider; config: Config };

// Every selectable provider: configured profiles (default first), or the default plus LM Studio.
// Keys resolve on each provider's first request; a key store failure goes to warn.
export function providerChoices(config: Config, initial: Provider, o: { cwd: string; warn: (text: string) => void }): ProviderChoice[] {
  const lazyKey = (name: string, fallback: string) => () => name ? resolveKey(name, { fallback, cwd: o.cwd, warn: o.warn }) : Promise.resolve(fallback);
  if (config.providers) return [{ id: config.default_provider ?? 'default', provider: initial, config },
    ...Object.entries(config.providers).filter(([id]) => id !== config.default_provider).map(([id, profile]) => {
      const next = { ...config, ...profile, default_provider: id };
      return { id, provider: new HttpProvider(profile.api === 'anthropic' ? anthropic : openai, next, lazyKey(profile.api_key_env, id === 'lmstudio' ? 'lm-studio' : '')), config: next };
    })];
  const local = { ...config, api: 'lmstudio', provider_name: config.lm_studio_provider_name.trim() || 'LM Studio', model: config.lm_studio_model, base_url: config.lm_studio_base_url };
  return [{ id: 'default', provider: initial, config }, { id: 'lmstudio', provider: new HttpProvider(openai, local, lazyKey('LM_STUDIO_API_KEY', 'lm-studio')), config: local }];
}

// What the front end shows before asking: a storage confirmation (2 choices) or a tool approval (3 choices).
export type ApprovalAsk = { kind: 'storage'; text: string } | { kind: 'tool'; label: string; args: string; review?: string };
export type Choose = (ask: ApprovalAsk, count: number, signal: AbortSignal, approval: boolean) => Promise<number | undefined>;

// One approval policy for both front ends. Owns the session grants; choose renders the prompt and returns the 1-based choice.
// No choose (no TTY) means 'unavailable'.
export function createApprover(o: { config: () => Config; mode: () => Mode; provider: () => Provider; choose?: Choose }) {
  const grants = new Set<string>();
  const approve = async (tool: string, args: Record<string, unknown>, prompt: string, signal: AbortSignal): Promise<Approval> => {
    if (!o.choose) return 'unavailable';
    if (signal.aborted) return 'rejected';
    if (needsStorageConfirmation(tool, args)) {
      return await o.choose({ kind: 'storage', text: T.memoryApproval(tool, args) }, 2, signal, false) === 1 && !signal.aborted ? 'allowed' : 'rejected';
    }
    const config = o.config();
    const key = approvalKey(tool, args);
    const researchScript = (o.mode() === 'Research' && RESEARCH_ALWAYS_ASK.has(tool)) || writesConfig(tool, args);
    if (!researchScript && grants.has(key)) return 'allowed';
    const review = config.approval === 'smart' ? await reviewApproval(o.provider(), prompt, tool, args, signal) : undefined;
    if (signal.aborted) return 'rejected';
    const label = tool === 'web_search' ? searchTargets(config) : approvalLabel(config, tool);
    const choice = await o.choose({ kind: 'tool', label, args: JSON.stringify(args, null, 2), review }, 3, signal, true);
    if (signal.aborted) return 'rejected';
    if (choice === 2 && !researchScript) grants.add(key);
    return choice === 1 || choice === 2 ? 'allowed' : 'rejected';
  };
  return { approve, clearGrants: () => grants.clear() };
}

export const GIT_TIMEOUT_MS = 5_000;
const GIT_DIFF = ['--numstat', '-z', '--no-relative', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all'];
const gitOid = (text?: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(text ?? '') ? text : undefined;
export function gitTotals(stats: string) {
  let added = 0, deleted = 0;
  for (const entry of stats.split('\0')) {
    const m = /^(\d+)\t(\d+)\t/.exec(entry); // Binary files print -\t-.
    if (m) { added += Number(m[1]); deleted += Number(m[2]); }
  }
  return { added, deleted };
}
// stopped: no new Git call starts once true. Running children are never killed on teardown: the caller awaits them
// (aborting execFile on Windows raced workspace removal with EPERM). signal is for user cancel only.
type GitOpts = { config: Config; signal?: AbortSignal; stopped?: () => boolean };
export const hasGit = () => { try { executable('git'); return true; } catch { return false; } };
function gitRunner(cwd: string, o: GitOpts) {
  let git: string;
  try { git = executable('git'); } catch { return; }
  return async (args: string[], input?: string) => {
    if (o.stopped?.() || o.signal?.aborted) return;
    let stdout = '';
    // Fail closed on older Git without --no-lazy-fetch; never fall back to a fetch-capable invocation.
    const result = await runProcess(git, ['--no-pager', '--no-optional-locks', '--no-lazy-fetch', '--no-replace-objects', '-c', 'core.fsmonitor=false', ...args], false,
      { cwd, config: { ...o.config, shell_timeout_ms: Math.min(o.config.shell_timeout_ms, GIT_TIMEOUT_MS) }, signal: o.signal }, input, (text) => { stdout = text; }, true);
    if (!result.is_error) return stdout;
  };
}

export type GitStatus = { branch?: string; staged?: { added: number; deleted: number }; ahead?: string; behind?: string };
// Sidebar sample. undefined: Git missing, stopped, or HEAD moved during the sample (keep the previous one). No branch: not a repository.
export async function gitStatus(cwd: string, o: GitOpts): Promise<GitStatus | undefined> {
  const run = gitRunner(cwd, o);
  if (!run) return;
  const [ref, head] = await Promise.all([
    run(['symbolic-ref', '--quiet', 'HEAD']),
    run(['rev-parse', '--verify', '--quiet', 'HEAD']).then((s) => gitOid(s?.trim())),
  ]);
  const branch = ref?.trim().replace(/^refs\/heads\//, '') || head?.slice(0, 12);
  if (!branch) return o.stopped?.() ? undefined : {};
  // Read attributes from a tree, not the worktree (even --cached reads worktree attributes by default).
  const attrs = head ?? gitOid((await run(['hash-object', '-t', 'tree', '--stdin'], ''))?.trim());
  const [stats, counts] = await Promise.all([
    attrs ? run([`--attr-source=${attrs}`, 'diff', '--cached', ...GIT_DIFF, attrs, '--']) : undefined,
    ref && head ? run(['rev-list', '--left-right', '--count', `${head}...@{upstream}`, '--']) : undefined,
  ]);
  // A commit can update the index between queries. Discard samples taken across a HEAD change.
  const currentHead = gitOid((await run(['rev-parse', '--verify', '--quiet', 'HEAD']))?.trim());
  if (head !== currentHead || o.stopped?.()) return;
  const tracking = /^(\d+)\t(\d+)$/.exec(counts?.trim() ?? '');
  return { branch, staged: stats === undefined ? undefined : gitTotals(stats), ahead: tracking?.[1], behind: tracking?.[2] };
}

// /git snapshot: dirty worktree and tracked line totals against HEAD (or the empty tree). undefined: Git missing, failed, stopped, or cancelled.
export async function gitWorktree(cwd: string, o: GitOpts): Promise<{ dirty: boolean; tracked?: { added: number; deleted: number } } | undefined> {
  const run = gitRunner(cwd, o);
  if (!run) return;
  const status = await run(['status', '--porcelain=v2', '-z', '--no-renames', '--ignore-submodules=all', '--untracked-files=normal']);
  if (status === undefined || o.stopped?.() || o.signal?.aborted) return;
  const head = gitOid((await run(['rev-parse', '--verify', '--quiet', 'HEAD']))?.trim());
  const base = head ?? gitOid((await run(['hash-object', '-t', 'tree', '--stdin'], ''))?.trim());
  const stats = base ? await run(['diff', ...GIT_DIFF, base, '--']) : undefined;
  if (o.stopped?.() || o.signal?.aborted) return;
  return { dirty: status.split('\0').some((entry) => /^[1u?] /.test(entry)), tracked: stats === undefined ? undefined : gitTotals(stats) };
}

export type PlanProgress = ReturnType<Store['planProgress']>;
export type TaskState = 'done' | 'running' | 'failed' | 'pending';
// Sidebar plan status. Done in a matching run or saved as done in PLAN.json. 'doing' in the file means an earlier run
// started it and never finished.
// ponytail: a crash before the 'doing' write leaves no trace in PLAN.json, so a matching run's task stays running until the plan runs again.
export function planState(saved: SavedPlan, progress: PlanProgress) {
  const { plan } = saved;
  const done = new Set(progress?.done), started = new Set(progress?.started);
  const tasks = plan.tasks.map((task, i) => {
    const n = i + 1;
    const state: TaskState = done.has(n) || task.status === 'done' ? 'done' : started.has(n) ? (progress?.ended ? 'failed' : 'running')
      : task.status === 'doing' ? 'failed' : 'pending';
    return { n, goal: task.goal, state };
  });
  const outcome = progress?.ended ? (progress.reason === 'done' ? 'verified' as const : 'stopped' as const) : undefined;
  return { finished: tasks.filter((t) => t.state === 'done').length, total: tasks.length, outcome, tasks };
}

// The startup provider. Throws the user-facing message when unusable, unless allowUnavailable: then a stub that fails on request.
export function makeProvider(config: Config, o: { key: string; keyEnv: string; script?: string; allowUnavailable?: boolean }): Provider {
  if (o.script) return new ScriptedProvider(JSON.parse(readFileSync(o.script, 'utf8')));
  const unavailable = !config.base_url || (!config.model && !o.allowUnavailable) ? T.noConfig : o.keyEnv && !o.key ? T.noKey(o.keyEnv) : undefined;
  if (unavailable) {
    if (!o.allowUnavailable) throw new Error(unavailable);
    return {
      api: config.api, model: config.model ?? '',
      async complete() { throw new Error(unavailable); },
    };
  }
  return new HttpProvider(WIRES[config.api], config, o.key);
}
