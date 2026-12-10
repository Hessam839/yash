// Full-screen chat (sketch C): alternate screen, raw keys, side panel with live metrics. Used only when both ends are a TTY;
// pipes and --json keep the line mode in src/cli.ts, so agents and scripts never see escape codes.
import { isApprovalMode } from './config.ts';
import { runTurn, type RunOpts } from './loop.ts';
import { sessionMetrics } from './metrics.ts';
import { bodyRows, chatRows, floatingBox, frame, MIN_COLS, MIN_ROWS, width, type Line, type View } from './screen.ts';
import { METRIC_LABELS, T, visible } from './text.ts';
import type { Approval } from './tools.ts';
import type { ContextUsage, ModelInfo } from './types.ts';

export type TermIn = {
  setRawMode(raw: boolean): unknown; setEncoding(enc: 'utf8'): unknown; resume(): unknown; pause(): unknown;
  on(event: 'data', f: (s: string) => void): unknown; off(event: 'data', f: (s: string) => void): unknown;
};
export type TermOut = {
  columns: number; rows: number; write(s: string): unknown;
  on(event: 'resize', f: () => void): unknown; off(event: 'resize', f: () => void): unknown;
};
export type TuiOpts = Omit<RunOpts, 'approve' | 'signal' | 'onDelta' | 'onEvent' | 'onContextUsage'>;

const SIDE_KEYS = ['turns', 'steps', 'tool_calls', 'tool_errors', 'approvals_denied', 'prompt_tokens', 'completion_tokens', 'usage_missing'];
const COMMANDS = Object.keys(T.commandLabels) as (keyof typeof T.commandLabels)[];
const FRAME_MS = 16; // at most ~60 redraws a second while a reply streams (Part79)
const short = (s: string) => { const v = s.replace(/\s+/g, ' '); return v.length > 100 ? v.slice(0, 100) + '…' : v; };
// Scroll keys, in rows (page = one screen of chat). The mouse wheel arrives as arrow keys: alternate scroll mode
// (DECSET 1007) makes the terminal translate it on the alternate screen, so text selection keeps working.
// Windows Terminal sends one arrow per wheel event (measured), so an arrow moves the usual 3 lines of one wheel notch.
// ponytail: keyboard arrows move 3 lines too, since the two cannot be told apart. Upgrade: SGR mouse (1000/1006), which costs native selection.
const LINE = 3;
const SCROLL: Record<string, (page: number) => number> = {
  '\x1b[A': () => -LINE, '\x1bOA': () => -LINE, '\x1b[B': () => LINE, '\x1bOB': () => LINE, '\x1b[5~': (p) => -p, '\x1b[6~': (p) => p,
  '\x1b[H': () => -Infinity, '\x1b[1~': () => -Infinity, '\x1bOH': () => -Infinity,
  '\x1b[F': () => Infinity, '\x1b[4~': () => Infinity, '\x1bOF': () => Infinity,
};
const ESCAPE = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|O.)?/; // one CSI or SS3 sequence, or a lone ESC

