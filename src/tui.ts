// Full-screen chat (sketch C): alternate screen, raw keys, side panel with live metrics. Used only when both ends are a TTY;
// pipes and --json keep the line mode in src/cli.ts, so agents and scripts never see escape codes.
import { HttpProvider } from './provider.ts';
import { anthropic } from './anthropic.ts';
import { openai } from './openai.ts';
import { isApprovalMode, REASONING_EFFORTS } from './config.ts';
import { CHAT_COMMANDS, handleChatCommand } from './chat-commands.ts';
import type { EventType } from './db.ts';
import { reviewApproval, runTurn, sessionCommand, type RunOpts } from './loop.ts';
import { sessionMetrics } from './metrics.ts';
import { bodyRows, chatRows, composer, floatingBox, frame, MIN_COLS, MIN_ROWS, THEMES, WIDE_COLS, type Theme, type Line, type View } from './screen.ts';
import { APPROVAL_OPTIONS, METRIC_LABELS, MODES, T, choicePrompt, questionLines, type Mode } from './text.ts';
import { approvalKey, approvalLabel, needsStorageConfirmation, type Approval, type AskUser } from './tools.ts';
import type { Attachment, ContextUsage, ModelInfo } from './types.ts';
import { attachmentCommand, attachmentLabel } from './attachments.ts';

export type TermIn = {
  setRawMode(raw: boolean): unknown; setEncoding(enc: 'utf8'): unknown; resume(): unknown; pause(): unknown;
  on(event: 'data', f: (s: string) => void): unknown; off(event: 'data', f: (s: string) => void): unknown;
};
export type TermOut = {
  columns: number; rows: number; write(s: string): unknown;
  on(event: 'resize', f: () => void): unknown; off(event: 'resize', f: () => void): unknown;
};
export type TuiOpts = Omit<RunOpts, 'approve' | 'signal' | 'onDelta' | 'onEvent' | 'onContextUsage'>;

const ACTIVITY_KEYS = ['turns', 'steps', 'tool_calls', 'tool_errors', 'approvals_denied'];
const TOKEN_KEYS = ['prompt_tokens', 'completion_tokens', 'usage_missing'];
const COMMANDS = CHAT_COMMANDS.map((c) => c.name);
const commandLabel = (cmd: string) => cmd === '/model' ? 'Choose model' : CHAT_COMMANDS.find((c) => c.name === cmd)?.summary ?? '';
const FRAME_MS = 16; // at most ~60 redraws a second while a reply streams (Part79)
const short = (s: string) => { const v = s.replace(/\s+/g, ' '); return v.length > 100 ? v.slice(0, 100) + '…' : v; };
const ARROWS: Record<string, number> = { '\x1b[A': -1, '\x1bOA': -1, '\x1b[B': 1, '\x1bOB': 1 };
const SCROLL: Record<string, (page: number) => number> = {
  '\x1b[5~': (p) => -p, '\x1b[6~': (p) => p,
  '\x1b[H': () => -Infinity, '\x1b[1~': () => -Infinity, '\x1bOH': () => -Infinity,
  '\x1b[F': () => Infinity, '\x1b[4~': () => Infinity, '\x1bOF': () => Infinity,
};
const ESCAPE = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|O.)?/; // one CSI or SS3 sequence, or a lone ESC
const ENHANCED_KEYS: Record<string, string> = {
  '\x1b[27u': '\x1b', '\x1b[13u': '\r', '\x1b[57414u': '\r',
  '\x1b[99;5u': '\x03', '\x1b[100;5u': '\x04', '\x1b[121;5u': '\x19',
  '\x1b[109;5u': '\x1d', '\x1b[93;5u': '\x1d', '\x1b[27;5;109~': '\x1d', // Ctrl+M (enhanced) or Ctrl+] (legacy)
  '\x1b[103;5u': '\x07', '\x1b[13;5u': '\x07', '\x1b[57414;5u': '\x07', '\x1b[27;5;13~': '\x07',
  '\n': '\x07', // Legacy Ctrl+Enter (including Windows Terminal) sends LF; Enter sends CR.
};

