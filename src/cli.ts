#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface, type Interface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { runAutopilot } from './autopilot.ts';
import { DEFAULTS, isApprovalMode, loadConfig, type Config } from './config.ts';
import { Store } from './db.ts';
import { METRIC_LABELS, REASONS, T, choicePrompt, questionLines, showDate, visible } from './text.ts';
import { recover, runTurn, sessionCommand, startSession, type RunOpts } from './loop.ts';
import { sessionMetrics } from './metrics.ts';
import { WIRES, createApprover, makeProvider as createProvider } from './session.ts';
import { detectCliTools, type AskUser } from './tools.ts';
import { runTui } from './tui.ts';
import { handleChatCommand } from './chat-commands.ts';
import type { Attachment, Provider } from './types.ts';
import { attachmentCommand, attachmentLabel } from './attachments.ts';
import { isKeyName, loadRedactions, openSecrets, resolveKey } from './secrets.ts';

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
const COMMANDS = ['run', 'chat', 'sessions', 'log', 'metrics', 'config', 'keys', 'add-provider'];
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

if (command === 'add-provider') {
  if (positionals.length > 1) fail(T.addProviderUsage);
  await addProvider(flag.config ? resolve(flag.config) : harnessConfig);
  process.exit(0);
}

/**
 * Interactive provider setup. Answers come from the terminal (invalid ones are asked again) or, when piped, one per line
 * in prompt order (an invalid one fails). The key goes to the key store, never to the config; the config is written atomically
 * and only after loadConfig accepts the merged result.
 */
