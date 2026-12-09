// Full-screen chat (sketch C): alternate screen, raw keys, side panel with live metrics. Used only when both ends are a TTY;
// pipes and --json keep the line mode in src/cli.ts, so agents and scripts never see escape codes.
import { runTurn, type RunOpts } from './loop.ts';
import { sessionMetrics } from './metrics.ts';
import { bodyRows, chatRows, frame, width, type Line, type View } from './screen.ts';
import { METRIC_LABELS, T, visible } from './text.ts';
import type { Approval } from './tools.ts';

export type TermIn = {
  setRawMode(raw: boolean): unknown; setEncoding(enc: 'utf8'): unknown; resume(): unknown; pause(): unknown;
  on(event: 'data', f: (s: string) => void): unknown; off(event: 'data', f: (s: string) => void): unknown;
};
export type TermOut = {
  columns: number; rows: number; write(s: string): unknown;
  on(event: 'resize', f: () => void): unknown; off(event: 'resize', f: () => void): unknown;
};
export type TuiOpts = Omit<RunOpts, 'approve' | 'signal' | 'onDelta' | 'onEvent'>;

const SIDE_KEYS = ['turns', 'steps', 'tool_calls', 'tool_errors', 'approvals_denied', 'prompt_tokens', 'completion_tokens', 'usage_missing'];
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
  let controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let top: number | undefined; // first chat row shown while scrolled up; undefined follows the newest output

  const lastTop = () => Math.max(0, chatRows(chat, output.columns) - bodyRows(output.columns, output.rows));
  const scroll = (rows: number) => {
    const next = Math.min(lastTop(), Math.max(0, (top ?? lastTop()) + rows));
    top = next >= lastTop() ? undefined : next; // back at the bottom: follow new output again
  };

  const side = (): Line[] => {
    const m = sessionMetrics(o.store, o.sessionId) as unknown as Record<string, number | null>;
    return [{ text: 'session', tone: 'dim' }, { text: o.sessionId, tone: 'plain' }, { text: o.provider.model, tone: 'plain' }, { text: '', tone: 'plain' },
      ...SIDE_KEYS.map((k): Line => ({ text: `${METRIC_LABELS[k]}: ${m[k] ?? '-'}`, tone: k === 'tool_errors' && m[k] ? 'error' : 'plain' }))];
  };
  const paint = () => {
    timer = undefined;
    const { columns: cols, rows } = output;
    if (top !== undefined && top >= lastTop()) top = undefined; // a resize can make the whole chat fit
    const below = top === undefined ? 0 : chatRows(chat, cols) - top - bodyRows(cols, rows);
    const view: View = { head: ` YASH | ${o.sessionId} | ${o.provider.model} | ${o.cwd}`, side: side(), chat, top,
      hint: below > 0 ? T.tuiScrolled(below) : T.tuiHint, input: (pending ? T.tuiApprove : busy ? T.tuiBusy : T.tuiPrompt) + text };
    const lines = frame(view, cols, rows);
    // Synchronized output (DEC 2026): terminals that know it show the frame at once; the rest ignore the mode.
    output.write('\x1b[?2026h' + lines.map((l, i) => `\x1b[${i + 1};1H${l}`).join('') +
      `\x1b[${rows - 1};${Math.min(width(visible(view.input)) + 1, cols)}H\x1b[?2026l`);
  };
  const draw = () => { timer ??= setTimeout(paint, FRAME_MS); };
  const say = (line: Line) => { current = null; chat.push(line); draw(); };

  const approve = (tool: string, args: Record<string, unknown>) => new Promise<Approval>((resolve) => {
    say({ text: T.tuiAsk(tool), tone: 'ask' });
    say({ text: JSON.stringify(args, null, 2), tone: 'dim' });
    pending = (a) => { pending = null; say({ text: a === 'allowed' ? 'y' : 'n', tone: 'ask' }); resolve(a); };
  });

  const turn = async (prompt: string) => {
    busy = true;
    controller = new AbortController();
    say({ text: T.tuiPrompt + prompt, tone: 'plain' });
    try {
      const r = await runTurn({
        ...o, approve, signal: controller.signal,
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
  };

  return new Promise<void>((resolve) => {
    let closed = false;
    const restore = () => {
      if (closed) return;
      closed = true;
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
          const rows = SCROLL[seq];
          if (rows) scroll(rows(Math.max(1, bodyRows(output.columns, output.rows) - 1)));
          continue;
        }
        const c = String.fromCodePoint(chunk.codePointAt(i)!);
        i += c.length;
        if (c === '\x03') { // Ctrl+C: cancel the running turn; quit when idle
          if (!busy) return restore();
          pending?.('rejected');
          controller.abort();
        } else if (c === '\x04') { if (!busy) return restore(); }
        else if (pending) pending(c === 'y' || c === 'Y' ? 'allowed' : 'rejected'); // fail-closed: any other key is "no"
        else if (c === '\r' || c === '\n') {
          const line = text.trim();
          if (busy || !line) continue;
          text = '';
          if (line === '/exit') return restore();
          void turn(line);
        } else if (c === '\x7f' || c === '\b') text = [...text].slice(0, -1).join('');
        else if (c >= ' ') text += c;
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
  });
}
