// Full-screen chat (sketch C): alternate screen, raw keys, side panel with live metrics. Used only when both ends are a TTY;
// pipes and --json keep the line mode in src/cli.ts, so agents and scripts never see escape codes.
import { createApprover, gitStatus, gitWorktree, hasGit, planState, providerChoices, type TaskState } from './session.ts';
import { isApprovalMode, REASONING_EFFORTS } from './config.ts';
import { CHAT_COMMANDS, handleChatCommand } from './chat-commands.ts';
import { loadSavedPlan, runAutopilot, type SavedPlan } from './autopilot.ts';
import type { EventType } from './db.ts';
import { runTurn, sessionCommand, type RunOpts } from './loop.ts';
import { sessionMetrics } from './metrics.ts';
import { bar, line as chartLine, markdownTableRows, tableRows, type RowKind } from './chart.ts';
import { COCKPIT_TABS, LAYOUTS, effectiveLayout, type CockpitTab } from './screen.ts';
import { bodyRows, chatRows, composerCursor, floatingRows, frame, mainWidth, planSidebar, MIN_COLS, MIN_ROWS, THEMES, WIDE_COLS, type Layout, type Theme, type Line, type Tone, type View } from './screen.ts';
import { APPROVAL_OPTIONS, METRIC_LABELS, MODES, PERSONAS, T, choicePrompt, questionLines, visible, type Mode } from './text.ts';
import type { Approval, AskUser } from './tools.ts';
import type { Attachment, ContextUsage, ModelInfo } from './types.ts';
import { attachmentCommand, attachmentLabel } from './attachments.ts';
import { endpointIdentity, userModelSettings, type Binding, type ModelSettings } from './model-settings.ts';

export type TermIn = {
  setRawMode(raw: boolean): unknown; setEncoding(enc: 'utf8'): unknown; resume(): unknown; pause(): unknown;
  on(event: 'data', f: (s: string) => void): unknown; off(event: 'data', f: (s: string) => void): unknown;
};
export type TermOut = {
  columns: number; rows: number; write(s: string): unknown;
  on(event: 'resize', f: () => void): unknown; off(event: 'resize', f: () => void): unknown;
};
export type TuiOpts = Omit<RunOpts, 'approve' | 'signal' | 'onDelta' | 'onEvent' | 'onContextUsage'> & { modelSettings?: ModelSettings };

const ACTIVITY_KEYS = ['turns', 'steps', 'tool_calls', 'tool_errors', 'approvals_denied'];
const TOKEN_KEYS = ['prompt_tokens', 'completion_tokens', 'cache_read_tokens', 'cache_write_tokens', 'usage_missing']; // cache rows only when reported
const COMMANDS = CHAT_COMMANDS.map((c) => c.name);
const commandLabel = (cmd: string) => cmd === '/model' ? 'Choose model' : CHAT_COMMANDS.find((c) => c.name === cmd)?.summary ?? '';
const GIT_REFRESH_MS = 5_000;
const PLAN_MARKS: Record<TaskState, [string, Line['tone']]> = { done: ['[x]', 'ok'], running: ['[>]', 'accent'], failed: ['[!]', 'error'], pending: ['[ ]', 'dim'] };

const FRAME_MS = 16; // at most ~60 redraws a second while a reply streams (Part79)
const short = (s: string) => { const v = s.replace(/\s+/g, ' '); return v.length > 100 ? v.slice(0, 100) + '…' : v; };
const ARROWS: Record<string, number> = { '\x1b[A': -1, '\x1bOA': -1, '\x1b[B': 1, '\x1bOB': 1 };
const SCROLL: Record<string, (page: number) => number> = {
  '\x1b[5~': (p) => -p, '\x1b[6~': (p) => p,
  '\x1b[H': () => -Infinity, '\x1b[1~': () => -Infinity, '\x1bOH': () => -Infinity,
  '\x1b[F': () => Infinity, '\x1b[4~': () => Infinity, '\x1bOF': () => Infinity,
};
const QUEUE = 'queue';
const ESCAPE = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|O.)?/; // one CSI or SS3 sequence, or a lone ESC
const ENHANCED_KEYS: Record<string, string> = {
  '\x1b[27u': '\x1b', '\x1b[13u': '\r', '\x1b[57414u': '\r',
  '\x1b[116;5u': '\x14', '\x1b[98;5u': '\x02', // Ctrl+T layout, Ctrl+B Zen panel
  '\x1b[112;5u': '\x10', '\x1b[99;5u': '\x03', '\x1b[100;5u': '\x04', '\x1b[121;5u': '\x19',
  '\x1b[93;5u': '\x1d', // Ctrl+] mode
  // Ctrl+Enter maps to a multi-character token no single typed key can produce, so Ctrl+G no longer queues.
  '\x1b[13;5u': QUEUE, '\x1b[57414;5u': QUEUE, '\x1b[27;5;13~': QUEUE,
  '\n': QUEUE, // Legacy Ctrl+Enter (including Windows Terminal) sends LF; Enter sends CR.
};