async function addProvider(target: string): Promise<void> {
  const tty = process.stdin.isTTY === true;
  let piped: string[] | undefined;
  const pipedLine = async () => {
    if (!piped) {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
        chunks.push(chunk);
        if ((size += chunk.length) > 65536) break;
      }
      piped = Buffer.concat(chunks).toString('utf8').split(/\r?\n/);
    }
    const line = piped.shift();
    if (line === undefined) fail(T.addProviderNoInput);
    return line;
  };
  const ttyLine = async (prompt: string) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    try { return await rl.question(prompt); } finally { rl.close(); }
  };
  // check returns the accepted value or undefined; on a terminal the question repeats, piped input fails.
  const ask = async <V>(prompt: string, check: (answer: string) => V | undefined, invalid: string): Promise<V> => {
    for (;;) {
      if (!tty) writeSync(2, prompt);
      const answer = (tty ? await ttyLine(prompt) : await pipedLine()).trim();
      const value = check(answer);
      if (value !== undefined) { if (!tty) writeSync(2, '\n'); return value; }
      if (!tty) fail(`\n${invalid}`);
      writeSync(2, invalid + '\n');
    }
  };
  const yesNo = (fallback: boolean) => (a: string) => a === '' ? fallback : /^(y|yes)$/i.test(a) ? true : /^(n|no)$/i.test(a) ? false : undefined;

  // Existing file: read as JSON; a missing file starts empty. Invalid JSON stops here, before any prompt.
  let file: Record<string, unknown> = {};
  let original: string | undefined;
  try { original = readFileSync(target, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') fail(T.configUnreadable(target, (e as Error).message)); }
  if (original !== undefined && original.trim()) {
    try { file = JSON.parse(original.replace(/^\uFEFF/, '')); } catch (e) { fail(T.configUnreadable(target, (e as Error).message)); }
    if (!file || typeof file !== 'object' || Array.isArray(file)) fail(T.configNotObject);
  }
  const next = toVersion2(file);
  const providers = next.providers as Record<string, Record<string, string>>;
  const hadProviders = file.config_version === 2 || typeof file.base_url === 'string' && !!file.base_url;

  const id = await ask(T.addProviderId, (a) => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(a) ? a : undefined, T.addProviderBadId);
  if (Object.hasOwn(providers, id) && !await ask(T.addProviderReplace(id), yesNo(false), T.addProviderYesNo)) fail(T.addProviderNotReplaced(id));
  const name = await ask(T.addProviderName(id), (a) => a ? (visible(a) === a && a.length <= 80 ? a : undefined) : id, T.addProviderBadName);
  const api = await ask(T.addProviderApi, (a) => a === '' ? 'openai' : a === 'openai' || a === 'anthropic' ? a : undefined, T.addProviderBadApi);
  const baseUrl = await ask(T.addProviderUrl, (a) => {
    const url = URL.parse(a);
    return url && /^https?:$/.test(url.protocol) && /^https?:\/\/[^/\\?#@\s]/i.test(a) && !url.username && !url.password && !url.search && !url.hash && !a.includes('#') && !a.includes('?')
      ? a.replace(/\/+$/, '') : undefined;
  }, T.addProviderBadUrl);
  const model = await ask(T.addProviderModel, (a) => /^[^\s\p{Cc}]{0,200}$/u.test(a) ? a : undefined, T.addProviderBadModel);
  // The key name: ID uppercased, '-' as '_', a leading '_' if it would start with a digit (environment-variable rules).
  const keyName = `${/^\d/.test(id) ? '_' : ''}${id.toUpperCase().replaceAll('-', '_')}_API_KEY`;
  const key = tty ? await readSecret(keyName) : (writeSync(2, T.keyPrompt(keyName) + '\n'), await pipedLine());
  if (key === undefined) fail(T.keyCancelled);
  const makeDefault = await ask(T.addProviderDefault(!hadProviders), yesNo(!hadProviders), T.addProviderYesNo);

  providers[id] = { provider_name: name, api, base_url: baseUrl, ...(model ? { model } : {}), api_key_env: key ? keyName : '' };
  if (makeDefault || typeof next.default_provider !== 'string' || !Object.hasOwn(providers, next.default_provider)) next.default_provider = id;
  if (id === 'lmstudio') for (const k of Object.keys(next)) if (k.startsWith('lm_studio_')) delete next[k];

  // Validate the exact bytes before anything is stored; the temp file is created exclusively, then renamed over the target.
  const text = JSON.stringify(next, null, 2) + '\n';
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  const { openSync, closeSync, renameSync, rmSync } = await import('node:fs');
  try {
    mkdirSync(dirname(target), { recursive: true });
    const fd = openSync(temp, 'wx');
    try { writeSync(fd, text); } finally { closeSync(fd); }
    loadConfig(temp);
    if (key) await openSecrets({ cwd }).set(keyName, key);
    renameSync(temp, target);
  } catch (e) {
    rmSync(temp, { force: true });
    fail(`error: ${(e as Error).message.replaceAll(temp, target)}; nothing was saved.`); // fixed config and store messages; never the key
  }
  print(T.addProviderSaved(id, target, key ? keyName : ''));

  // Connection probe: the saved provider's model list. A failure only warns; the provider is already saved.
  try {
    const res = await fetch(baseUrl + '/models', { headers: key ? WIRES[api].headers(key) : {}, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    if (!res.ok) { await res.body?.cancel().catch(() => {}); writeSync(2, T.addProviderProbeFailed(`HTTP ${res.status}`) + '\n'); return; }
    const data = (await res.json() as { data?: unknown } | null)?.data;
    if (Array.isArray(data)) print(T.addProviderProbeOk(data.length));
    else writeSync(2, T.addProviderProbeFailed(`HTTP ${res.status}, no model list`) + '\n');
  } catch {
    writeSync(2, T.addProviderProbeFailed('network error, timeout, or invalid reply') + '\n');
  }
}

/**
 * A config file as version 2. Version 1 (or empty): the top-level provider becomes profile 'default' (key YASH_API_KEY) when it has
 * a base URL, LM Studio settings become profile 'lmstudio' (version 2 has no top-level lm_studio_* keys), and every other key is kept.
 */
function toVersion2(file: Record<string, unknown>): Record<string, unknown> {
  if (file.config_version === 2) return { ...file, providers: { ...(file.providers as object ?? {}) } };
  const { config_version: _version, provider_name, api, base_url, model, lm_studio_base_url, lm_studio_provider_name, lm_studio_model, ...rest } = file;
  const providers: Record<string, Record<string, unknown>> = {};
  const str = (v: unknown, fallback: string) => typeof v === 'string' ? v : fallback;
  if (typeof base_url === 'string' && base_url) providers.default = {
    provider_name: str(provider_name, '') || 'default', api: str(api, 'openai'), base_url, ...(model ? { model } : {}), api_key_env: 'YASH_API_KEY' };
  providers.lmstudio = { provider_name: str(lm_studio_provider_name, DEFAULTS.lm_studio_provider_name), api: 'openai',
    base_url: str(lm_studio_base_url, DEFAULTS.lm_studio_base_url), ...(lm_studio_model ? { model: lm_studio_model } : {}) };
  return { config_version: 2, default_provider: Object.keys(providers)[0], providers, ...rest };
}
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
// Every stored key value is redacted from events, before the first append (line mode, full-screen chat, and Autopilot).
if (command === 'run' || command === 'chat') await loadRedactions(undefined, { cwd });

function makeProvider(allowUnavailable = false): Provider {
  try {
    return createProvider(config, { key: apiKey, keyEnv, script: flag.script, allowUnavailable });
  } catch (e) {
    fail((e as Error).message);
  }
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
      for (const [key, label] of Object.entries(METRIC_LABELS)) {
        if (key.startsWith('cache_') && m[key] === null) continue; // only providers with prompt caching report these
        print(`${label}: ${m[key] === null ? '-' : m[key]}`);
      }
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
  // Line mode has no Research mode; turns run as Build.
  const approver = createApprover({ config: () => config, mode: () => 'Build', provider: getProvider,
    choose: process.stdin.isTTY ? (ask, count, signal, approval) => choose(ask.kind === 'storage'
      ? `\n${visible(ask.text)}\n${choicePrompt(2)}` : T.approve(visible(ask.label), visible(ask.args), ask.review), count, signal, approval) : undefined });
  const approve = (tool: string, args: Record<string, unknown>, input: string) => approver.approve(tool, args, input, controller.signal);

  let attached: Attachment | undefined;
  // withAttachment false: the pending attachment stays for the next real prompt (/retry never resends one).
  const turn = async (input: string, withAttachment = true) => {
    const attachment = withAttachment ? attached : undefined;
    if (withAttachment) attached = undefined;
    controller = new AbortController();
    busy = true;
    const opts: RunOpts = {
      store, provider: getProvider(), sessionId: sessionId!, cwd, askUser, approve: (tool, args) => approve(tool, args, input), config, cliTools, runtimePaths: { configPath, dbPath }, signal: controller.signal,
      // ponytail: escaped per piece; an escape split across two pieces still prints as text, never as a control
      onDelta: flag.json || flag.autopilot ? undefined : (t) => process.stdout.write(visible(t)),
      onEvent: flag.json ? undefined : (type, p) => {
        if (type === 'tool/call') process.stderr.write(T.toolCall(p.name, short(p.arguments)) + '\n');
        if (type === 'tool/result') process.stderr.write(T.toolResult(!p.is_error, p.content.length) + '\n');
        if (type === 'tool/result' && p.name === 'visualize' && !p.is_error) process.stdout.write(visible(p.content) + '\n'); // the chart itself is output
        if (type === 'turn/notice') process.stderr.write(visible(p.content) + '\n');
        if (type === 'turn/retry') process.stderr.write('\n' + T.turnRetry(visible(String(p.reason)), p.attempt, p.max) + '\n');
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
      if (line === '/model' || line === '/themes' || line === '/commands' || line === '/git' || /^\/layout(?:\s|$)/.test(line)) {
        process.stderr.write(`${line.split(/\s/)[0]} is available in the full-screen chat only.\n`);
        continue;
      }
      const chatCommand = handleChatCommand(line, { cwd, configPath, dbPath, config, store, sessionId });
      if (chatCommand.handled) {
        process.stderr.write(visible(chatCommand.text ?? '') + '\n');
        continue;
      }
      if (line === '/retry' && chatCommand.prompt) { await turn(chatCommand.prompt, false); continue; }
      if (escaped) {
        await turn(chatCommand.prompt ?? line.slice(1));
        continue;
      }
      const local = sessionCommand(line, store, cwd, sessionId, config.model ?? '');
      if (local) {
        if (local.next) { approver.clearGrants(); attached = undefined; sessionId = local.next; }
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
        if (isApprovalMode(mode) && process.stdin.isTTY) { approver.clearGrants(); config = { ...config, approval: mode }; }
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
