#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface, type Interface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { anthropic } from './anthropic.ts';
import { runAutopilot } from './autopilot.ts';
import { isApprovalMode, loadConfig, type Config } from './config.ts';
import { Store } from './db.ts';
import { METRIC_LABELS, REASONS, T, choicePrompt, questionLines, showDate, visible } from './text.ts';
import { recover, reviewApproval, runTurn, sessionCommand, startSession, type RunOpts } from './loop.ts';
import { sessionMetrics } from './metrics.ts';
import { openai } from './openai.ts';
import { HttpProvider, ScriptedProvider, type Wire } from './provider.ts';
import { approvalKey, approvalLabel, detectCliTools, needsStorageConfirmation, type Approval, type AskUser } from './tools.ts';
import { runTui } from './tui.ts';
import { handleChatCommand } from './chat-commands.ts';
import type { Attachment, Provider } from './types.ts';
import { attachmentCommand, attachmentLabel } from './attachments.ts';
import { isKeyName, openSecrets, resolveKey } from './secrets.ts';
import { searchTargets } from './web-search.ts';

const WIRES: Record<string, Wire> = { openai, anthropic };

function fail(message: string): never {
  writeSync(2, message + '\n');
  process.exit(1);
}

const OPTIONS = {
  session: { type: 'string' }, db: { type: 'string' }, cwd: { type: 'string' }, script: { type: 'string' }, config: { type: 'string' },
  'max-steps': { type: 'string' }, json: { type: 'boolean', default: false }, yes: { type: 'boolean', default: false },
  engine: { type: 'string' }, bun: { type: 'boolean', default: false }, node: { type: 'boolean', default: false },
  autopilot: { type: 'boolean', default: false }, 'plan-sha256': { type: 'string' },
  help: { type: 'boolean', short: 'h', default: false },
} as const;
let args;
try {
  args = parseArgs({ allowPositionals: true, options: OPTIONS });
} catch {
  fail(T.usage); // an unknown flag is a usage error, not a stack trace
}
const { values: flag, positionals } = args;
if (flag.engine !== undefined && !['node', 'bun'].includes(flag.engine)) {
  fail(`error: invalid engine "${visible(flag.engine)}"; expected node | bun.`);
}
const isBun = process.versions.bun !== undefined;
const requestedEngine = flag.bun || flag.engine === 'bun' ? 'bun' : flag.node || flag.engine === 'node' ? 'node' : undefined;
if (requestedEngine && ((requestedEngine === 'bun' && !isBun) || (requestedEngine === 'node' && isBun))) {
  const { spawnSync } = await import('node:child_process');
  const result = spawnSync(requestedEngine, [process.argv[1], ...process.argv.slice(2)], { stdio: 'inherit' });
  process.exit(result.status ?? 0);
}
if (flag.help) {
  process.stdout.write(T.usage + '\n');
  process.exit(0);
}
// Short forms: `yash` is chat; `yash "some task"` is run. A task that is exactly a command word needs `yash run "..."`.
const COMMANDS = ['run', 'chat', 'sessions', 'log', 'metrics', 'config', 'keys'];
const short_form = positionals.length === 0 ? ['chat'] : COMMANDS.includes(positionals[0]) ? positionals : ['run', positionals.join(' ')];
const [command, argument] = short_form;
const print = (s: string) => process.stdout.write(s + '\n');
const short = (s: string) => { const v = visible(s).replace(/\n/g, ' '); return v.length > 100 ? v.slice(0, 100) + '…' : v; };

if (flag.autopilot && (command !== 'run' || (argument !== undefined && !argument.trim()) || short_form.length > 2 || !flag.yes || flag.session !== undefined)) fail(T.autopilotUsage);
const planSha256 = flag['plan-sha256']?.toLowerCase();
if (flag['plan-sha256'] !== undefined && (!flag.autopilot || argument !== undefined || !/^[0-9a-f]{64}$/.test(planSha256!))) fail(T.autopilotUsage);
if (command === 'run' && !flag.autopilot && !argument) fail(T.usage);