export function runTui(input: TermIn, output: TermOut, o: TuiOpts): Promise<void> {
  const chat: Line[] = [];
  let text = '';
  let caret = 0; // UTF-16 offset at a code-point boundary
  const prompts: string[] = [];
  type Queued = { prompt: string; attachment?: Attachment; mode: Mode };
  let mode = o.mode ?? 'Build';
  let turnMode: Mode | 'Autopilot' | undefined;
  const queues = new Map<string, Queued[]>();
  let queue: Queued[] = [];
  let attached: Attachment | undefined;
  let historyIndex: number | undefined;
  let draft = { text, caret };
  const recall = (step: number) => {
    const index = historyIndex ?? prompts.length;
    const next = Math.max(0, Math.min(prompts.length, index + step));
    if (next === index) return;
    if (historyIndex === undefined) draft = { text, caret };
    historyIndex = next === prompts.length ? undefined : next;
    if (historyIndex === undefined) ({ text, caret } = draft);
    else { text = prompts[next]; caret = text.length; }
  };
  let sessionId = o.sessionId;
  let hasTurn = false;
  let closed = false;
  let current: Line | null = null; // the assistant line that is streaming
  let pending: { count: number; approval: boolean; finish: (choice?: number) => void } | undefined;
  let choiceVisible = false;
  let busy = false;
  let step = 0;
  let commandIndex = 0;
  let commandStart = 0; // first visible command menu row
  const commandsOpen = () => !busy && /^\/[\w-]*$/.test(text);
  const matchingCommands = () => COMMANDS.filter((cmd) => cmd.startsWith(text.toLowerCase()));
  let config = o.config;
  let contextUsage: ContextUsage | undefined;
  let gitLines: Line[] = [];
  // PLAN.json as last read (or the running Autopilot snapshot) plus the newest run of those exact bytes.
  let planView: { saved: SavedPlan; progress?: ReturnType<typeof o.store.planProgress> } | undefined;
  let planReading = false, planAgain = false;
  // ponytail: cache for this TUI run; add explicit refresh if live catalog changes matter.
  const initial = o.provider;
  // Keys resolve on each provider's first request; a key store failure becomes one chat warning.
  const choices = providerChoices(config, initial, { cwd: o.cwd, warn: (text) => say({ text, tone: 'error' }) });
  let active = 0, selected = 0;
  let modelCatalog: ModelInfo[] | undefined;
  let catalogRequest: Promise<ModelInfo[]> | undefined;
  const catalogAbort = new AbortController();
  let startupModel: ModelInfo | undefined;
  const themes = Object.keys(THEMES) as Theme[];
  const savedTheme = o.store.theme();
  let theme: Theme = themes.find((name) => name === savedTheme) ?? 'Classic';
  const savedLayout = o.store.layout();
  let layout: Layout = LAYOUTS.find((name) => name === savedLayout) ?? 'Classic';
  let panel = false; // Zen floating sidebar (Ctrl+B)
  let cockpitTab: CockpitTab = 'Activity';
  // Cockpit data from live tool events only; nothing new is stored.
  const activity: Line[] = [];
  const running = new Map<string, Line>();
  const edits = new Map<string, Record<string, unknown>>();
  let diff: Line[] = [];
  // Restore the last confirmed provider/model/effort. Local data only: the saved context limits stand in for a catalog lookup.
  const settings = o.modelSettings ?? userModelSettings(o.cwd);
  const bindingOf = (c: typeof choices[number]): Binding => ({ provider: c.id, api: c.config.api, endpoint: endpointIdentity(c.config.base_url) });
  const savedChoice = settings.load(choices.map(bindingOf));
  let restored = false; // set only after selectModel succeeds; gates startup discovery
  if (savedChoice) {
    const i = choices.findIndex((c) => c.id === savedChoice.provider);
    try {
      if (i < 0) throw new Error('unknown provider');
      choices[i].provider.selectModel!(savedChoice.model, savedChoice.effort);
      active = selected = i;
      o.provider = choices[i].provider;
      config = { ...choices[i].config, approval: config.approval, model: savedChoice.model.id, reasoning_effort: savedChoice.effort };
      restored = true;
    } catch { /* missing profile or unusable model: keep configured defaults */ }
  }
  const savedPersona = o.store.persona();
  let persona = PERSONAS.find((name) => name === savedPersona) ?? PERSONAS[0];
  let picker: { index: number; themes?: boolean; layouts?: boolean; providers?: boolean; models?: ModelInfo[]; modelIndex?: number; error?: string; start?: number } | undefined;
  // Overlay-only redraw: valid while the base frame is unchanged (baseDirty false) and the picker geometry matches.
  let baseDirty = true;
  let overlay: { key: string; rows: string[] } | undefined;
  let controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let top: number | undefined; // first chat row shown while scrolled up; undefined follows the newest output

  // Assistant replies get Markdown tables boxed for display only; stored text, history, and line mode stay raw Markdown.
  // The reply being streamed (current) converts only tables that a later line has completed.
  const replies = new WeakSet<Line>();
  const shownCache = new WeakMap<Line, { key: string; lines: Line[] }>();
  // ponytail: one tone per row (accent header, dim rules and notes); per-cell colour needs styled spans in Line.
  const ROW_TONE: Record<RowKind | 'text', Tone> = { head: 'accent', rule: 'dim', note: 'dim', body: 'plain', text: 'plain' };
  const shown = (l: Line, cols: number): Line[] => {
    if (!replies.has(l) || !l.text.includes('|')) return [l];
    const w = mainWidth(cols, shownLayout()), done = l !== current, key = `${w}:${done}:${l.text}`;
    const hit = shownCache.get(l);
    if (hit?.key === key) return hit.lines;
    const body = l.text.startsWith(T.assistantEntry) ? l.text.slice(T.assistantEntry.length) : l.text;
    const rows = markdownTableRows(body, w, done);
    let lines: Line[] = [l];
    if (rows.some((r) => r.kind !== 'text')) {
      lines = rows.map((r) => ({ text: r.text, tone: r.kind === 'text' ? l.tone : ROW_TONE[r.kind] }));
      // A table on the first line starts below the prefix, so its box keeps the column.
      if (rows[0].kind !== 'text') lines.unshift({ text: T.assistantEntry.trimEnd(), tone: l.tone });
      else lines[0].text = T.assistantEntry + lines[0].text;
      if (l.role) lines[0].role = l.role;
    }
    shownCache.set(l, { key, lines });
    return lines;
  };
  const display = (cols: number) => chat.flatMap((l) => shown(l, cols));
  // visualize arguments by call ID: the TUI redraws a chart at the chat column width with per-row tones.
  // The stored result and the model's copy stay the tool's own render.
  // ponytail: drawn once when the result arrives; a later resize or layout change does not redraw it.
  const charts = new Map<string, Record<string, any>>();
  const chartLines = (p: any): Line[] => {
    const a = charts.get(p.call_id);
    charts.delete(p.call_id);
    if (!a) return [{ text: p.content, tone: 'plain' }];
    const column = mainWidth(output.columns, shownLayout());
    const opts = { title: a.title, width: Math.min(Number.isInteger(a.width) ? a.width : Infinity, column), height: a.height, style: a.style };
    try {
      if (a.kind === 'table') return tableRows(a.columns, a.rows, opts).map((r) => ({ text: r.text, tone: ROW_TONE[r.kind] }));
      const lines = (a.kind === 'bar' ? bar(a.labels, a.values, opts) : chartLine(a.series, opts)).map((text): Line => ({ text, tone: 'plain' }));
      if (a.title && lines.length) lines[0].tone = 'accent';
      return lines;
    } catch { return [{ text: p.content, tone: 'plain' }]; } // shown as stored
  };
  const lastTop = () => Math.max(0, chatRows(display(output.columns), output.columns, shownLayout()) - bodyRows(output.columns, output.rows, shownLayout()));
  const scroll = (rows: number) => {
    const last = lastTop();
    const next = Math.min(last, Math.max(0, (top ?? last) + rows));
    top = next >= last ? undefined : next; // back at the bottom: follow new output again
  };

  const contextLine = (): Line => {
    if (!contextUsage) return { text: T.contextNoEstimate, tone: 'dim' };
    const ratio = contextUsage.estimated / contextUsage.budget;
    const filled = Math.floor(Math.min(1, ratio) * 10);
    const percent = ratio > 1 ? '>100%' : `~${Math.round(ratio * 100)}%`;
    return { text: T.contextGauge('#'.repeat(filled) + '-'.repeat(10 - filled), percent), tone: ratio > 1 ? 'error' : 'plain' };
  };
  const side = (context: Line): Line[] => {
    const m = sessionMetrics(o.store, sessionId) as unknown as Record<string, number | null>;
    const metric = (k: string): Line => ({ text: `${k === 'steps' ? 'model requests' : METRIC_LABELS[k]}: ${m[k] ?? '—'}`, tone: k === 'tool_errors' && m[k] ? 'error' : 'plain' });
    return [{ text: 'SESSION', tone: 'accent' }, { text: o.store.session(sessionId)?.name ?? sessionId, tone: 'plain' }, ...gitLines, context,
      { text: T.approvalMode(config.approval), tone: 'plain' }, { text: '', tone: 'plain' },
      { text: 'ACTIVITY', tone: 'accent' }, ...ACTIVITY_KEYS.map(metric), { text: '', tone: 'plain' },
      { text: 'TOKENS', tone: 'accent' }, ...TOKEN_KEYS.filter((k) => !k.startsWith('cache_') || m[k] !== null).map(metric)];
  };
  const planStatus = () => { if (planView) planView.progress = o.store.planProgress(o.cwd, planView.saved.sha256); };
  const planLines = (): Line[] => {
    if (!planView) return [];
    const s = planState(planView.saved, planView.progress);
    return [{ text: `PLAN ${s.finished}/${s.total}${s.outcome ? ' ' + s.outcome : ''}`, tone: 'accent' },
      ...s.tasks.map(({ n, goal, state }): Line => ({ text: `${PLAN_MARKS[state][0]} ${n} ${goal}`, tone: PLAN_MARKS[state][1] }))];
  };
  // At most one read in flight; a request during a read runs once more afterwards. Failures hide the section.
  const refreshPlan = () => {
    // During a run the sidebar follows its snapshot and events; the file gains status writes that would hide the live run.
    if (closed || (busy && turnMode === 'Autopilot')) return;
    if (planReading) { planAgain = true; return; }
    planReading = true;
    loadSavedPlan(o.cwd, config, AbortSignal.timeout(10_000))
      .then((saved) => { planView = { saved }; planStatus(); }, () => { planView = undefined; })
      .finally(() => {
        planReading = false;
        draw();
        if (planAgain) { planAgain = false; refreshPlan(); }
      });
  };
  // The layout drawn now: the /layout picker previews its selection; Esc drops the preview.
  const shownLayout = (): Layout => picker?.layouts ? LAYOUTS[picker.index] : layout;
  const setLayout = (next: Layout) => {
    layout = next;
    try { o.store.setLayout(next); } catch { say({ text: T.layoutSaveFailed, tone: 'error' }); }
  };
  const cockpitShown = () => effectiveLayout(layout, output.columns) === 'Cockpit';
  // Activity: newest 200 tool lines from live events. Diff: the last successful edit's old and new text.
  const toolArgs = (raw: unknown): Record<string, unknown> => {
    if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
    try { const v = JSON.parse(String(raw)); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
  };
  const clock = () => new Date().toTimeString().slice(0, 8);
  const toolEvent = (type: string, p: any) => {
    if (type === 'tool/call') {
      const args = toolArgs(p.arguments);
      const target = [args.path, args.command, args.url, args.query, args.operation].find((v) => typeof v === 'string') as string | undefined;
      const line: Line = { text: `${clock()} … ${p.name}${target ? ' ' + short(target).slice(0, 40) : ''}`, tone: 'tool' };
      running.set(p.call_id, line);
      activity.push(line);
      if (activity.length > 200) activity.splice(0, activity.length - 200);
      const op = p.name === 'file_system' ? args.operation : p.name;
      if (op === 'edit_file' || op === 'apply_patch') edits.set(p.call_id, args);
    }
    if (type === 'tool/result') {
      const line = running.get(p.call_id);
      running.delete(p.call_id);
      if (line) {
        const ms = typeof p.duration_ms === 'number' ? p.duration_ms : undefined;
        const took = ms === undefined ? '' : ms < 1000 ? ` ${ms}ms` : ` ${(ms / 1000).toFixed(1)}s`;
        line.text = line.text.replace(' … ', p.is_error ? ' ✗ ' : ' ✓ ') + took;
        line.tone = p.is_error ? 'error' : 'ok';
      }
      const args = edits.get(p.call_id);
      edits.delete(p.call_id);
      if (args && !p.is_error) {
        let hunks: { old_text?: unknown; new_text?: unknown }[] = [args];
        if (typeof args.patch === 'string') { try { hunks = JSON.parse(args.patch); } catch { hunks = []; } }
        const lines = (s: unknown, mark: string) => typeof s === 'string' ? s.split(/\r?\n/).map((t): Line => ({ text: mark + t, tone: 'plain' })) : [];
        diff = [{ text: String(args.path ?? ''), tone: 'accent' }, ...(Array.isArray(hunks) ? hunks : []).flatMap((h) => [...lines(h?.old_text, '-'), ...lines(h?.new_text, '+')])];
      }
    }
  };
  const pickerRows = (rows: number): string[] => {
    if (!picker) return [];
    const { index, models } = picker;
    if (picker.modelIndex !== undefined) return [T.effortTitle, ...REASONING_EFFORTS.map((effort, i) => `${index === i ? '>' : ' '} ${effort || T.effortDefault}`)];
    if (picker.themes) {
      const count = Math.max(1, Math.min(themes.length, rows - 6));
      const start = Math.max(0, Math.min(index - Math.floor(count / 2), themes.length - count));
      return ['Themes | Enter apply | Esc back', ...themes.slice(start, start + count).map((name, i) => `${index === start + i ? '>' : ' '} ${theme === name ? '*' : ' '} ${name}`), `${index + 1} of ${themes.length}`];
    }
    if (picker.layouts) return [T.layoutTitle, ...LAYOUTS.map((name, i) => `${index === i ? '>' : ' '} ${layout === name ? '*' : ' '} ${name}`)];
    if (picker.providers) return ['Providers | Enter select | Esc cancel', ...choices.map((c, i) => (index === i ? '> ' : '  ') + (c.config.provider_name.trim() || c.provider.api))];
    if (!models) return [T.modelLoading, 'Esc cancel'];
    const count = Math.min(7, rows - 6, models.length);
    // The window stays put until the selection crosses an edge; centered only when first shown.
    let start = picker.start ?? index - Math.floor(count / 2);
    if (index < start) start = index;
    else if (index >= start + count) start = index - count + 1;
    start = picker.start = Math.max(0, Math.min(start, models.length - count));
    return [T.modelTitle, ...models.slice(start, start + count).map((m, i) =>
      `${start + i === index ? '>' : ' '} ${m.id === choices[selected].provider.model ? '*' : ' '} ${m.context || m.input ? ' ' : '?'} ${m.id}`),
      picker.error ?? T.modelPosition(index + 1, models.length)];
  };
  const commandRows = (rows: number): string[] => {
    const matches = matchingCommands();
    if (!matches.length) return [T.commandTitle, T.commandNoMatches];
    const count = Math.min(matches.length, rows - 6);
    // The window stays put until the selection crosses an edge, so a move rewrites only two rows.
    let start = commandStart;
    if (commandIndex < start) start = commandIndex;
    else if (commandIndex >= start + count) start = commandIndex - count + 1;
    start = commandStart = Math.max(0, Math.min(start, matches.length - count));
    return [T.commandTitle, ...matches.slice(start, start + count).map((cmd, i) =>
      (start + i === commandIndex ? '> ' : '  ') + cmd + '  ' + commandLabel(cmd))];
  };
  const paint = () => {
    timer = undefined;
    const { columns: cols, rows } = output;
    const fits = cols >= MIN_COLS && rows >= MIN_ROWS;
    const modelList = !!picker?.models && picker.modelIndex === undefined && !picker.themes && !picker.providers && fits;
    const menu = !picker && !pending && commandsOpen() && fits;
    const overlayKey = (count: number) => `${modelList ? 'models' : 'commands'}:${cols}x${rows}:${count}:${modelList ? picker!.models!.length : matchingCommands().length}:${theme}`;
    if ((modelList || menu) && !baseDirty && overlay) {
      const next = floatingRows(modelList ? pickerRows(rows) : commandRows(rows), cols, rows, theme);
      if (overlayKey(next.length) === overlay.key) {
        const changed = next.filter((row, i) => row !== overlay!.rows[i]);
        overlay.rows = next;
        // The command menu leaves the cursor in the composer, as a full paint does; the model list keeps it hidden.
        const at = composerCursor(shownLayout(), T.tuiPrompt + text, cols, rows, T.tuiPrompt.length + caret);
        const cursor = `\x1b[${at.row};${at.column}H\x1b[?25h`;
        if (changed.length) output.write('\x1b[?2026h' + (menu ? '\x1b[?25l' : '') + changed.join('') + (menu ? cursor : '') + '\x1b[?2026l');
        return;
      }
    }
    baseDirty = false;
    const shown = shownLayout();
    if (top !== undefined && top >= lastTop()) top = undefined; // a resize can make the whole chat fit
    const chatShown = display(cols);
    const below = top === undefined ? 0 : chatRows(chatShown, cols, shown) - top - bodyRows(cols, rows, shown);
    const context = contextLine();
    const provider = config.provider_name.trim() || o.provider.api;
    const effort = config.reasoning_effort || 'default';
    const divider = cols < WIDE_COLS ? ' · ' : '  ·  ';
    const head = [provider, o.provider.model, `Effort: ${effort}`, ...(busy && step ? [T.tuiStep(step, config.max_steps)] : []), o.cwd].join(divider);
    const view: View = { head,
      side: cols >= WIDE_COLS && planView ? planSidebar(side(context), planLines(), bodyRows(cols, rows, shown)) : side(context), summary: `${context.text}  ·  ${config.approval}`, chat: chatShown, top,
      hint: T.tuiPersona(persona) + T.tuiMode(turnMode ?? mode) + (pending ? pending.approval ? APPROVAL_OPTIONS[1] : '' : (attached ? attachmentLabel(attached) + ' | ' : '') + (queue.length ? T.tuiQueued(queue.length, !busy) : '') + (below > 0 ? T.tuiScrolled(below) : busy ? T.tuiBusyHint : T.tuiHint)),
      status: pending?.approval ? APPROVAL_OPTIONS[0] : contextUsage?.compaction === 'running' ? T.contextCompacting
        : contextUsage?.compaction === 'failed' ? T.contextCompactionFailed
        : contextUsage?.compaction === 'trimmed' ? T.contextTrimmed : busy ? T.tuiBusy : undefined,
      input: pending ? choicePrompt(pending.count) : T.tuiPrompt + text,
      inputCursor: pending ? undefined : T.tuiPrompt.length + caret, inputTone: pending ? 'ask' : 'plain',
      ctx: contextUsage ? Math.round(contextUsage.estimated / contextUsage.budget * 100) : undefined, panel,
      cockpit: { tab: cockpitTab, activity, diff, plan: planLines() } };
    const palette = picker?.themes ? themes[picker.index] : theme;
    const lines = frame(view, cols, rows, palette, shown);
    const box = picker ? pickerRows(rows) : commandsOpen() ? commandRows(rows) : undefined;
    const boxRows = box ? floatingRows(box, cols, rows, palette) : [];
    overlay = modelList || menu ? { key: overlayKey(boxRows.length), rows: boxRows } : undefined;
    // Synchronized output (DEC 2026): terminals that know it show the frame at once; the rest ignore the mode.
    const at = composerCursor(shown, view.input, cols, rows, view.inputCursor);
    const cursor = picker || cols < MIN_COLS || rows < MIN_ROWS ? '\x1b[?25l' : `\x1b[${at.row};${at.column}H\x1b[?25h`;
    output.write('\x1b[?2026h' + lines.map((l, i) => `\x1b[${i + 1};1H${l}`).join('') +
      boxRows.join('') + cursor + '\x1b[?2026l');
    choiceVisible = !!pending && cols >= MIN_COLS && rows >= MIN_ROWS;
  };
  const draw = () => { baseDirty = true; if (!closed) timer ??= setTimeout(paint, FRAME_MS); };
  const drawOverlay = () => { if (!closed) timer ??= setTimeout(paint, FRAME_MS); };
  const say = (line: Line) => { current = null; chat.push(line); draw(); };

  let gitPending: Promise<void> | undefined;
  let worktreePending: Promise<void> | undefined;
  const stopped = () => closed;
  const refreshGit = () => {
    if (closed || gitPending || worktreePending || output.columns < WIDE_COLS || output.rows < MIN_ROWS || !hasGit()) return;
    // ponytail: poll only on wide terminals; use filesystem notifications if polling cost matters.
    gitPending = (async () => {
      const git = await gitStatus(o.cwd, { config, stopped });
      if (!git) return;
      const next: Line[] = [];
      if (git.branch) {
        next.push({ text: T.tuiGitBranch(git.branch), tone: 'accent' });
        if (git.staged && (git.staged.added || git.staged.deleted)) next.push({ text: T.tuiGitLines('Staged', git.staged.added, git.staged.deleted), tone: 'plain' });
        if (git.ahead !== undefined && git.behind !== undefined) next.push({ text: T.tuiGitSync(git.ahead, git.behind), tone: 'plain' });
      }
      if (closed || next.map(line => line.text).join('\n') === gitLines.map(line => line.text).join('\n')) return;
      gitLines = next;
      draw();
    })().catch(() => { gitLines = []; draw(); }).finally(() => { gitPending = undefined; });
  };
  const resize = () => { draw(); refreshGit(); refreshPlan(); };

  const choose = (count: number, approval = false) => new Promise<number | undefined>((resolve) => {
    choiceVisible = false;
    pending = { count, approval, finish: (choice) => {
      pending = undefined;
      if (choice !== undefined) say({ text: `Selected ${choice}`, tone: 'ask' });
      resolve(choice);
    } };
  });
  const snapshotWorktree = async () => {
    top = undefined;
    if (mode !== 'Build' || config.approval === 'disable') return say({ text: T.tuiGitUnavailable, tone: 'error' });
    controller = new AbortController();
    if (!hasGit()) return say({ text: T.tuiGitFailed, tone: 'error' });
    busy = true;
    step = 0;
    try {
      say({ text: T.tuiGitConfirm, tone: 'ask' });
      if (await choose(2) !== 1 || closed || controller.signal.aborted) return;
      worktreePending = (async () => {
        const signal = controller.signal;
        const tree = await gitWorktree(o.cwd, { config, signal, stopped });
        if (closed || signal.aborted) return;
        if (!tree) return say({ text: T.tuiGitFailed, tone: 'error' });
        const label = tree.tracked ? `; ${T.tuiGitLines('Tracked', tree.tracked.added, tree.tracked.deleted)}` : '';
        say({ text: T.tuiGitSnapshot(tree.dirty, label), tone: 'ok' });
      })();
      await worktreePending;
    } catch {
      say({ text: T.tuiGitFailed, tone: 'error' });
    } finally {
      worktreePending = undefined;
      busy = false;
      applyStartupModel();
      draw();
      if (!controller.signal.aborted) pickUpQueued();
    }
  };
  const askUser: AskUser = (question, options) => {
    if (closed || controller.signal.aborted) return Promise.resolve(undefined);
    top = undefined;
    say({ text: questionLines(question, options).join('\n'), tone: 'ask' });
    return choose(options.length);
  };
  const approver = createApprover({ config: () => config, mode: () => mode, provider: () => o.provider, choose: async (ask, count, _signal, approval) => {
    if (closed) return; // closed after a smart review: reject without prompting
    if (ask.kind === 'storage') say({ text: ask.text, tone: 'ask' });
    else {
      say({ text: T.tuiAsk(ask.label), tone: 'ask' });
      say({ text: ask.args, tone: 'dim' });
      if (ask.review) say({ text: ask.review, tone: 'ask' });
    }
    return choose(count, approval);
  } });
  const approve = (tool: string, args: Record<string, unknown>, prompt: string): Promise<Approval> =>
    closed ? Promise.resolve('rejected') : approver.approve(tool, args, prompt, controller.signal);

  const modelNotice = (text: string, tone: Line['tone']) => { top = undefined; say({ text, tone }); };
  const loadCatalog = () => catalogRequest ??= initial.listModels!(catalogAbort.signal).then((models) => {
    if (models.length) modelCatalog = models;
    return models;
  }).finally(() => { catalogRequest = undefined; });
  const applyStartupModel = () => {
    if (busy || !startupModel) return;
    const model = startupModel;
    startupModel = undefined;
    if (!catalogAbort.signal.aborted && model.id === o.provider.model && model.context !== 1 && (model.input || model.context)) {
      o.provider.selectModel!(model);
    }
  };
  const openPicker = async () => {
    const { provider } = choices[selected];
    picker = undefined;
    if (!provider.listModels || !provider.selectModel) return modelNotice(T.modelUnsupported, 'error');
    const state = picker = { index: 0 };
    draw();
    try {
      const models = provider === initial ? modelCatalog ?? await loadCatalog() : await provider.listModels(catalogAbort.signal);
      if (picker !== state) return;
      if (!models.length) { picker = undefined; return modelNotice(T.modelEmpty, 'error'); }
      picker.models = models;
      picker.index = Math.max(0, models.findIndex((m) => m.id === provider.model));
      draw();
    } catch {
      if (picker !== state) return;
      picker = undefined;
      modelNotice(T.modelListFailed, 'error');
    }
  };
  const pickerKey = (key: string) => {
    if (!picker) return;
    if (key === '\x1b' || key === '\x03' || key === '\x04') {
      picker = undefined;
      return;
    }
    const { models, index } = picker;
    if ((picker.providers || picker.themes || picker.layouts) && output.columns >= MIN_COLS && output.rows >= MIN_ROWS) {
      const delta = ARROWS[key] ?? SCROLL[key]?.(7);
      if (delta) picker.index = Math.min((picker.themes ? themes : picker.layouts ? LAYOUTS : choices).length - 1, Math.max(0, index + Math.sign(delta)));
      if (key === '\r' || key === '\n') {
        if (picker.layouts) { picker = undefined; setLayout(LAYOUTS[index]); }
        else if (picker.themes) {
          picker = undefined;
          try { o.store.setTheme(themes[index]); theme = themes[index]; }
          catch { say({ text: T.themeSaveFailed, tone: 'error' }); }
        } else { selected = index; void openPicker(); }
      }
      return;
    }
    if (!models || output.columns < MIN_COLS || output.rows < MIN_ROWS) return;
    const { modelIndex } = picker;
    const delta = ARROWS[key] ?? SCROLL[key]?.(7);
    if (delta) {
      picker.error = undefined;
      const count = modelIndex === undefined ? models.length : REASONING_EFFORTS.length;
      picker.index = Math.max(0, Math.min(count - 1, index + delta));
    }
    if (key === '\r' || key === '\n') {
      const model = models[modelIndex ?? index];
      if (modelIndex === undefined) {
        if ((!model.context && !model.input) || model.context === 1) { picker.error = T.modelUnknownContext; return; }
        picker.modelIndex = index;
        const effort = selected === active && model.id === o.provider.model ? config.reasoning_effort : choices[selected].config.reasoning_effort;
        picker.index = REASONING_EFFORTS.indexOf(effort);
        return;
      }
      const reasoning_effort = REASONING_EFFORTS[index];
      try {
        choices[selected].provider.selectModel!(model, reasoning_effort);
      } catch {
        picker = { index: modelIndex, models, error: T.modelUnknownContext };
        return;
      }
      picker = undefined;
      startupModel = undefined;
      try { settings.save({ binding: bindingOf(choices[selected]), model, effort: reasoning_effort }); }
      catch { modelNotice(T.modelSaveFailed, 'error'); }
      active = selected;
      o.provider = choices[active].provider;
      config = { ...choices[active].config, approval: config.approval, model: model.id, reasoning_effort };
      contextUsage = undefined;
      modelNotice(T.modelChanged(model.id, reasoning_effort), 'ok');
    }
  };

  const entry = (type: EventType, p: any) => {
    if (type === 'user/message' && !p.synthetic) {
      prompts.push(p.content.startsWith('/') ? '/' + p.content : p.content);
      if (hasTurn) say({ text: T.turnDivider, tone: 'dim' });
      hasTurn = true;
      say({ text: T.tuiPrompt + p.content + (p.attachment ? '\n' + attachmentLabel(p.attachment) : ''), tone: 'accent', role: 'you' });
    }
    if (type === 'assistant/message' || type === 'assistant/attempt') {
      if (!current && p.content) { const line: Line = { text: T.assistantEntry + p.content, tone: 'plain', role: 'yash' }; replies.add(line); say(line); }
      current = null;
    }
    if (type === 'tool/call') {
      say({ text: T.toolCall(p.name, short(p.arguments)).trimStart(), tone: 'tool' });
      if (p.name === 'visualize') {
        try { const a = typeof p.arguments === 'string' ? JSON.parse(p.arguments) : p.arguments; if (a && typeof a === 'object') charts.set(p.call_id, a); } catch { /* not drawable */ }
      }
    }
    // A drawn chart is shown in full; the model's reply should not repeat it.
    if (type === 'tool/result' && p.name === 'visualize' && !p.is_error) { current = null; chat.push(...chartLines(p)); draw(); }
    else if (type === 'tool/result') say({ text: T.tuiToolResult(p.name, !p.is_error, p.content.length) + (p.is_error ? ': ' + short(p.content) : ''), tone: p.is_error ? 'error' : 'ok' });
    if (type === 'turn/notice') say({ text: visible(p.content), tone: 'error' });
    if (type === 'turn/retry') say({ text: T.turnRetry(visible(String(p.reason)), p.attempt, p.max), tone: 'dim' });
    if (type === 'autopilot/start') inAutopilot = true;
    if (type === 'turn/end') say(inAutopilot
      ? { text: `Builder turn ${T.turnEnd(p.reason, p.detail, p.steps)} (not yet verified)`, tone: p.reason === 'done' ? 'tool' : 'error' }
      : { text: T.turnEnd(p.reason, p.detail, p.steps), tone: p.reason === 'done' ? 'ok' : 'error' });
    if (type === 'autopilot/end') { // authoritative outcome, same formatter live and on replay
      inAutopilot = false;
      const ok = p.reason === 'done';
      say({ text: `Autopilot ${ok ? 'verified' : 'NOT verified'}: ${T.autopilotProgress(p.completed_tasks, p.total_tasks)} ${T.turnEnd(p.reason, p.detail, p.steps)}`, tone: ok ? 'ok' : 'error' });
    }
  };
  let inAutopilot = false;
  const loadChat = () => {
    chat.length = 0;
    prompts.length = 0;
    queue = queues.get(sessionId) ?? [];
    historyIndex = undefined;
    hasTurn = false;
    top = undefined;
    current = null;
    contextUsage = undefined;
    inAutopilot = false;
    // Audit events are merged by seq for display only; provider context still reads conversation().
    const audit = o.store.events(sessionId).filter((e) => e.type === 'autopilot/start' || e.type === 'autopilot/end');
    const rows = [...o.store.conversation(sessionId), ...audit].sort((a, b) => a.seq - b.seq);
    for (const { type, payload } of rows) entry(type, payload);
    if (inAutopilot) { // a start with no end: never shown as verified
      inAutopilot = false;
      say({ text: 'Autopilot NOT verified: no end event recorded (interrupted).', tone: 'error' });
    }
  };

  const turn = async ({ prompt, attachment, mode }: Queued, autopilot = false) => {
    busy = true;
    turnMode = autopilot ? 'Autopilot' : mode;
    step = 0;
    controller = new AbortController();
    try {
      const opts: RunOpts = {
        ...o, sessionId, config, mode, askUser, approve: (tool, args) => approve(tool, args, prompt), signal: controller.signal,
        onContextUsage: (usage) => { contextUsage = usage; draw(); },
        onDelta: (t) => { if (!current) { chat.push((current = { text: T.assistantEntry, tone: 'plain', role: 'yash' })); replies.add(current); } current.text += t; draw(); },
        onEvent: (type, payload) => {
          if (type === 'request/header') { step = payload.step; draw(); }
          toolEvent(type, payload);
          if (type === 'autopilot/check') say({ text: `${payload.status}: ${payload.command}`, tone: payload.status === 'failed' ? 'error' : 'tool' });
          entry(type, payload);
          if (type === 'autopilot/plan' && typeof payload.sha256 === 'string') { // show the snapshot this run uses
            const { brief, tasks, final_check } = payload;
            planView = { saved: { plan: { brief, tasks, final_check }, sha256: payload.sha256 } };
          }
          if (type === 'autopilot/plan' || type === 'autopilot/task' || type === 'autopilot/end') {
            planStatus();
            draw();
            // Paint the outcome now: the reload after the run may find different PLAN.json bytes.
            if (type === 'autopilot/end' && !closed) { clearTimeout(timer); paint(); }
          }
        },
      };
      if (autopilot) {
        top = undefined;
        if (config.approval === 'disable') say({ text: 'Autopilot is unavailable while approvals are disabled.', tone: 'error' });
        else {
          // Read and validate once; the confirmed run executes this exact snapshot, never a reread.
          let snapshot: SavedPlan | undefined;
          try { snapshot = await loadSavedPlan(o.cwd, config, controller.signal); }
          catch (e) { say({ text: `${T.autopilotSavedPlan} ${visible((e as Error).message)}`, tone: 'error' }); }
          if (snapshot) {
            say({ text: T.autopilotPreview(snapshot.sha256, snapshot.plan), tone: 'plain' });
            say({ text: `${T.autopilotWarning}\n${T.autopilotConfirm}`, tone: 'ask' });
          }
          if (snapshot && await choose(2) === 1 && !controller.signal.aborted) {
            const result = await runAutopilot({ ...opts, config: { ...config, approval: 'allow' } }, undefined, { snapshot });
            void result; // the autopilot/end event already rendered the summary
          }
        }
      } else await runTurn(opts, prompt, attachment);
    } catch (e) {
      say({ text: 'error: ' + (e instanceof Error ? e.message : String(e)), tone: 'error' });
    }
    busy = false;
    turnMode = undefined;
    applyStartupModel();
    draw();
    refreshGit();
    refreshPlan();
    if (!controller.signal.aborted) pickUpQueued();
  };

  const pickUpQueued = () => {
    if (!closed && !busy && queue.length) void turn(queue.shift()!);
  };

  return new Promise<void>((resolve) => {
    const gitTimer = setInterval(refreshGit, GIT_REFRESH_MS).unref();
    const restore = () => {
      if (closed) return;
      closed = true;
      picker = undefined;
      catalogAbort.abort();
      clearInterval(gitTimer);
      clearTimeout(timer);
      input.off('data', onKey);
      output.off('resize', resize);
      process.off('exit', restore);
      process.off('SIGTERM', terminate);
      process.off('SIGHUP', hangup);
      try { output.write('\x1b[<u\x1b[?1007l\x1b[?25h\x1b[?1049l'); }
      catch { /* Broken output must not keep input in raw mode. */ }
      finally {
        input.setRawMode(false);
        input.pause();
        if (worktreePending) controller.abort();
        if (gitPending || worktreePending) void Promise.allSettled([gitPending, worktreePending]).then(() => resolve());
        else resolve();
      }
    };
    const stop = (code: number) => {
      const subprocesses = [gitPending, worktreePending];
      try { restore(); } finally {
        if (subprocesses.some(Boolean)) void Promise.allSettled(subprocesses).then(() => process.exit(code));
        else process.exit(code);
      }
    };
    const terminate = () => stop(143);
    const hangup = () => stop(129);
    const left = () => caret - (caret > 1 && text.charCodeAt(caret - 1) >= 0xdc00 && text.charCodeAt(caret - 1) <= 0xdfff ? 2 : caret ? 1 : 0);
    const right = () => caret + (text.codePointAt(caret)! > 0xffff ? 2 : caret < text.length ? 1 : 0);
    const onKey = (chunk: string) => {
      const navigating = (p: typeof picker) => !!p?.models && p.modelIndex === undefined && !p.themes && !p.providers;
      const before = picker;
      const wasNav = navigating(before);
      let keyCount = 0, menuMoves = 0; // overlay-only redraw when every key moved the command menu selection
      for (let i = 0; i < chunk.length;) {
        const key = chunk[i] === '\x1b' ? ESCAPE.exec(chunk.slice(i))![0] : String.fromCodePoint(chunk.codePointAt(i)!);
        i += key.length;
        keyCount++;
        const c = ENHANCED_KEYS[key] ?? key;
        if (c.startsWith('\x1b')) {
          const seq = c;
          if (picker) { pickerKey(seq); continue; }
          if (cockpitShown() && !pending && (seq === '\x1bOQ' || seq === '\x1b[12~')) { cockpitTab = 'Diff'; continue; }
          if (cockpitShown() && !pending && (seq === '\x1bOR' || seq === '\x1b[13~')) { cockpitTab = 'Plan'; continue; }
          const rows = SCROLL[seq];
          const arrow = ARROWS[seq];
          if (seq === '\x1b[5~' || seq === '\x1b[6~') scroll(rows(Math.max(1, bodyRows(output.columns, output.rows, shownLayout()) - 1)));
          else if (commandsOpen() && (seq === '\x1b' || arrow || rows)) {
            if (seq === '\x1b') { text = ''; caret = 0; }
            else { commandIndex = Math.max(0, Math.min(matchingCommands().length - 1, commandIndex + (arrow ?? Math.sign(rows!(1))))); menuMoves++; continue; }
          } else if (!pending && arrow) recall(arrow);
          else if (!pending && (seq === '\x1b[D' || seq === '\x1bOD')) caret = left();
          else if (!pending && (seq === '\x1b[C' || seq === '\x1bOC')) caret = right();
          else if (!pending && seq === '\x1b[3~') { text = text.slice(0, caret) + text.slice(right()); commandIndex = commandStart = 0; }
          else if (!pending && text && rows?.(1) === -Infinity) caret = 0;
          else if (!pending && text && rows?.(1) === Infinity) caret = text.length;
          else if (rows) scroll(rows(Math.max(1, bodyRows(output.columns, output.rows, shownLayout()) - 1)));
          continue;
        }
        if (picker) { pickerKey(c); continue; }
        if (c === '\x10') { // Ctrl+P: next persona; ignored during a choice prompt
          if (!pending) {
            const next = PERSONAS[(PERSONAS.indexOf(persona) + 1) % PERSONAS.length];
            try { o.store.setPersona(next); persona = next; }
            catch { say({ text: T.personaSaveFailed, tone: 'error' }); }
          }
          continue;
        }
        if (c === '\x14') { // Ctrl+T: next layout, only while idle
          if (!busy && !pending) setLayout(LAYOUTS[(LAYOUTS.indexOf(layout) + 1) % LAYOUTS.length]);
          continue;
        }
        if (c === '\x02') { // Ctrl+B: Zen floating sidebar
          if (effectiveLayout(layout, output.columns) === 'Zen') panel = !panel;
          continue;
        }
        if (c === '\x1d') {
          if (!busy) mode = MODES[(MODES.indexOf(mode) + 1) % MODES.length];
          continue;
        }
        if (c === QUEUE) { // Ctrl+Enter
          const prompt = text.trim();
          if (!pending && prompt && (!prompt.startsWith('/') || prompt.startsWith('//'))) {
            queue.push({ prompt: prompt.startsWith('//') ? prompt.slice(1) : prompt, attachment: attached, mode });
            attached = undefined;
            queues.set(sessionId, queue);
            text = '';
            caret = 0;
            historyIndex = undefined;
            pickUpQueued();
          } else if (!pending && prompt) say({ text: T.tuiQueueCommands, tone: 'dim' });
          continue;
        }
        if (c === '\x19') { // Ctrl+Y: move next prompt into empty composer for explicit Enter
          if (!busy && !pending && !text && !attached && queue.length) {
            const next = queue.shift()!;
            const { prompt, attachment } = next;
            mode = next.mode;
            attached = attachment;
            text = prompt.startsWith('/') ? '/' + prompt : prompt;
            caret = text.length;
            historyIndex = undefined;
            break; // require a separate input after previewing the queued prompt
          }
          continue;
        }
        if (c === '\t') {
          if (!pending && !text && cockpitShown()) cockpitTab = COCKPIT_TABS[(COCKPIT_TABS.indexOf(cockpitTab) + 1) % COCKPIT_TABS.length];
          else if (!pending && commandsOpen() && output.columns >= MIN_COLS && output.rows >= MIN_ROWS) {
            const command = matchingCommands()[commandIndex];
            if (command) {
              text = command + ' ';
              caret = text.length;
            }
          }
          continue;
        }
        if (c === '\x03') { // Ctrl+C: cancel the running turn; quit when idle
          if (!busy) return restore();
          controller.abort();
          pending?.finish();
        } else if (c === '\x04') { if (!busy) return restore(); }
        else if (pending) {
          // Only accept a standalone answer after rendering the prompt, not draft text or a multi-key paste.
          const choice = pending.approval && /^[yn]$/i.test(c) ? c.toLowerCase() === 'y' ? 1 : 3 : /^[1-9]$/.test(c) ? Number(c) : 0;
          if (choiceVisible && key === chunk && choice > 0 && choice <= pending.count) pending.finish(choice);
        }
        else if (c === '\r') {
          const menuVisible = commandsOpen() && output.columns >= MIN_COLS && output.rows >= MIN_ROWS;
          if (!menuVisible && text === '/') continue;
          const line = (menuVisible ? matchingCommands()[commandIndex] : undefined) ?? text.trim();
          if (busy || !line) continue;
          const escaped = line.startsWith('//');
          text = '';
          caret = 0;
          historyIndex = undefined;
          if (line === '/commands') { text = '/'; caret = 1; commandIndex = commandStart = 0; continue; }
          if (line === '/exit') return restore();
          if (line === '/autopilot') { void turn({ prompt: line, mode }, true); continue; }
          if (line === '/git') { void snapshotWorktree(); continue; }
          const layoutCommand = escaped ? null : /^\/layout(?:\s+([\s\S]*))?$/.exec(line);
          if (layoutCommand) {
            const name = layoutCommand[1]?.trim();
            if (!name) { picker = { layouts: true, index: LAYOUTS.indexOf(layout) }; continue; }
            const next = LAYOUTS.find((n) => n.toLowerCase() === name.toLowerCase());
            top = undefined;
            if (next) setLayout(next);
            else say({ text: T.unknownLayout(LAYOUTS), tone: 'error' });
            continue;
          }
          if (line === '/themes') { picker = { themes: true, index: themes.indexOf(theme) }; continue; }
          if (line === '/model') { picker = { providers: true, index: active }; continue; }
          const fileCommand = attachmentCommand(line, o.cwd, attached);
          if (fileCommand) {
            attached = fileCommand.pending;
            top = undefined;
            say({ text: fileCommand.message, tone: 'accent' });
            continue;
          }
          if (line.startsWith('/') && !escaped) {
            const result = handleChatCommand(line, { cwd: o.cwd, configPath: o.runtimePaths?.configPath,
              dbPath: o.runtimePaths?.dbPath ?? '(unavailable)', config, store: o.store, sessionId });
            if (result.handled) { top = undefined; say({ text: result.text ?? '', tone: 'accent' }); continue; }
            // /retry: a fixed continuation prompt; a pending attachment stays for the next real prompt.
            if (line === '/retry' && result.prompt) { void turn({ prompt: result.prompt, mode }); continue; }
          }
          if (line.startsWith('/approve') && (line.length === 8 || /\s/.test(line[8]))) {
            const mode = line.slice('/approve'.length).trim();
            top = undefined;
            if (isApprovalMode(mode)) { approver.clearGrants(); config = { ...config, approval: mode }; }
            if (!mode || isApprovalMode(mode)) say({ text: T.approvalMode(config.approval), tone: 'ok' });
            if (!isApprovalMode(mode)) say({ text: T.approvalUsage, tone: 'dim' });
            continue;
          }
          const local = sessionCommand(line, o.store, o.cwd, sessionId, o.provider.model);
          if (local) {
            if (local.next) { approver.clearGrants(); attached = undefined; sessionId = local.next; loadChat(); }
            top = undefined;
            say({ text: local.message, tone: 'accent' });
          } else {
            const attachment = attached;
            attached = undefined;
            void turn({ prompt: escaped ? line.slice(1) : line, attachment, mode });
          }
        } else if (c === '\x7f' || c === '\b') {
          const start = left();
          text = text.slice(0, start) + text.slice(caret);
          caret = start;
        } else if (c >= ' ') {
          text = text.slice(0, caret) + c + text.slice(caret);
          caret += c.length;
        }
        if (commandsOpen()) commandIndex = commandStart = 0;
      }
      // Keys inside an open model list or command menu only move the overlay; the base frame is untouched.
      if (wasNav && picker === before && navigating(picker) && !picker!.error) drawOverlay();
      else if (menuMoves && menuMoves === keyCount && !picker && commandsOpen()) drawOverlay();
      else draw();
    };
    process.once('SIGTERM', terminate);
    process.once('SIGHUP', hangup);
    process.once('exit', restore); // a crash still gives the user their terminal back
    // ponytail: disable wheel-to-arrow translation; add native mouse events if wheel scrolling is needed.
    // Request distinct Ctrl+Enter where supported; legacy terminals send LF for it.
    output.write('\x1b[?1049h\x1b[?1007l\x1b[>1u\x1b[2J');
    input.setRawMode(true);
    input.setEncoding('utf8');
    input.on('data', onKey);
    input.resume();
    output.on('resize', resize);
    loadChat();
    resize();
    if (!restored && o.provider === initial && o.provider.listModels && o.provider.selectModel) { // a restored profile needs no lookup
      void loadCatalog().then((models) => {
        if (o.provider !== initial) return;
        startupModel = models.find((model) => model.id === o.provider.model);
        applyStartupModel();
      }).catch(() => {}); // discovery is optional; /model can retry
    }
  });
}
