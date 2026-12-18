import { resolve } from 'node:path';
import type { Config } from './config.ts';
import type { EventRow, Store } from './db.ts';
import { T } from './text.ts';

export type ChatCommandContext = {
  cwd: string;
  configPath?: string;
  dbPath: string;
  config: Config;
  store: Store;
  sessionId?: string;
};
export type ChatCommandResult = { handled: boolean; text?: string; prompt?: string };
type Command = { name: string; summary: string; syntax?: string; support: 'local' | 'dispatch' | 'tui' };

// One typed catalog drives help and documents where each command is handled.
export const CHAT_COMMANDS: readonly Command[] = [
  { name: '/approve', summary: 'Show or change approval mode', syntax: '/approve [ask|smart|allow|disable]', support: 'dispatch' },
  { name: '/attach', summary: 'Attach a JPEG, PNG, or UTF-8 text file to the next prompt (interactive chat)', syntax: '/attach <path>', support: 'dispatch' },
  { name: '/autopilot', summary: 'Run reviewed PLAN.json after confirmation', support: 'tui' },
  { name: '/commands', summary: 'Open the command menu', support: 'tui' },
  { name: '/context', summary: T.contextSummary, support: 'local' },
  { name: '/detach', summary: 'Remove the pending attachment (interactive chat)', support: 'dispatch' },
  { name: '/exit', summary: 'Quit chat', support: 'dispatch' },
  { name: '/git', summary: 'Refresh worktree after confirmation', support: 'tui' },
  { name: '/help', summary: 'Show command help', syntax: '/help [command|config]', support: 'local' },
  { name: '/layout', summary: 'Choose a screen layout', syntax: '/layout [classic|refresh|zen|cockpit]', support: 'tui' },
  { name: '/load', summary: 'Load a workspace session', syntax: '/load <id-or-name>', support: 'dispatch' },
  { name: '/log', summary: 'Summarize the latest turn', syntax: '/log [session-id]', support: 'local' },
  { name: '/model', summary: 'Choose a model', support: 'tui' },
  { name: '/name', summary: 'Name this session', syntax: '/name <name>', support: 'dispatch' },
  { name: '/new', summary: 'Start a new session', support: 'dispatch' },
  { name: '/retry', summary: 'Continue the last turn if it was interrupted (cut-off reply, cancel, crash, step limit)', support: 'local' },
  { name: '/save', summary: 'Save a named marker in the session’s local SQLite history (not an export or backup)', support: 'dispatch' },
  { name: '/sessions', summary: 'List workspace sessions', support: 'dispatch' },
  { name: '/status', summary: 'Show current workspace and session status', support: 'local' },
  { name: '/themes', summary: 'Choose a color theme', support: 'tui' },
];

const safe = (value: unknown) => String(value ?? '')
  .replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]')
  .replace(/\b(sk-[A-Za-z0-9_-]{16,}|AKIA[A-Z0-9]{16}\b|gh[pousr]_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._~+\/-]{16,})/g, '[REDACTED]');