const cwd = resolve(flag.cwd ?? process.cwd());

// Reads one secret line: hidden raw-mode input on a terminal, otherwise stdin up to the first newline. Never from argv.
async function readSecret(name: string): Promise<string | undefined> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stdin as AsyncIterable<Buffer>) {
      chunks.push(chunk);
      size += chunk.length;
      if (chunk.includes(10) || size > 65536) break;
    }
    const text = Buffer.concat(chunks).toString('utf8');
    const end = text.indexOf('\n');
    return (end < 0 ? text : text.slice(0, end)).replace(/\r$/, '');
  }
  writeSync(2, T.keyPrompt(name));
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  let value = '';
  try {
    return await new Promise<string | undefined>((done) => {
      const onData = (s: string) => {
        for (const c of s) {
          if (c === '\r' || c === '\n' || c === '\x04') { stdin.off('data', onData); return done(value); }
          if (c === '\x03' || c === '\x1b') { stdin.off('data', onData); return done(undefined); }
          if (c === '\x7f' || c === '\b') value = [...value].slice(0, -1).join('');
          else if (c >= ' ') value += c;
        }
      };
      stdin.on('data', onData).resume();
    });
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
    writeSync(2, '\n');
  }
}

if (command === 'keys') {
  const [, action, name, ...extra] = positionals;
  const named = action === 'set' || action === 'remove';
  if (extra.length || (named ? name === undefined : action !== 'list' || name !== undefined)) fail(T.keysUsage);
  if (named && !isKeyName(name)) fail('error: invalid key name; use letters, digits, and underscores (at most 64, not starting with a digit).');
  const secrets = openSecrets({ cwd });
  try {
    if (action === 'list') {
      const names = await secrets.names();
      if (names.length) writeSync(1, names.join('\n') + '\n');
    } else if (action === 'remove') {
      if (!await secrets.remove(name)) fail(T.keyMissing(name));
      writeSync(2, T.keyRemoved(name) + '\n');
    } else {
      const value = await readSecret(name);
      if (value === undefined) fail(T.keyCancelled);
      await secrets.set(name, value);
      writeSync(2, T.keySaved(name) + '\n');
    }
  } catch (e) {
    fail('error: ' + (e as Error).message); // store messages are fixed text without values
  }
  process.exit(0);
}

// Precedence: flag > config file > default. The default file sits next to the harness, never in the workspace:
// a workspace is untrusted content, and base_url decides where the API key is sent.
const harnessConfig = join(import.meta.dirname, '..', 'yash.config.json');
const configPath = flag.config ? resolve(flag.config) : existsSync(harnessConfig) ? harnessConfig : undefined;
let config: Config;
try {
  config = loadConfig(configPath, flag['max-steps'] === undefined ? {} : { max_steps: Number(flag['max-steps']) });
} catch (e) {
  fail((e as Error).message);
}
if (!Object.hasOwn(WIRES, config.api)) fail(T.configBadValue('api', Object.keys(WIRES).join(' | ')));
if (flag.yes) config = { ...config, approval: 'allow' };

const dbPath = resolve(flag.db ?? join(cwd, '.yash', 'yash.db'));
function openStore(): Store {
  mkdirSync(dirname(dbPath), { recursive: true });
  return new Store(dbPath);
}
const store = command === 'config' ? null : openStore(); // printing the config creates no database

// Resolved once, only when a model request is possible; resolveKey opens the key store only when the variable is unset.
const keyEnv = config.default_provider ? config.providers![config.default_provider].api_key_env : 'YASH_API_KEY';
const keyDefault = config.default_provider === 'lmstudio' ? 'lm-studio' : '';
const apiKey = (command === 'run' || command === 'chat') && !flag.script && config.base_url && keyEnv
  ? await resolveKey(keyEnv, { fallback: keyDefault, cwd }) : keyDefault;

