import { createHash } from 'node:crypto';
import { redact } from './db.ts';
import { runTurn, type RunOpts, type TurnResult } from './loop.ts';
import { T, visible } from './text.ts';
import { execute, readPlanFile, writePlanFile } from './tools.ts';

export const TASK_STATUSES = ['todo', 'doing', 'done'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');

export type Plan = NonNullable<ReturnType<typeof parsePlan>>;
export type SavedPlan = { plan: Plan; sha256: string };

function parsePlan(text: string, { max_command_chars, max_file_bytes }: RunOpts['config']) {
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const nonempty = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
  const command = (v: unknown): v is string => nonempty(v) && v.length <= max_command_chars && !/[\x00-\x1f\x7f]/.test(v);
  if (Buffer.byteLength(text) > max_file_bytes) return;
  let plan: unknown;
  try { plan = JSON.parse(text); }
  catch { return; }
  if (!object(plan) || !nonempty(plan.brief) || !command(plan.final_check) || !Array.isArray(plan.tasks) || !plan.tasks.length) return;
  const tasks: { goal: string; acceptance: string; check: string; status?: TaskStatus }[] = [];
  for (const task of plan.tasks as unknown[]) {
    if (!object(task) || !nonempty(task.goal) || !nonempty(task.acceptance) || !command(task.check)) return;
    // Optional; absent means todo. Kept only when present so plans without it keep their exact shape.
    if (task.status !== undefined && !TASK_STATUSES.includes(task.status as TaskStatus)) return;
    tasks.push({ goal: task.goal, acceptance: task.acceptance, check: task.check, ...(task.status === undefined ? {} : { status: task.status as TaskStatus }) });
  }
  return { brief: plan.brief, tasks, final_check: plan.final_check };
}

// Read, hash, and validate PLAN.json once; callers run exactly this snapshot.
export async function loadSavedPlan(cwd: string, config: RunOpts['config'], signal: AbortSignal): Promise<SavedPlan> {
  const data = await readPlanFile(cwd, config.max_file_bytes, signal);
  const plan = parsePlan(new TextDecoder('utf-8', { fatal: true }).decode(data), config);
  if (!plan) throw new Error('PLAN.json is not a valid plan.');
  return { plan, sha256: sha256(data) };
}

/**
 * Writes task status back into PLAN.json, but only while the file still holds the bytes this run last saw:
 * an edit made during the run is never overwritten. Other fields keep their values; the file is re-serialized with 2-space indentation.
 */
function statusWriter(cwd: string, expected: string, limit: number) {
  let last = expected;
  let note: string | undefined;
  return {
    async set(index: number, status: TaskStatus) {
      if (note) return;
      try {
        const data = await readPlanFile(cwd, limit, AbortSignal.timeout(10_000));
        if (sha256(data) !== last) { note = 'not saved: PLAN.json changed during the run'; return; }
        const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
        if (raw.tasks[index].status === status) return;
        raw.tasks[index].status = status;
        const text = JSON.stringify(raw, null, 2) + '\n';
        writePlanFile(cwd, text);
        last = sha256(text);
      } catch { note = 'not saved: PLAN.json could not be updated'; }
    },
    /** Hash of the bytes Autopilot last wrote, if it wrote any. */
    written: () => last === expected ? undefined : last,
    note: () => note,
  };
}

export async function runAutopilot(o: RunOpts, idea?: string, saved?: { snapshot?: SavedPlan; sha256?: string }) {
  const { config, cwd, store, sessionId } = o;
  const deadline = AbortSignal.timeout(config.autopilot_timeout_ms);
  const signal = o.signal ? AbortSignal.any([o.signal, deadline]) : deadline;
  const emit = (type: 'autopilot/start' | 'autopilot/plan' | 'autopilot/task' | 'autopilot/check' | 'autopilot/end', payload: Record<string, unknown>) => {
    store.append(sessionId, type, payload);
    o.onEvent?.(type, payload);
  };
  const approve = async () => 'unavailable' as const;
  let steps = 0, completed_tasks = 0, total_tasks = 0;
  let text = '';
  let status: ReturnType<typeof statusWriter> | undefined; // set only for plans read from PLAN.json
  const stopped = () => o.signal?.aborted ? 'cancelled' : deadline.aborted ? 'timeout' : undefined;
  const end = (reason: string, detail = '') => {
    const result = { reason, detail, steps, text: T.autopilotFinalText(reason, detail, reason === 'done' ? text : ''), completed_tasks, total_tasks };
    // plan_sha256: the PLAN.json bytes left by this run's status writes, so the sidebar can find this run after reloading the file.
    const written = status?.written(), note = status?.note();
    emit('autopilot/end', { reason, detail, steps, completed_tasks, total_tasks, ...(written ? { plan_sha256: written } : {}), ...(note ? { plan_status: note } : {}) });
    return result;
  };
  const turn = async (mode: 'Research' | 'Build', prompt: string): Promise<TurnResult> => {
    if (stopped() || steps >= config.max_steps) return { reason: stopped() ?? 'max_steps', detail: '', steps: 0, text: '' };
    let blocker = '';
    const denied = new AbortController();
    const result = await runTurn({ ...o, mode, readOnlyResearch: mode === 'Research', approve, askUser: undefined, signal: AbortSignal.any([signal, denied.signal]),
      config: { ...config, max_steps: config.max_steps - steps },
      onEvent: (type, p) => {
        if (type === 'tool/result' && (p.name === 'ask_user' || ['unavailable', 'rejected'].includes(p.meta?.approval))) {
          blocker = p.name === 'ask_user' ? T.autopilotInput : T.autopilotApproval(p.name);
          denied.abort();
        }
        o.onEvent?.(type, p);
      },
    }, prompt);
    steps += result.steps;
    text = result.text;
    return blocker ? { ...result, reason: 'blocked', detail: blocker } : result;
  };
  const check = async (task: number | null, command: string) => {
    emit('autopilot/check', { task, command, status: 'started' });
    const result = await execute('run_checks', JSON.stringify({ operation: 'run', command }), { cwd, config, signal, approve });
    emit('autopilot/check', { task, command, status: result.is_error ? 'failed' : 'passed', ...result });
    return result;
  };

  emit('autopilot/start', { max_steps: config.max_steps, timeout_ms: config.autopilot_timeout_ms });
  let plan: ReturnType<typeof parsePlan>;
  let planSha256: string | undefined;
  if (idea === undefined) {
    try {
      const loaded = saved?.snapshot ?? await loadSavedPlan(cwd, config, signal);
      if (saved?.sha256 !== undefined && loaded.sha256 !== saved.sha256) return end('invalid_plan', T.autopilotHashMismatch);
      plan = loaded.plan;
      planSha256 = loaded.sha256;
      status = statusWriter(cwd, loaded.sha256, config.max_file_bytes);
    }
    catch (e) { return end(stopped() ?? 'invalid_plan', stopped() ? '' : `${T.autopilotSavedPlan} ${visible((e as Error).message)}`); }
  } else {
    const planning = await turn('Research', T.autopilotPlanner(idea));
    if (stopped() || planning.reason !== 'done') return end(stopped() ?? planning.reason, planning.detail);
    plan = parsePlan(planning.text.trimEnd().split('\n').slice(0, -1).join('\n'), config);
  }
  if (stopped()) return end(stopped()!);
  if (!plan) return end('invalid_plan', idea === undefined ? T.autopilotSavedPlan : T.autopilotInvalidPlan);
  total_tasks = plan.tasks.length;
  emit('autopilot/plan', { ...plan, ...(planSha256 ? { sha256: planSha256 } : {}) });
  if (plan.tasks.filter((t) => t.status !== 'done').length > config.max_steps - steps) return end('max_steps', T.autopilotFewSteps);

  for (const [i, { status: saved, ...task }] of plan.tasks.entries()) {
    const number = i + 1;
    if (saved === 'done') { // finished by an earlier run: bypassed, never rebuilt; the final check still covers it
      completed_tasks++;
      emit('autopilot/task', { task: number, status: 'done', goal: task.goal, skipped: true });
      continue;
    }
    emit('autopilot/task', { task: number, status: 'started', goal: task.goal });
    await status?.set(i, 'doing');
    const prompt = T.autopilotBuilder(plan.brief, number, total_tasks, task);
    // A builder turn cut off by the provider (after its own in-turn retries) gets one continuation turn before the task fails.
    const builder = async (p: string) => {
      const first = await turn('Build', p);
      if (stopped() || (first.reason !== 'provider_error' && first.reason !== 'length')) return first;
      emit('autopilot/task', { task: number, status: 'retry', goal: task.goal, reason: first.reason });
      return turn('Build', T.retryPrompt(first.reason));
    };
    const build = await builder(prompt);
    if (stopped() || build.reason !== 'done') return end(stopped() ?? build.reason, build.detail);
    let result = await check(number, task.check);
    // ponytail: one repair per failed check; raise only if real runs need more.
    if (!stopped() && result.is_error) {
      const repair = await builder(T.autopilotRepair(prompt, redact(result.content)));
      if (stopped() || repair.reason !== 'done') return end(stopped() ?? repair.reason, repair.detail);
      result = await check(number, task.check);
    }
    const stop = stopped();
    if (stop) return end(stop);
    if (result.is_error) return end('check_failed', T.autopilotCheckFailed(number));
    completed_tasks++;
    emit('autopilot/task', { task: number, status: 'done', goal: task.goal });
    await status?.set(i, 'done');
  }
  const final = await check(null, plan.final_check);
  const stop = stopped();
  return stop ? end(stop) : final.is_error ? end('check_failed', T.autopilotCheckFailed(null)) : end('done');
}