const line = (command: Command) => `${command.syntax ?? command.name} — ${command.summary}${command.support === 'tui' ? ' (TUI only)' : ''}`;
function help(arg: string, c: ChatCommandContext): string {
  if (arg === 'config') return `Effective configuration\nConfig: ${c.configPath ? safe(c.configPath) : 'no config file (defaults)'}\nPrecedence: command-line flags > config file > defaults\nDatabase: ${safe(c.dbPath)}\nModel: ${safe(c.config.model)}\nApproval: ${safe(c.config.approval)}`;
  if (arg) {
    const topic = arg.startsWith('/') ? arg : `/${arg}`;
    const found = CHAT_COMMANDS.find((x) => x.name === topic);
    return found ? line(found) : `Unknown help topic: ${safe(arg)}`;
  }
  return CHAT_COMMANDS.map(line).join('\n') + '\nUse /help config for effective configuration details.';
}
function scopedSession(c: ChatCommandContext, id?: string) {
  if (!id) return undefined;
  const session = c.store.session(id);
  return session && resolve(session.cwd) === resolve(c.cwd) ? session : undefined;
}
function latestTurn(events: EventRow[]): EventRow[] | undefined {
  const start = events.findLastIndex((e) => e.type === 'turn/start');
  if (start >= 0) return events.slice(start + 1);
}
const RETRYABLE = new Set<unknown>(['provider_error', 'length', 'cancelled', 'interrupted', 'max_steps']);
const KNOWN_REASONS = new Set(['done', 'blocked', 'no_status', 'max_steps', 'stuck', 'length', 'provider_error', 'memory_error', 'cancelled', 'interrupted']);
function summarize(events: EventRow[]): string {
  const turn = latestTurn(events);
  if (!turn) return 'Latest turn: not started\nTool errors: 0\nUnknown effects: 0';
  const end = turn.findLast((e) => e.type === 'turn/end');
  const reason = end?.payload?.reason;
  const state = end ? (KNOWN_REASONS.has(reason) ? reason : 'ended') : 'in progress';
  const errors = turn.filter((e) => e.type === 'tool/result' && e.payload?.is_error === true).length;
  const unknown = turn.filter((e) => e.type === 'tool/result' && e.payload?.meta?.unknown === true).length;
  return [`Latest turn: ${state}`, `Tool errors: ${errors}`, `Unknown effects: ${unknown}`].join('\n');
}
export function handleChatCommand(input: string, context: ChatCommandContext): ChatCommandResult {
  if (input.startsWith('//')) return { handled: false, prompt: input.slice(1) };
  if (!input.startsWith('/') || /^\/[\w.-]+\/.+/.test(input)) return { handled: false, prompt: input };
  const match = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(input);
  if (!match) return { handled: true, text: `Unknown command: ${safe(input.split(/\s/)[0])}. Use /help.` };
  const [, name, raw = ''] = match;
  const commandName = `/${name}`;
  const command = CHAT_COMMANDS.find((x) => x.name === commandName);
  if (!command) return { handled: true, text: `Unknown command: ${safe(commandName)}. Use /help.` };
  if ((command.support === 'tui' || commandName === '/exit') && raw.trim()) return { handled: true, text: `Usage: ${commandName}` };
  if (commandName === '/help') return { handled: true, text: help(raw.trim(), context) };
  if (commandName === '/context') {
    if (raw.trim()) return { handled: true, text: T.contextUsageCommand };
    const session = scopedSession(context, context.sessionId);
    const request = session && context.store.events(session.id).findLast(e => e.type === 'request/header')?.payload;
    const stats = request?.context;
    if (!stats?.source_estimates) return { handled: true, text: T.contextNoRequest };
    const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : '?';
    const sources = ['system', 'user', 'assistant', 'tool', 'attachments', 'schemas']
      .map(source => `${source}: ${count(stats.source_estimates[source])}`).join(', ');
    const tools = Array.isArray(request.tools) ? request.tools.filter((name: unknown) => typeof name === 'string' && /^[\w-]+$/.test(name)).join(', ') : '';
    const usage = stats.usage;
    return { handled: true, text: T.contextReport(sources, tools, count(stats.dropped_messages),
      usage ? [count(usage.estimated), count(usage.budget)] : undefined) };
  }
  if (commandName === '/retry') {
    // Read from stored events, so it works after /load or --session; recover() has already closed a crashed turn.
    if (raw.trim()) return { handled: true, text: 'Usage: /retry' };
    const session = scopedSession(context, context.sessionId);
    const reason = session && context.store.events(session.id).findLast((e) => e.type === 'turn/end')?.payload?.reason;
    if (!RETRYABLE.has(reason)) return { handled: true, text: T.nothingToRetry };
    return { handled: false, prompt: T.retryPrompt(reason) };
  }
  if (commandName === '/status') {
    const session = scopedSession(context, context.sessionId);
    return { handled: true, text: `Workspace: ${safe(context.cwd)}\nSession: ${session?.id ?? 'no current session'}\nModel: ${safe(context.config.model)}\nApproval: ${safe(context.config.approval)}\n${session ? summarize(context.store.events(session.id)).split('\n')[0] : 'Latest turn: unavailable'}\nDatabase: ${safe(context.dbPath)}` };
  }
  if (commandName === '/log') {
    const id = raw.trim() || context.sessionId;
    if (!id) return { handled: true, text: 'No current session.' };
    const session = scopedSession(context, id);
    if (!session) return { handled: true, text: 'Session not found in this workspace.' };
    return { handled: true, text: summarize(context.store.events(session.id)) };
  }
  return { handled: false, prompt: input };
}