function makeProvider(allowUnavailable = false): Provider {
  if (flag.script) return new ScriptedProvider(JSON.parse(readFileSync(flag.script, 'utf8')));
  const env = keyEnv, key = apiKey;
  const unavailable = !config.base_url || (!config.model && !allowUnavailable) ? T.noConfig : env && !key ? T.noKey(env) : undefined;
  if (unavailable) {
    if (!allowUnavailable) fail(unavailable);
    return {
      api: config.api, model: config.model ?? '',
      async complete() { throw new Error(unavailable); },
    };
  }
  return new HttpProvider(WIRES[config.api], config, key);
}

function summary(type: string, p: any): string {
  if (type === 'tool/call') return `${short(p.name)} ${short(p.arguments)}`;
  if (type === 'tool/result') return `${short(p.name)} ${p.is_error ? 'error' : 'ok'}: ${short(p.content)}`;
  if (type === 'turn/end') return `${REASONS[p.reason] ?? short(p.reason)}${p.detail ? ': ' + short(p.detail) : ''}`;
  if (type === 'request/header') return `step ${p.step}, ${p.request_chars} chars`;
  if (type === 'assistant/message' || type === 'assistant/attempt') return short(p.content) + (p.tool_calls.length ? ` [${p.tool_calls.map((c: any) => c.name).join(', ')}]` : '');
  if (type === 'autopilot/plan') return short(p.brief);
  if (type === 'autopilot/task') return `${p.task} ${short(p.status)}: ${short(p.goal)}`;
  if (type === 'autopilot/check') return `${p.task ?? 'final'} ${short(p.status)}: ${short(p.command)}`;
  if (type === 'autopilot/end') return `${T.autopilotProgress(p.completed_tasks, p.total_tasks)} ${short(p.reason)}: ${short(p.detail)}`;
  return short(p.content ?? '');
}