export function runTui(input: TermIn, output: TermOut, o: TuiOpts): Promise<void> {
  const chat: Line[] = [];
  let text = '';
  let caret = 0; // UTF-16 offset at a code-point boundary
  const prompts: string[] = [];
  type Queued = { prompt: string; attachment?: Attachment; mode: Mode };
  let mode = o.mode ?? 'Build';
  let turnMode: Mode | undefined;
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
  const grants = new Set<string>();
  let pending: { count: number; approval: boolean; finish: (choice?: number) => void } | undefined;
  let choiceVisible = false;
  let busy = false;
  let step = 0;
  let commandIndex = 0;
  const commandsOpen = () => !busy && /^\/[\w-]*$/.test(text);
  const matchingCommands = () => COMMANDS.filter((cmd) => cmd.startsWith(text.toLowerCase()));
  let config = o.config;
  let contextUsage: ContextUsage | undefined;
  // ponytail: cache for this TUI run; add explicit refresh if live catalog changes matter.
  const initial = o.provider;
  const localConfig = { ...config, api: 'lmstudio', provider_name: config.lm_studio_provider_name.trim() || 'LM Studio', model: config.lm_studio_model, base_url: config.lm_studio_base_url };
  const choices = config.providers ? [{ provider: initial, config }, ...Object.entries(config.providers).filter(([id]) => id !== config.default_provider).map(([id, profile]) => {
    const next = { ...config, ...profile, default_provider: id };
    const provider = new HttpProvider(profile.api === 'anthropic' ? anthropic : openai, next, process.env[profile.api_key_env] || (id === 'lmstudio' ? 'lm-studio' : ''));
    return { provider, config: next };
  })] : [{ provider: initial, config }, { provider: new HttpProvider(openai, localConfig, process.env.LM_STUDIO_API_KEY || 'lm-studio'), config: localConfig }];
  let active = 0, selected = 0;
  let modelCatalog: ModelInfo[] | undefined;
  let catalogRequest: Promise<ModelInfo[]> | undefined;
  const catalogAbort = new AbortController();
  let startupModel: ModelInfo | undefined;
  const themes = Object.keys(THEMES) as Theme[];
  const savedTheme = o.store.theme();
  let theme: Theme = themes.find((name) => name === savedTheme) ?? 'Classic';
  let picker: { index: number; themes?: boolean; providers?: boolean; models?: ModelInfo[]; modelIndex?: number; error?: string } | undefined;
  let controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let top: number | undefined; // first chat row shown while scrolled up; undefined follows the newest output

  const lastTop = () => Math.max(0, chatRows(chat, output.columns) - bodyRows(output.columns, output.rows));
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
    return [{ text: 'SESSION', tone: 'accent' }, { text: o.store.session(sessionId)?.name ?? sessionId, tone: 'plain' }, context,
      { text: T.approvalMode(config.approval), tone: 'plain' }, { text: '', tone: 'plain' },
      { text: 'ACTIVITY', tone: 'accent' }, ...ACTIVITY_KEYS.map(metric), { text: '', tone: 'plain' },
      { text: 'TOKENS', tone: 'accent' }, ...TOKEN_KEYS.map(metric)];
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
    if (picker.providers) return ['Providers | Enter select | Esc cancel', ...choices.map((c, i) => (index === i ? '> ' : '  ') + (c.config.provider_name.trim() || c.provider.api))];
    if (!models) return [T.modelLoading, 'Esc cancel'];
    const count = Math.min(7, rows - 6, models.length);
    const start = Math.max(0, Math.min(index - Math.floor(count / 2), models.length - count));
    return [T.modelTitle, ...models.slice(start, start + count).map((m, i) =>
      `${start + i === index ? '>' : ' '} ${m.id === choices[selected].provider.model ? '*' : ' '} ${m.context || m.input ? ' ' : '?'} ${m.id}`),
      picker.error ?? T.modelPosition(index + 1, models.length)];
  };
  const commandRows = (rows: number): string[] => {
    const matches = matchingCommands();
    if (!matches.length) return [T.commandTitle, T.commandNoMatches];
    const count = Math.min(matches.length, rows - 6);
    const start = Math.max(0, Math.min(commandIndex - Math.floor(count / 2), matches.length - count));
    return [T.commandTitle, ...matches.slice(start, start + count).map((cmd, i) =>
      (start + i === commandIndex ? '> ' : '  ') + cmd + '  ' + commandLabel(cmd))];
  };
  const paint = () => {
    timer = undefined;
    const { columns: cols, rows } = output;
    if (top !== undefined && top >= lastTop()) top = undefined; // a resize can make the whole chat fit
    const below = top === undefined ? 0 : chatRows(chat, cols) - top - bodyRows(cols, rows);
    const context = contextLine();
    const provider = config.provider_name.trim() || o.provider.api;
    const effort = config.reasoning_effort || 'default';
    const divider = cols < WIDE_COLS ? ' · ' : '  ·  ';
    const head = [provider, o.provider.model, `Effort: ${effort}`, ...(busy && step ? [T.tuiStep(step, config.max_steps)] : []), o.cwd].join(divider);
    const view: View = { head,
      side: side(context), summary: `${context.text}  ·  ${config.approval}`, chat, top,
      hint: T.tuiMode(turnMode ?? mode) + (pending ? pending.approval ? APPROVAL_OPTIONS[1] : '' : (attached ? attachmentLabel(attached) + ' | ' : '') + (queue.length ? T.tuiQueued(queue.length, !busy) : '') + (below > 0 ? T.tuiScrolled(below) : busy ? T.tuiBusyHint : T.tuiHint)),
      status: pending?.approval ? APPROVAL_OPTIONS[0] : contextUsage?.compaction === 'running' ? T.contextCompacting
        : contextUsage?.compaction === 'failed' ? T.contextCompactionFailed
        : contextUsage?.compaction === 'trimmed' ? T.contextTrimmed : busy ? T.tuiBusy : undefined,
      input: pending ? choicePrompt(pending.count) : T.tuiPrompt + text,
      inputCursor: pending ? undefined : T.tuiPrompt.length + caret, inputTone: pending ? 'ask' : 'plain' };
    const palette = picker?.themes ? themes[picker.index] : theme;
    const lines = frame(view, cols, rows, palette);
    const box = picker ? pickerRows(rows) : commandsOpen() ? commandRows(rows) : undefined;
    // Synchronized output (DEC 2026): terminals that know it show the frame at once; the rest ignore the mode.
    const cursor = picker || cols < MIN_COLS || rows < MIN_ROWS ? '\x1b[?25l' :
      `\x1b[${rows - 1};${composer(view.input, cols, view.inputCursor).column}H\x1b[?25h`;
    output.write('\x1b[?2026h' + lines.map((l, i) => `\x1b[${i + 1};1H${l}`).join('') +
      (box ? floatingBox(box, cols, rows, palette) : '') + cursor + '\x1b[?2026l');
    choiceVisible = !!pending && cols >= MIN_COLS && rows >= MIN_ROWS;
  };
  const draw = () => { if (!closed) timer ??= setTimeout(paint, FRAME_MS); };
  const say = (line: Line) => { current = null; chat.push(line); draw(); };

  const choose = (count: number, approval = false) => new Promise<number | undefined>((resolve) => {
    choiceVisible = false;
    pending = { count, approval, finish: (choice) => {
      pending = undefined;
      if (choice !== undefined) say({ text: `Selected ${choice}`, tone: 'ask' });
      resolve(choice);
    } };
  });
  const askUser: AskUser = (question, options) => {
    if (closed || controller.signal.aborted) return Promise.resolve(undefined);
    top = undefined;
    say({ text: questionLines(question, options).join('\n'), tone: 'ask' });
    return choose(options.length);
  };
  const approve = async (tool: string, args: Record<string, unknown>, prompt: string): Promise<Approval> => {
    const signal = controller.signal;
    if (closed || signal.aborted) return 'rejected';
    if (needsStorageConfirmation(tool, args)) {
      say({ text: T.memoryApproval(tool, args), tone: 'ask' });
      return await choose(2) === 1 && !signal.aborted ? 'allowed' : 'rejected';
    }
    const key = approvalKey(tool, args);
    if (grants.has(key)) return 'allowed';
    const review = config.approval === 'smart' ? await reviewApproval(o.provider, prompt, tool, args, signal) : undefined;
    if (closed || signal.aborted) return 'rejected';
    say({ text: T.tuiAsk(approvalLabel(config, tool)), tone: 'ask' });
    say({ text: JSON.stringify(args, null, 2), tone: 'dim' });
    if (review) say({ text: review, tone: 'ask' });
    const choice = await choose(3, true);
    if (signal.aborted) return 'rejected';
    if (choice === 2) grants.add(key);
    return choice === 1 || choice === 2 ? 'allowed' : 'rejected';
  };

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
    if ((picker.providers || picker.themes) && output.columns >= MIN_COLS && output.rows >= MIN_ROWS) {
      const delta = ARROWS[key] ?? SCROLL[key]?.(7);
      if (delta) picker.index = Math.min((picker.themes ? themes : choices).length - 1, Math.max(0, index + Math.sign(delta)));
      if (key === '\r' || key === '\n') {
        if (picker.themes) {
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
      say({ text: T.tuiPrompt + p.content + (p.attachment ? '\n' + attachmentLabel(p.attachment) : ''), tone: 'accent' });
    }
    if (type === 'assistant/message' || type === 'assistant/attempt') {
      if (!current && p.content) say({ text: T.assistantEntry + p.content, tone: 'plain' });
      current = null;
    }
    if (type === 'tool/call') say({ text: T.toolCall(p.name, short(p.arguments)).trimStart(), tone: 'tool' });
    if (type === 'tool/result') say({ text: T.tuiToolResult(p.name, !p.is_error, p.content.length) + (p.is_error ? ': ' + short(p.content) : ''), tone: p.is_error ? 'error' : 'ok' });
    if (type === 'turn/end') say({ text: T.turnEnd(p.reason, p.detail, p.steps), tone: p.reason === 'done' ? 'ok' : 'error' });
  };
  const loadChat = () => {
    chat.length = 0;
    prompts.length = 0;
    queue = queues.get(sessionId) ?? [];
    historyIndex = undefined;
    hasTurn = false;
    top = undefined;
    current = null;
    contextUsage = undefined;
    for (const { type, payload } of o.store.conversation(sessionId)) entry(type, payload);
  };

  const turn = async ({ prompt, attachment, mode }: Queued) => {
    busy = true;
    turnMode = mode;
    step = 0;
    controller = new AbortController();
    try {
      await runTurn({
        ...o, sessionId, config, mode, askUser, approve: (tool, args) => approve(tool, args, prompt), signal: controller.signal,
        onContextUsage: (usage) => { contextUsage = usage; draw(); },
        onDelta: (t) => { if (!current) chat.push((current = { text: T.assistantEntry, tone: 'plain' })); current.text += t; draw(); },
        onEvent: (type, payload) => {
          if (type === 'request/header') { step = payload.step; draw(); }
          entry(type, payload);
        },
      }, prompt, attachment);
    } catch (e) {
      say({ text: 'error: ' + (e instanceof Error ? e.message : String(e)), tone: 'error' });
    }
    busy = false;
    turnMode = undefined;
    applyStartupModel();
    draw();
    if (!controller.signal.aborted) pickUpQueued();
  };

  const pickUpQueued = () => {
    if (!closed && !busy && queue.length) void turn(queue.shift()!);
  };

  return new Promise<void>((resolve) => {
    const restore = () => {
      if (closed) return;
      closed = true;
      picker = undefined;
      catalogAbort.abort();
      clearTimeout(timer);
      input.off('data', onKey);
      output.off('resize', draw);
      process.off('exit', restore);
      process.off('SIGTERM', terminate);
      process.off('SIGHUP', hangup);
      try { output.write('\x1b[<u\x1b[?1007l\x1b[?25h\x1b[?1049l'); }
      catch { /* Broken output must not keep input in raw mode. */ }
      finally {
        input.setRawMode(false);
        input.pause();
        resolve();
      }
    };
    const terminate = () => { try { restore(); } finally { process.exit(143); } };
    const hangup = () => { try { restore(); } finally { process.exit(129); } };
    const left = () => caret - (caret > 1 && text.charCodeAt(caret - 1) >= 0xdc00 && text.charCodeAt(caret - 1) <= 0xdfff ? 2 : caret ? 1 : 0);
    const right = () => caret + (text.codePointAt(caret)! > 0xffff ? 2 : caret < text.length ? 1 : 0);
    const onKey = (chunk: string) => {
      for (let i = 0; i < chunk.length;) {
        const key = chunk[i] === '\x1b' ? ESCAPE.exec(chunk.slice(i))![0] : String.fromCodePoint(chunk.codePointAt(i)!);
        i += key.length;
        const c = ENHANCED_KEYS[key] ?? key;
        if (c.startsWith('\x1b')) {
          const seq = c;
          if (picker) { pickerKey(seq); continue; }
          const rows = SCROLL[seq];
          const arrow = ARROWS[seq];
          if (seq === '\x1b[5~' || seq === '\x1b[6~') scroll(rows(Math.max(1, bodyRows(output.columns, output.rows) - 1)));
          else if (commandsOpen() && (seq === '\x1b' || arrow || rows)) {
            if (seq === '\x1b') { text = ''; caret = 0; }
            else commandIndex = Math.max(0, Math.min(matchingCommands().length - 1, commandIndex + (arrow ?? Math.sign(rows!(1)))));
          } else if (!pending && arrow) recall(arrow);
          else if (!pending && (seq === '\x1b[D' || seq === '\x1bOD')) caret = left();
          else if (!pending && (seq === '\x1b[C' || seq === '\x1bOC')) caret = right();
          else if (!pending && seq === '\x1b[3~') { text = text.slice(0, caret) + text.slice(right()); commandIndex = 0; }
          else if (!pending && text && rows?.(1) === -Infinity) caret = 0;
          else if (!pending && text && rows?.(1) === Infinity) caret = text.length;
          else if (rows) scroll(rows(Math.max(1, bodyRows(output.columns, output.rows) - 1)));
          continue;
        }
        if (picker) { pickerKey(c); continue; }
        if (c === '\x1d') {
          if (!busy) mode = MODES[(MODES.indexOf(mode) + 1) % MODES.length];
          continue;
        }
        if (c === '\x07') { // Ctrl+Enter (or Ctrl+G on legacy terminals)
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
          if (!pending && commandsOpen() && output.columns >= MIN_COLS && output.rows >= MIN_ROWS) {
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
          if (line === '/commands') { text = '/'; caret = 1; commandIndex = 0; continue; }
          if (line === '/exit') return restore();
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
          }
          if (line.startsWith('/approve') && (line.length === 8 || /\s/.test(line[8]))) {
            const mode = line.slice('/approve'.length).trim();
            top = undefined;
            if (isApprovalMode(mode)) { grants.clear(); config = { ...config, approval: mode }; }
            if (!mode || isApprovalMode(mode)) say({ text: T.approvalMode(config.approval), tone: 'ok' });
            if (!isApprovalMode(mode)) say({ text: T.approvalUsage, tone: 'dim' });
            continue;
          }
          const local = sessionCommand(line, o.store, o.cwd, sessionId, o.provider.model);
          if (local) {
            if (local.next) { grants.clear(); attached = undefined; sessionId = local.next; loadChat(); }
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
        if (commandsOpen()) commandIndex = 0;
      }
      draw();
    };
    process.once('SIGTERM', terminate);
    process.once('SIGHUP', hangup);
    process.once('exit', restore); // a crash still gives the user their terminal back
    // ponytail: disable wheel-to-arrow translation; add native mouse events if wheel scrolling is needed.
    // Request distinct Ctrl+Enter where supported; Ctrl+G works without keyboard enhancements.
    output.write('\x1b[?1049h\x1b[?1007l\x1b[>1u\x1b[2J');
    input.setRawMode(true);
    input.setEncoding('utf8');
    input.on('data', onKey);
    input.resume();
    output.on('resize', draw);
    loadChat();
    draw();
    if (o.provider.listModels && o.provider.selectModel) {
      void loadCatalog().then((models) => {
        if (o.provider !== initial) return;
        startupModel = models.find((model) => model.id === o.provider.model);
        applyStartupModel();
      }).catch(() => {}); // discovery is optional; /model can retry
    }
  });
}