export function runTui(input: TermIn, output: TermOut, o: TuiOpts): Promise<void> {
  const chat: Line[] = [];
  let text = '';
  let current: Line | null = null; // the assistant line that is streaming
  let pending: ((a: Approval) => void) | null = null;
  let busy = false;
  let commandIndex = 0;
  const commandsOpen = () => !busy && text === '/';
  let config = o.config;
  let contextUsage: ContextUsage | undefined;
  // ponytail: cache for this TUI run; add explicit refresh if live catalog changes matter.
  let modelCatalog: ModelInfo[] | undefined;
  let catalogRequest: Promise<ModelInfo[]> | undefined;
  const catalogAbort = new AbortController();
  let startupModel: ModelInfo | undefined;
  let picker: { index: number; models?: ModelInfo[]; error?: string } | undefined;
  let controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let top: number | undefined; // first chat row shown while scrolled up; undefined follows the newest output

  const lastTop = () => Math.max(0, chatRows(chat, output.columns) - bodyRows(output.columns, output.rows));
  const scroll = (rows: number) => {
    const next = Math.min(lastTop(), Math.max(0, (top ?? lastTop()) + rows));
    top = next >= lastTop() ? undefined : next; // back at the bottom: follow new output again
  };

  const contextLine = (): Line => {
    if (!contextUsage) return { text: T.contextNoEstimate, tone: 'dim' };
    const ratio = contextUsage.estimated / contextUsage.budget;
    const filled = Math.floor(Math.min(1, ratio) * 10);
    const percent = ratio > 1 ? '>100%' : `~${Math.round(ratio * 100)}%`;
    return { text: T.contextGauge('#'.repeat(filled) + '-'.repeat(10 - filled), percent), tone: ratio > 1 ? 'error' : 'plain' };
  };
  const side = (): Line[] => {
    const m = sessionMetrics(o.store, o.sessionId) as unknown as Record<string, number | null>;
    return [contextLine(), { text: 'session', tone: 'dim' }, { text: o.sessionId, tone: 'plain' }, { text: o.provider.model, tone: 'plain' }, { text: '', tone: 'plain' },
      ...SIDE_KEYS.map((k): Line => ({ text: `${METRIC_LABELS[k]}: ${m[k] ?? '-'}`, tone: k === 'tool_errors' && m[k] ? 'error' : 'plain' }))];
  };
  const pickerRows = (rows: number): string[] => {
    if (!picker) return [];
    const { index, models } = picker;
    if (!models) return [T.modelLoading, 'Esc cancel'];
    const count = Math.min(7, rows - 6, models.length);
    const start = Math.max(0, Math.min(index - Math.floor(count / 2), models.length - count));
    return [T.modelTitle, ...models.slice(start, start + count).map((m, i) =>
      `${start + i === index ? '>' : ' '} ${m.id === o.provider.model ? '*' : ' '} ${m.context || m.input ? ' ' : '?'} ${m.id}`),
      picker.error ?? T.modelPosition(index + 1, models.length)];
  };
  const paint = () => {
    timer = undefined;
    const { columns: cols, rows } = output;
    if (top !== undefined && top >= lastTop()) top = undefined; // a resize can make the whole chat fit
    const below = top === undefined ? 0 : chatRows(chat, cols) - top - bodyRows(cols, rows);
    const view: View = { head: ` YASH | ${o.sessionId} | ${config.provider_name.trim() || o.provider.api} | ${o.provider.model} | ${o.cwd}`, side: side(), chat, top,
      hint: below > 0 ? T.tuiScrolled(below) : T.tuiHint, input: (pending ? T.tuiApprove : busy ? T.tuiBusy : T.tuiPrompt) + text };
    const lines = frame(view, cols, rows);
    const box = picker ? pickerRows(rows) : commandsOpen() ? [T.commandTitle,
      ...COMMANDS.map((cmd, i) => (i === commandIndex ? '> ' : '  ') + cmd + '  ' + T.commandLabels[cmd])] : undefined;
    // Synchronized output (DEC 2026): terminals that know it show the frame at once; the rest ignore the mode.
    output.write('\x1b[?2026h' + lines.map((l, i) => `\x1b[${i + 1};1H${l}`).join('') +
      (box ? floatingBox(box, cols, rows) : '') + `\x1b[${rows - 1};${Math.min(width(visible(view.input)) + 1, cols)}H\x1b[?2026l`);
  };
  const draw = () => { timer ??= setTimeout(paint, FRAME_MS); };
  const say = (line: Line) => { current = null; chat.push(line); draw(); };

  const approve = (tool: string, args: Record<string, unknown>) => new Promise<Approval>((resolve) => {
    say({ text: T.tuiAsk(tool), tone: 'ask' });
    say({ text: JSON.stringify(args, null, 2), tone: 'dim' });
    pending = (a) => { pending = null; say({ text: a === 'allowed' ? 'y' : 'n', tone: 'ask' }); resolve(a); };
  });

  const modelNotice = (text: string, tone: Line['tone']) => { top = undefined; say({ text, tone }); };
  const loadCatalog = () => catalogRequest ??= o.provider.listModels!(catalogAbort.signal).then((models) => {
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
    const { provider } = o;
    if (!provider.listModels || !provider.selectModel) return modelNotice(T.modelUnsupported, 'error');
    const state = picker = { index: 0 };
    draw();
    try {
      const models = modelCatalog ?? await loadCatalog();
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
    if (!models || output.columns < MIN_COLS || output.rows < MIN_ROWS) return;
    const delta = SCROLL[key]?.(7);
    if (delta) {
      picker.error = undefined;
      const step = Math.abs(delta) === LINE ? Math.sign(delta) : delta;
      picker.index = Math.max(0, Math.min(models.length - 1, index + step));
    }
    if (key === '\r' || key === '\n') {
      const model = models[index];
      try {
        o.provider.selectModel!(model);
      } catch {
        picker.error = T.modelUnknownContext;
        return;
      }
      picker = undefined;
      startupModel = undefined;
      config = { ...config, model: model.id };
      contextUsage = undefined;
      modelNotice(T.modelChanged(model.id), 'ok');
    }
  };

  const turn = async (prompt: string) => {
    busy = true;
    controller = new AbortController();
    say({ text: T.tuiPrompt + prompt, tone: 'plain' });
    try {
      const r = await runTurn({
        ...o, config, approve, signal: controller.signal,
        onContextUsage: (usage) => { contextUsage = usage; draw(); },
        onDelta: (t) => { if (!current) chat.push((current = { text: '', tone: 'plain' })); current.text += t; draw(); },
        onEvent: (type, p) => {
          if (type === 'tool/call') say({ text: `> tool ${p.name} ${short(p.arguments)}`, tone: 'tool' });
          if (type === 'tool/result') say({ text: T.toolResult(!p.is_error, p.content.length) + (p.is_error ? ': ' + short(p.content) : ''), tone: p.is_error ? 'error' : 'ok' });
        },
      }, prompt);
      say({ text: T.turnEnd(r.reason, r.detail, r.steps), tone: r.reason === 'done' ? 'ok' : 'error' });
    } catch (e) {
      say({ text: 'error: ' + (e instanceof Error ? e.message : String(e)), tone: 'error' });
    }
    say({ text: '', tone: 'plain' });
    busy = false;
    applyStartupModel();
  };

  return new Promise<void>((resolve) => {
    let closed = false;
    const restore = () => {
      if (closed) return;
      closed = true;
      picker = undefined;
      catalogAbort.abort();
      clearTimeout(timer);
      input.off('data', onKey);
      output.off('resize', draw);
      process.off('exit', restore);
      output.write('\x1b[?1007l\x1b[?25h\x1b[?1049l');
      input.setRawMode(false);
      input.pause();
      resolve();
    };
    const onKey = (chunk: string) => {
      for (let i = 0; i < chunk.length;) {
        if (chunk[i] === '\x1b') { // scroll keys; any other sequence (function keys) is skipped whole, never typed
          const seq = ESCAPE.exec(chunk.slice(i))![0];
          i += seq.length;
          if (picker) { pickerKey(seq); continue; }
          const rows = SCROLL[seq];
          if (commandsOpen()) {
            if (seq === '\x1b') text = '';
            else if (rows) commandIndex = Math.max(0, Math.min(COMMANDS.length - 1, commandIndex + Math.sign(rows(1))));
          } else if (rows) scroll(rows(Math.max(1, bodyRows(output.columns, output.rows) - 1)));
          continue;
        }
        const c = String.fromCodePoint(chunk.codePointAt(i)!);
        i += c.length;
        if (picker) { pickerKey(c); continue; }
        if (c === '\x03') { // Ctrl+C: cancel the running turn; quit when idle
          if (!busy) return restore();
          pending?.('rejected');
          controller.abort();
        } else if (c === '\x04') { if (!busy) return restore(); }
        else if (pending) pending(c === 'y' || c === 'Y' ? 'allowed' : 'rejected'); // fail-closed: any other key is "no"
        else if (c === '\r' || c === '\n') {
          if (commandsOpen() && (output.columns < MIN_COLS || output.rows < MIN_ROWS)) continue;
          const line = commandsOpen() ? COMMANDS[commandIndex] : text.trim();
          if (busy || !line) continue;
          text = '';
          if (line === '/commands') { text = '/'; commandIndex = 0; continue; }
          if (line === '/exit') return restore();
          if (line === '/model') { void openPicker(); continue; }
          if (/^\/approve(?:\s|$)/.test(line)) {
            const mode = line.slice('/approve'.length).trim();
            top = undefined;
            if (isApprovalMode(mode)) config = { ...config, approval: mode };
            if (!mode || isApprovalMode(mode)) say({ text: T.approvalMode(config.approval), tone: 'ok' });
            if (!isApprovalMode(mode)) say({ text: T.approvalUsage, tone: 'dim' });
            continue;
          }
          void turn(line);
        } else if (c === '\x7f' || c === '\b') text = [...text].slice(0, -1).join('');
        else if (c >= ' ') text += c;
        if (commandsOpen()) commandIndex = 0;
      }
      draw();
    };
    process.once('exit', restore); // a crash still gives the user their terminal back
    output.write('\x1b[?1049h\x1b[?1007h\x1b[2J');
    input.setRawMode(true);
    input.setEncoding('utf8');
    input.on('data', onKey);
    input.resume();
    output.on('resize', draw);
    draw();
    if (o.provider.listModels && o.provider.selectModel) {
      void loadCatalog().then((models) => {
        startupModel = models.find((model) => model.id === o.provider.model);
        applyStartupModel();
      }).catch(() => {}); // discovery is optional; /model can retry
    }
  });
}