if (!store) {
  print(JSON.stringify(config, null, 2));
} else if (command === 'sessions') {
  const rows = store.sessions();
  if (flag.json) print(JSON.stringify(rows));
  // the database lives in the workspace, so everything read back from it is untrusted text
  else for (const s of rows) print(visible(`${s.id}  ${showDate(s.created_at)}  ${s.model}  ${s.cwd}`));
} else if (command === 'log' || command === 'metrics') {
  const id = argument ?? store.sessions().at(-1)?.id; // no id: the latest session of this workspace
  if (!id) fail(T.noSessions);
  if (!store.session(id)) fail(T.noSession(visible(id)));
  if (command === 'log') {
    const events = store.events(id);
    if (flag.json) print(JSON.stringify(events));
    else for (const e of events) print(`${e.seq}  ${showDate(e.ts)}  ${visible(e.type)}  ${summary(e.type, e.payload)}`);
  } else {
    const m = sessionMetrics(store, id) as Record<string, any>;
    if (flag.json) print(JSON.stringify(m));
    else {
      for (const [key, label] of Object.entries(METRIC_LABELS)) print(`${label}: ${m[key] === null ? '-' : m[key]}`);
      for (const [reason, n] of Object.entries(m.end_reasons)) print(`ended "${REASONS[reason] ?? visible(reason)}": ${n}`);
      for (const t of m.tools) print(`tool ${visible(t.name)}: ${t.calls} calls, ${t.errors} errors, ${t.ms} ms`);
    }
  }
} else {
  let provider: Provider | undefined = command === 'run' ? makeProvider() : undefined;
  const getProvider = () => provider ??= makeProvider();
  const cliTools = detectCliTools();
  let sessionId = flag.session;
  if (sessionId) {
    const existing = store.session(sessionId);
    if (!existing) fail(T.noSession(visible(sessionId)));
    // A session keeps its workspace, but the stored path is data from a file the workspace controls:
    // resuming elsewhere would let a planted database point the tools at another directory.
    if (resolve(existing.cwd) !== cwd) fail(T.otherWorkspace(visible(existing.cwd)));
    if (recover(store, sessionId)) process.stderr.write(T.recovered + '\n');
  } else {
    sessionId = startSession(store, config.model ?? '', cwd);
  }

  const banner = T.session(sessionId) + (configPath ? '\n' + T.configFrom(configPath) : '') + '\n';
  let rl: Interface | undefined;
  let controller = new AbortController();
  let busy = false;
  const interrupt = () => { if (busy) controller.abort(); else process.exit(130); };
  process.on('SIGINT', interrupt);

  const grants = new Set<string>();
  const choose = async (message: string, count: number, signal: AbortSignal, approval = false) => {
    if (!process.stdin.isTTY || signal.aborted) return;
    rl ??= createInterface({ input: process.stdin, output: process.stderr }).on('SIGINT', interrupt);
    const menu = new AbortController();
    const reader = rl;
    const close = () => menu.abort();
    reader.once('close', close);
    try {
      const answer = (await reader.question(message, { signal: AbortSignal.any([signal, menu.signal]) })).trim().toLowerCase();
      if (approval && (answer === 'y' || answer === 'n')) return answer === 'y' ? 1 : 3;
      if (/^[1-9]$/.test(answer) && Number(answer) <= count) return Number(answer);
    } catch (e) {
      if (!signal.aborted && !menu.signal.aborted) throw e;
    } finally { reader.off('close', close); }
  };
  const askUser: AskUser = (question, options) => choose(`\n${questionLines(question, options).join('\n')}\n${choicePrompt(options.length)}`, options.length, controller.signal);
  const approve = async (tool: string, args: Record<string, unknown>, input: string): Promise<Approval> => {
    if (!process.stdin.isTTY) return 'unavailable';
    const signal = controller.signal;
    if (needsStorageConfirmation(tool, args)) {
      const message = `\n${visible(T.memoryApproval(tool, args))}\n${choicePrompt(2)}`;
      return await choose(message, 2, signal) === 1 && !signal.aborted ? 'allowed' : 'rejected';
    }
    const key = approvalKey(tool, args);
    if (signal.aborted) return 'rejected';
    if (grants.has(key)) return 'allowed';
    const review = config.approval === 'smart' ? await reviewApproval(getProvider(), input, tool, args, signal) : undefined;
    const choice = await choose(T.approve(visible(tool === 'web_search' ? searchTargets(config) : approvalLabel(config, tool)), visible(JSON.stringify(args, null, 2)), review), 3, signal, true);
    if (signal.aborted) return 'rejected';
    if (choice === 2) grants.add(key);
    return choice === 1 || choice === 2 ? 'allowed' : 'rejected';
  };

  let attached: Attachment | undefined;
  const turn = async (input: string) => {
    const attachment = attached;
    attached = undefined;
    controller = new AbortController();
    busy = true;
    const opts: RunOpts = {
      store, provider: getProvider(), sessionId: sessionId!, cwd, askUser, approve: (tool, args) => approve(tool, args, input), config, cliTools, runtimePaths: { configPath, dbPath }, signal: controller.signal,
      // ponytail: escaped per piece; an escape split across two pieces still prints as text, never as a control
      onDelta: flag.json || flag.autopilot ? undefined : (t) => process.stdout.write(visible(t)),
      onEvent: flag.json ? undefined : (type, p) => {
        if (type === 'tool/call') process.stderr.write(T.toolCall(p.name, short(p.arguments)) + '\n');
        if (type === 'tool/result') process.stderr.write(T.toolResult(!p.is_error, p.content.length) + '\n');
        if (type.startsWith('autopilot/') && type !== 'autopilot/start') process.stderr.write(`\n${type} ${summary(type, p)}\n`);
      },
    };
    const result = await (flag.autopilot ? runAutopilot(opts, input, { sha256: planSha256 }) : runTurn(opts, input, attachment)).finally(() => { busy = false; });
    if (flag.json) print(JSON.stringify({ session_id: sessionId, ...result }));
    else {
      process.stdout.write(flag.autopilot ? visible(result.text) + '\n' : '\n');
      process.stderr.write(T.turnEnd(result.reason, result.detail, result.steps) + '\n');
    }
    return result;
  };

  if (command === 'run') {
    if (!flag.json) process.stderr.write(banner);
    if (flag.autopilot) process.stderr.write(T.autopilotWarning + '\n');
    const result = await turn(argument);
    rl?.close();
    process.exitCode = result.reason === 'done' ? 0 : 2;
  } else if (process.stdin.isTTY && process.stdout.isTTY && !flag.json) {
    process.off('SIGINT', interrupt); // raw mode delivers Ctrl+C as a key; the full-screen chat handles it
    await runTui(process.stdin, process.stdout, { store, provider: provider ??= makeProvider(true), sessionId: sessionId!, cwd, config, cliTools, runtimePaths: { configPath, dbPath } });
  } else {
    process.stderr.write(banner);
    rl = createInterface({ input: process.stdin, output: process.stderr }).on('SIGINT', interrupt);
    // At end of input rl.question never settles (Node exits 13 with "unsettled top-level await"); 'close' ends the loop instead.
    const closed = new Promise<string>((r) => rl!.once('close', () => r('/exit')));
    const lines = process.stdin.isTTY ? undefined : rl[Symbol.asyncIterator]();
    for (;;) {
      const line = (process.stdin.isTTY ? await Promise.race([rl.question(T.prompt).catch(() => '/exit'), closed])
        : (await lines!.next()).value ?? '/exit').trim();
      if (line === '/exit') break;
      if (!process.stdin.isTTY && /^\/(?:attach(?:\s|$)|detach$)/.test(line)) {
        process.stderr.write('Attachments require interactive chat.\n');
        continue;
      }
      const fileCommand = attachmentCommand(line, cwd, attached);
      if (fileCommand) {
        attached = fileCommand.pending;
        process.stderr.write(visible(fileCommand.message) + '\n');
        continue;
      }
      const escaped = line.startsWith('//');
      if (line === '/model' || line === '/themes' || line === '/commands' || line === '/git') {
        process.stderr.write(`${line} is available in the full-screen chat only.\n`);
        continue;
      }
      const chatCommand = handleChatCommand(line, { cwd, configPath, dbPath, config, store, sessionId });
      if (chatCommand.handled) {
        process.stderr.write(visible(chatCommand.text ?? '') + '\n');
        continue;
      }
      if (escaped) {
        await turn(chatCommand.prompt ?? line.slice(1));
        continue;
      }
      const local = sessionCommand(line, store, cwd, sessionId, config.model ?? '');
      if (local) {
        if (local.next) { grants.clear(); attached = undefined; sessionId = local.next; }
        process.stderr.write(local.message + '\n');
        if (local.loaded && !flag.json) for (const { type, payload } of store.conversation(sessionId)) {
          if (type === 'user/message' && !payload.synthetic) process.stdout.write(T.prompt + visible(payload.content) + '\n' +
            (payload.attachment ? visible(attachmentLabel(payload.attachment)) + '\n' : ''));
          if (type === 'assistant/message' && payload.content) process.stdout.write(visible(payload.content) + '\n');
        }
        continue;
      }
      if (/^\/approve(?:\s|$)/.test(line)) {
        const mode = line.slice('/approve'.length).trim();
        if (isApprovalMode(mode) && process.stdin.isTTY) { grants.clear(); config = { ...config, approval: mode }; }
        const message = !mode ? T.approvalMode(config.approval) + '\n' + T.approvalUsage
          : !isApprovalMode(mode) ? T.approvalUsage
          : process.stdin.isTTY ? T.approvalMode(config.approval) : T.approvalNeedsTty;
        process.stderr.write(message + '\n');
      } else if (line) await turn(line);
    }
    rl.close();
  }
}
store?.close();
