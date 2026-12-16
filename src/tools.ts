import { accessSync, chmodSync, constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, matchesGlob, relative, resolve, sep } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { SHELL_PIPE_DRAIN_GRACE_MS, type Config } from './config.ts';
import type { ToolCall, ToolSchema } from './types.ts';
import { appendMemory, knowledgeMemory, validateKnowledgeMemory } from './memory.ts';
import { callFunction, callMcp, readSkill } from './registrations.ts';

export type Approval = 'allowed' | 'rejected' | 'unavailable';
export type AskUser = (question: string, options: string[]) => Promise<number | undefined>;
export type ToolCtx = { cwd: string; approve: (tool: string, args: Record<string, unknown>) => Promise<Approval>; askUser?: AskUser; config: Config; signal?: AbortSignal; loadCapabilities?: (names: string[]) => void; editFileDisclosed?: boolean; runCodeMode?: (code: string) => Promise<Out> };
// ponytail: exact arguments only, in memory. Add explicit rule management before broader or persistent grants.
export const approvalKey = (tool: string, args: Record<string, unknown>) => JSON.stringify([tool, Object.entries(args).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)]);
export function approvalLabel(config: Config, tool: string): string {
  if (!Object.hasOwn(config.registrations, tool)) return tool;
  const entry = config.registrations[tool];
  return entry.kind === 'mcp' ? `${tool} (MCP ${entry.tool} at ${JSON.stringify(entry.url)})`
    : `${tool} (${entry.kind} ${JSON.stringify(entry.path)})`;
}
export type ToolResult = { content: string; is_error: boolean; meta: Record<string, unknown> };
type Out = { content: string; is_error?: boolean; meta?: Record<string, unknown> };
type Schema = ToolSchema['parameters'];
type ToolArgs<P extends Schema['properties']> = {
  [K in keyof P]: P[K]['type'] extends 'array' ? string[] : string
};
type Tool<P extends Schema = Schema> = ToolSchema & {
  needsApproval: boolean;
  parameters: P;
  bind: (raw: unknown, ctx: ToolCtx) => { error: string } | { args: Record<string, unknown>; run: () => Out | Promise<Out> };
};
type ToolDefinition<P extends Schema> = Omit<ToolSchema, 'parameters'> & {
  needsApproval: boolean;
  parameters: P;
  run: (args: ToolArgs<P['properties']>, ctx: ToolCtx) => Out | Promise<Out>;
};
const defineTool = <const P extends Schema>(tool: ToolDefinition<P>): Tool<P> => ({
  name: tool.name, description: tool.description, needsApproval: tool.needsApproval,
  parameters: tool.parameters,
  bind: (raw, ctx) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { error: 'arguments must be a JSON object' };
    const args = raw as Record<string, unknown>;
    if (tool.parameters.additionalProperties === false && Object.keys(args).some((key) => !Object.hasOwn(tool.parameters.properties, key)))
      return { error: 'unexpected argument' };
    for (const key of tool.parameters.required) {
      const want = tool.parameters.properties[key].type;
      const value = args[key];
      if (want === 'array') {
        if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) return { error: `argument "${key}" must be an array of strings` };
      } else if (typeof value !== want) return { error: `argument "${key}" must be a ${want}` };
    }
    return { args, run: () => tool.run(args as ToolArgs<P['properties']>, ctx) };
  },
});
function inside(root: string, p: string): string {
  if (!p || p.includes('\0')) throw new Error('invalid path');
  if (p.split(/[\\/]/).some((part) => /^(?:CON|NUL|AUX|PRN|COM[1-9¹²³]|LPT[1-9¹²³]) *(?:[.:]|$)/i.test(part))) throw new Error('Windows device name is not allowed');
  const abs = resolve(root, p);
  const rel = relative(root, abs);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error(`path escapes the workspace: ${p}`);
  return abs;
}

// Windows ignores trailing dots/spaces and treats 'name:stream' as an alternate stream of 'name'.
const normalizeName = (name: string) => name.toLowerCase().split(':')[0].replace(/[. ]+$/, '');
const topName = (root: string, abs: string) => normalizeName(relative(root, abs).split(sep)[0]);

function guardWrite(root: string, abs: string): void {
  const top = topName(root, abs);
  // yash.config.json decides where the API key is sent; it is in reach when YASH works on its own repo.
  // ponytail: file tools only; approved shell commands can still write here. Upgrade: OS sandbox.
  if (top === '.git' || top === '.yash' || top === 'yash.config.json' || /~\d/.test(top)) throw new Error(`writing to ${top} is not allowed`);
}

// Resolves symlinks in every existing part of a path, so a link cannot aim a read or write outside the workspace or into guarded state.
function realPath(p: string, depth = 0): string {
  if (depth > 32) throw new Error('too many symbolic links');
  const stat = lstatSync(p, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) return realPath(resolve(dirname(p), readlinkSync(p)), depth + 1);
  if (stat) return realpathSync(p);
  const parent = dirname(p);
  return parent === p ? p : join(realPath(parent, depth), basename(p));
}

// Every write and edit resolves its target here: after symlinks, it must stay inside the resolved workspace and outside guarded names.
function writeTarget(cwd: string, path: string): string {
  const abs = inside(cwd, path);
  guardWrite(cwd, abs);
  const root = realPath(cwd);
  const target = inside(root, realPath(abs));
  guardWrite(root, target);
  return target;
}

// ponytail: hide default state from file discovery and reads, not from approved shell commands. Upgrade: OS sandbox.
function readable(cwd: string, path: string) {
  const abs = inside(cwd, path);
  if (topName(cwd, abs) === '.yash') throw new Error('harness state is not accessible');
  const root = realPath(cwd);
  const target = inside(root, realPath(abs));
  if (topName(root, target) === '.yash') throw new Error('harness state is not accessible');
  return { target, atRoot: !relative(root, target) };
}

export const SHELL = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
const ENV_ALLOW = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LANG', 'APPDATA', 'LOCALAPPDATA']);
const scrubbedEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => ENV_ALLOW.has(k.toUpperCase())));

const CLI_NAMES = ['git', 'gh', 'hf', 'huggingface-cli', 'bw', 'node', 'npm', 'pnpm', 'yarn', 'bun', 'deno', 'python', 'python3', 'py', 'pip', 'uv', 'rg', 'jq', 'curl', 'pwsh', 'powershell', 'cmd', 'docker', 'kubectl', 'go', 'cargo', 'make'];

export type CliInventory = { cli_tools: string[]; git_bash?: string };

// ponytail: scan absolute PATH entries and standard Git for Windows layout; no alias, shim, or authentication checks.
export function detectCliTools(): CliInventory {
  const win = process.platform === 'win32';
  const dirs = (process.env.PATH ?? '').split(delimiter).map(dir => win ? dir.replace(/^"(.*)"$/, '$1') : dir).filter(isAbsolute);
  const extensions = win ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(ext => /^\.[\w]+$/.test(ext)) : [''];
  const found = new Set<string>();
  const candidates = new Map(CLI_NAMES.flatMap(name => extensions.map(ext => [name + ext.toLowerCase(), name] as const)));
  let gitBash: string | undefined;
  for (const dir of new Set(dirs)) {
    let files: string[];
    try { files = readdirSync(dir); } catch { continue; }
    for (const file of files) {
      const name = candidates.get(win ? file.toLowerCase() : file);
      if (!name || found.has(name)) continue;
      const path = join(dir, file);
      try {
        if (!statSync(path).isFile()) continue;
        if (!win) accessSync(path, constants.X_OK);
        found.add(name);
        if (win && file.toLowerCase() === 'git.exe') {
          const root = resolve(dirname(realpathSync(path)), '..');
          const bash = join(root, 'bin', 'bash.exe');
          if (statSync(bash).isFile() && statSync(join(root, 'usr', 'bin')).isDirectory()) gitBash = bash;
        }
      } catch { /* Missing or not executable. */ }
    }
  }
  return { cli_tools: CLI_NAMES.filter(name => found.has(name)), git_bash: gitBash };
}

function killTree(pid: number): void {
  if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)]);
  else try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
}

function shell({ command }: { command: string }, ctx: ToolCtx): Promise<Out> {
  const { max_command_chars } = ctx.config;
  if (command.length > max_command_chars) throw new Error(`command longer than ${max_command_chars} chars; write a script file instead`);
  const win = SHELL === 'cmd.exe';
  const shellPath = win && process.env.SystemRoot ? resolve(process.env.SystemRoot, 'System32', SHELL) : SHELL;
  // chcp 65001 makes cmd.exe builtins emit UTF-8 so Persian output survives.
  return runProcess(win ? `chcp 65001>nul && ${command}` : command, [], shellPath, ctx);
}

function runNode({ code }: { code: string }, ctx: ToolCtx): Promise<Out> {
  if (Buffer.byteLength(code) > ctx.config.max_file_bytes) throw new Error(`code larger than ${ctx.config.max_file_bytes} bytes`);
  if (!code.trim()) throw new Error('code must not be empty');
  const bun = (globalThis as typeof globalThis & { Bun?: { which: (name: string, options: { PATH: string }) => string | null } }).Bun;
  const node = bun ? bun.which('node', { PATH: (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).join(delimiter) }) : process.execPath;
  if (!node || !isAbsolute(node)) throw new Error('Node.js executable not found on PATH');
  return runProcess(node, ['--input-type=commonjs', '-'], false, ctx, code);
}

function runProcess(command: string, args: string[], shell: string | false, ctx: ToolCtx, input?: string): Promise<Out> {
  const { max_output_chars, max_stream_chars, shell_timeout_ms } = ctx.config;
  return new Promise((done) => {
    const child = spawn(command, args, { cwd: ctx.cwd, shell, env: scrubbedEnv(), windowsHide: true,
      detached: process.platform !== 'win32', stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    let out = '';
    let seen = 0; // chars produced, including those dropped: lets a reviewer tell "not shown" from "not stored"
    let timedOut = false;
    let streamCapped = false;
    let dropTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', stop);
      if (child.pid !== undefined) killTree(child.pid);
      // A detached descendant may still hold the pipes open.
      child.stdin?.destroy();
      dropTimer = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); }, SHELL_PIPE_DRAIN_GRACE_MS).unref();
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, shell_timeout_ms);
    ctx.signal?.addEventListener('abort', stop, { once: true });
    const add = (s: string) => {
      if (timedOut || streamCapped || ctx.signal?.aborted) return;
      seen += s.length;
      if (out.length <= max_output_chars) out += s;
      if (seen >= max_stream_chars) { streamCapped = true; stop(); }
    };
    let inputError: Error | undefined;
    if (input !== undefined) child.stdin!.on('error', (error) => { inputError = error; }).end(input, 'utf8');
    child.stdout!.setEncoding('utf8').on('data', add);
    child.stderr!.setEncoding('utf8').on('data', add);
    child.on('error', (e) => { clearTimeout(timer); ctx.signal?.removeEventListener('abort', stop); done({ content: String(e), is_error: true }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(dropTimer);
      ctx.signal?.removeEventListener('abort', stop);
      const cancelled = ctx.signal?.aborted === true;
      const inputFailed = !cancelled && !timedOut && !streamCapped && inputError;
      done({ content: `exit_code: ${cancelled ? 'cancelled' : timedOut ? 'timeout' : streamCapped ? 'stopped' : code}\n${streamCapped ? 'output limit reached; command stopped\n' : ''}${inputFailed ? `could not send code to Node.js: ${inputFailed.message}\n` : ''}${out}`,
        is_error: cancelled || timedOut || streamCapped || !!inputFailed || code !== 0, meta: { exit_code: code, cancelled, timed_out: timedOut, stream_capped: streamCapped, stream_chars: seen } });
    });
  });
}

const str = (description: string) => ({ type: 'string', description });
const obj = <const P extends Schema['properties']>(properties: P) => ({ type: 'object' as const, properties, required: Object.keys(properties) as (keyof P & string)[] });

export const DEFERRED_TOOLS = new Set(['run_shell', 'run_node', 'update_memory', 'knowledge_memory', 'code_mode']);
export const needsStorageConfirmation = (name: string, args: Record<string, unknown>) =>
  name === 'update_memory' || (name === 'knowledge_memory' && (args.operation === 'write' || args.operation === 'clear'));
const availableForLoading = (config: Config, name: string) => name === 'edit_file' || DEFERRED_TOOLS.has(name) || Object.hasOwn(config.registrations, name);
const TOOLS: Tool[] = [
  defineTool({ name: 'load_capabilities', description: 'Expose additional tool schemas starting with the next request, for this turn only. Does not grant approval.', needsApproval: false,
    parameters: obj({ capabilities: { type: 'array', items: { type: 'string' }, description: 'Capability names: edit_file (adds an operation to file_system), run_shell, run_node, update_memory, knowledge_memory, code_mode, or an ext_ name found via list_capabilities' } }),
    run: ({ capabilities }, { config, loadCapabilities }) => {
      if (!capabilities.length || capabilities.some((name) => !availableForLoading(config, name)))
        return { content: `Expected known deferred names: edit_file, ${[...DEFERRED_TOOLS].join(', ')}, or names from list_capabilities.`, is_error: true };
      if (!loadCapabilities) return { content: 'Capability loading is unavailable outside a turn.', is_error: true };
      const names = [...new Set(capabilities)];
      loadCapabilities(names);
      return { content: `Available next request: ${names.join(', ')}.` };
    } }),
  defineTool({ name: 'list_capabilities', description: 'List registered function, MCP tool, and skill names with short descriptions. Does not load schemas or run extensions.', needsApproval: false,
    parameters: obj({}),
    run: (_, { config }) => ({ content: JSON.stringify(Object.entries(config.registrations).map(([name, { kind, description }]) => ({ name, kind, description }))) }) }),
  defineTool({ name: 'ask_user', description: 'Ask the user one question with 2–9 distinct choices. Use when their decision is needed, not as tool approval. Returns the selected choice.', needsApproval: false,
    parameters: obj({ question: str('Single-line question, up to 200 characters'), options: { type: 'array', items: { type: 'string' }, description: '2–9 distinct single-line choices, up to 80 characters each' } }),
    run: async ({ question, options }, { askUser, signal }) => {
      const valid = (s: string, max: number) => s.trim() && s.length <= max && !/[\r\n\t]/.test(s);
      if (!valid(question, 200) || options.length < 2 || options.length > 9 || options.some((s) => !valid(s, 80)) || new Set(options.map((s) => s.trim())).size !== options.length)
        return { content: 'expected a single-line question and 2–9 distinct single-line choices within the length limits', is_error: true };
      const choice = await askUser?.(question, options);
      if (choice === undefined || !Number.isInteger(choice) || choice < 1 || choice > options.length || signal?.aborted)
        return { content: 'No user choice received. Do not assume an answer.', is_error: true };
      return { content: JSON.stringify({ choice, option: options[choice - 1] }) };
    } }),
  defineTool({ name: 'update_memory', description: 'Save one durable lesson or user preference for future turns. Global scope affects all workspaces. Requires confirmation each time. Never include secrets.', needsApproval: true,
    parameters: obj({ scope: str('project or global'), note: str('One concise line to append') }),
    run: ({ scope, note }, { cwd }) => {
      appendMemory(cwd, scope, note);
      return { content: `Note saved in ${scope} memory.` };
    } }),
  defineTool({ name: 'knowledge_memory', needsApproval: false,
    description: 'Manage Markdown knowledge or memory. Project scope is shared by agents in this workspace; global scope is shared across workspaces under this OS account. Knowledge is on demand; memory is added to future turns as untrusted reference. Write replaces the whole document; clear empties it. Both require confirmation. Never store secrets.',
    parameters: { ...obj({ operation: { ...str('Operation to run'), enum: ['read', 'search', 'write', 'clear'] },
      scope: { ...str('Storage scope'), enum: ['project', 'global'] }, kind: { ...str('Document kind'), enum: ['knowledge', 'memory'] },
      value: str('Case-insensitive literal query for search or complete Markdown for write. Omit for read and clear.') }),
      required: ['operation', 'scope', 'kind'], additionalProperties: false },
    run: ({ operation, scope, kind, value }, { cwd }) => ({ content: knowledgeMemory(cwd, operation, scope, kind === 'knowledge' ? kind : 'memory', value) }) }),
  defineTool({ name: 'code_mode', needsApproval: false,
    description: 'Run one bounded JSON script of up to 8 sequential calls to exposed file_system, update_memory, knowledge_memory, or registered tools. Normal approvals apply. Stops on error. No JavaScript.',
    parameters: { ...obj({ code: str('JSON array of steps with name, arguments (object), and optional keep: true to return that step’s output. Errors always return output.') }), additionalProperties: false },
    run: ({ code }, { runCodeMode }) => runCodeMode?.(code) ?? { content: 'code_mode is unavailable outside a turn.', is_error: true } }),
  defineTool({ name: 'run_shell', needsApproval: true,
    description: `Run one shell command in the workspace (${SHELL}). Returns the exit code and combined output. Needs user approval.`,
    parameters: obj({ command: str('The command line') }),
    run: shell }),
  defineTool({ name: 'run_node', needsApproval: true,
    description: 'Run JavaScript in a separate Node.js process in the workspace, without a shell. Uses the same approval policy, timeout, and output limits as run_shell. Not sandboxed.',
    parameters: obj({ code: str('CommonJS JavaScript source; use require() or dynamic import() and console.log() for results') }),
    run: runNode }),
];

const FILE_FUNCTIONS: Tool[] = [
  defineTool({ name: 'read_file', description: 'Read a UTF-8 text file inside the workspace.', needsApproval: false,
    parameters: obj({ path: str('Path relative to the workspace') }),
    run: async ({ path }, { cwd, config, signal }) => {
      const { target } = readable(cwd, path);
      const file = await stat(target);
      if (!file.isFile()) throw new Error('expected a regular file');
      if (file.size > config.max_file_bytes) throw new Error(`file larger than ${config.max_file_bytes} bytes`);
      return { content: await readFile(target, { encoding: 'utf8', signal }) };
    } }),
  defineTool({ name: 'list_dir', description: 'List a directory inside the workspace. Directories end with "/".', needsApproval: false,
    parameters: obj({ path: str('Path relative to the workspace; "." is the workspace itself') }),
    run: async ({ path }, { cwd, signal }) => {
      const { target, atRoot } = readable(cwd, path);
      signal?.throwIfAborted();
      return { content: (await readdir(target, { withFileTypes: true })).filter((e) => !atRoot || normalizeName(e.name) !== '.yash')
        .map((e) => e.name + (e.isDirectory() ? '/' : '')).sort().join('\n') };
    } }),
  defineTool({ name: 'find', description: 'Recursively find files and directories by basename glob. Requires pattern. Returns workspace-relative paths; directories end with "/". Skips symlinks and workspace .yash state.', needsApproval: false,
    // ponytail: native glob rules; normalize case and dotfile matching only if portable results become required.
    parameters: obj({ path: str('Search directory relative to the workspace; "." is the workspace itself'), pattern: str('Basename glob, e.g. *.ts or package.json (no path separators). Case and dotfile matching follow runtime rules.') }),
    run: async ({ path, pattern }, { cwd, config, signal }) => {
      if (!pattern || pattern.length > 1024 || /[\\/\0]/.test(pattern)) throw new Error('expected a basename glob of 1–1024 characters without path separators');
      const { target, atRoot } = readable(cwd, path);
      let content = '';
      const limit = '[find output limit reached; narrow path or pattern]';
      // ponytail: basename globs only; add path-aware matching if needed.
      async function walk(dir: string, prefix: string, hideState: boolean): Promise<boolean> {
        signal?.throwIfAborted();
        const entries = await readdir(dir, { withFileTypes: true });
        entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        for (const entry of entries) {
          signal?.throwIfAborted();
          if (hideState && normalizeName(entry.name) === '.yash') continue;
          const directory = entry.isDirectory();
          if (!directory && !entry.isFile()) continue;
          const name = prefix + entry.name;
          if (matchesGlob(entry.name, pattern)) {
            const line = (content ? '\n' : '') + name + (directory ? '/' : '');
            if (content.length + line.length > config.max_output_chars) return false;
            content += line;
          }
          if (directory && !await walk(readable(cwd, name).target, name + '/', false)) return false;
        }
        return true;
      }
      const base = relative(cwd, resolve(cwd, path)).split(sep).join('/');
      if (!await walk(target, base ? base + '/' : '', atRoot)) {
        const end = config.max_output_chars - limit.length - 1;
        if (content.length > end) content = content.slice(0, end < 0 ? 0 : Math.max(0, content.lastIndexOf('\n', end)));
        content += (content ? '\n' : '') + limit;
      }
      return { content };
    } }),
  defineTool({ name: 'write_file', description: 'Create or overwrite a UTF-8 text file inside the workspace. Needs user approval.', needsApproval: true,
    parameters: obj({ path: str('Path relative to the workspace'), content: str('Required for write_file: full new content of the file') }),
    run: ({ path, content }, { cwd, config }) => {
      const bytes = Buffer.byteLength(content);
      if (bytes > config.max_file_bytes) throw new Error(`file larger than ${config.max_file_bytes} bytes`);
      const target = writeTarget(cwd, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, 'utf8');
      return { content: `wrote ${bytes} bytes to ${path}` };
    } }),
  defineTool({ name: 'edit_file', description: 'Replace exactly one literal match in an existing UTF-8 workspace file. Needs user approval.', needsApproval: true,
    parameters: obj({ path: str('Path relative to the workspace'), old_text: str('Required for edit_file: non-empty exact text that occurs once'), new_text: str('Required for edit_file: replacement text; empty deletes the match') }),
    run: ({ path, old_text, new_text }, { cwd, config }) => {
      if (isAbsolute(path) || (SHELL === 'cmd.exe' && path.includes(':'))) throw new Error('expected a relative file path');
      if (!old_text) throw new Error('old_text must not be empty');
      const target = writeTarget(cwd, path);
      const before = statSync(target, { bigint: true });
      if (!before.isFile()) throw new Error('expected a regular file');
      const tooLarge = `file larger than ${config.max_file_bytes} bytes`;
      if (before.size > config.max_file_bytes) throw new Error(tooLarge);
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(target));
      const start = content.indexOf(old_text);
      if (start < 0) throw new Error('old_text not found');
      if (content.indexOf(old_text, start + 1) >= 0) throw new Error('old_text occurs more than once');
      const edited = content.slice(0, start) + new_text + content.slice(start + old_text.length);
      if (!edited.isWellFormed()) throw new Error('replacement would produce invalid UTF-8');
      if (Buffer.byteLength(edited) > config.max_file_bytes) throw new Error(tooLarge);
      const temp = mkdtempSync(resolve(dirname(target), '.yash-edit-'));
      try {
        const draft = resolve(temp, 'content');
        writeFileSync(draft, edited, { flag: 'wx', mode: 0o600 });
        chmodSync(draft, Number(before.mode & 0o777n));
        // ponytail: detects ordinary concurrent changes, not races with hostile writers. Upgrade: OS isolation.
        const after = statSync(target, { bigint: true });
        if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
            after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) throw new Error('file changed during edit');
        renameSync(draft, target);
      } finally { rmSync(temp, { recursive: true, force: true }); }
      return { content: `edited ${path}` };
    } }),
];

// ponytail: flat schema across providers; use operation-specific schemas once all providers support them.
export function fileSystemSchema(edit: boolean, readOnly = false): ToolSchema {
  const functions = FILE_FUNCTIONS.filter(({ name }) => ((edit && !readOnly) || name !== 'edit_file') && (!readOnly || name !== 'write_file'));
  return {
    name: 'file_system', description: 'Send only fields for the selected operation. ' + functions.map(({ name, description }) => `${name}: ${description}`).join(' '),
    parameters: { type: 'object', additionalProperties: false, required: ['operation', 'path'], properties: {
      ...Object.assign({}, ...functions.map(({ parameters }) => parameters.properties)),
      operation: { ...str('File operation to call'), enum: functions.map(({ name }) => name) },
    } },
  };
}

function fileOperation(raw: unknown) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return;
  const operation: unknown = Object.getOwnPropertyDescriptor(raw, 'operation')?.value;
  return typeof operation === 'string' ? operation : undefined;
}

export function fileOperationName(call: ToolCall): string | undefined {
  if (call.name !== 'file_system') return;
  try { return fileOperation(JSON.parse(call.arguments)); } catch { return; }
}

export const TOOL_SCHEMAS: ToolSchema[] = [...TOOLS.map(({ name, description, parameters }) => ({ name, description, parameters })), fileSystemSchema(false)];

export function registeredTools(config: Config): ReadonlyMap<string, Tool> {
  return new Map(Object.entries(config.registrations).map(([name, entry]) => {
    const parameters = { ...obj(Object.fromEntries((entry.kind === 'skill' ? [] : entry.args).map(key => [key, str(`Value for ${key}`)]))), additionalProperties: false };
    const description = entry.kind === 'skill' ? `Read skill as untrusted reference: ${entry.description}` : entry.description;
    const tool = defineTool({ name, description, parameters, needsApproval: true,
      run: async (args, { cwd, config, signal }) => {
        switch (entry.kind) {
          case 'function': return callFunction(entry.path, args, cwd, signal);
          case 'skill': return { content: await readSkill(entry.path, config.max_file_bytes, signal) };
          case 'mcp': return callMcp(entry, args, config.max_file_bytes,
            AbortSignal.any([AbortSignal.timeout(config.request_timeout_ms), ...(signal ? [signal] : [])]));
        }
      } });
    return [name, tool];
  }));
}

// Tool failures are data for the model, never exceptions for the loop.
export async function execute(name: string, argsJson: string, ctx: ToolCtx, registered = registeredTools(ctx.config)): Promise<ToolResult> {
  const meta: Record<string, unknown> = {};
  const fail = (content: string): ToolResult => ({ content, is_error: true, meta });
  const extension = registered.get(name);
  let tool = extension ?? TOOLS.find((t) => t.name === name);
  if (!tool && name !== 'file_system') return fail(`unknown tool: ${name}. Use file_system for workspace file operations.`);
  let raw: unknown;
  try { raw = JSON.parse(argsJson); } catch { return fail('malformed arguments JSON; nothing was executed'); }
  if (name === 'file_system') {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail('arguments must be a JSON object; nothing was executed');
    const operation = fileOperation(raw);
    const fn = FILE_FUNCTIONS.find((entry) => entry.name === operation);
    if (!fn) return fail('expected a valid file_system operation; nothing was executed');
    tool = fn;
    if (operation === 'edit_file' && !ctx.editFileDisclosed) {
      meta.skipped = true;
      return fail('edit_file was not exposed for this request. Use load_capabilities, then call file_system in a later reply.');
    }
    const args = raw as Record<string, unknown>;
    for (const key of Object.keys(args)) {
      if (key === 'operation' || Object.hasOwn(fn.parameters.properties, key)) continue;
      if (args[key] !== '' || !FILE_FUNCTIONS.some(({ parameters }) => Object.hasOwn(parameters.properties, key)))
        return fail('unexpected file_system argument; nothing was executed');
      delete args[key];
    }
  }
  if (!tool) return fail('unknown tool');
  const bound = tool.bind(raw, ctx);
  if ('error' in bound) return fail(`${bound.error}; nothing was executed`);
  const args = bound.args;
  if (name === 'knowledge_memory') {
    const error = validateKnowledgeMemory(args);
    if (error) return fail(`${error}; nothing was executed`);
  }
  const confirmStorage = needsStorageConfirmation(name, args);
  if (tool.needsApproval || confirmStorage) {
    const mode = ctx.config.approval;
    meta.approval = mode === 'disable' ? 'rejected' : mode === 'allow' && !extension && !confirmStorage ? 'allowed'
      : await Promise.resolve().then(() => ctx.approve(name, args)).catch(() => 'unavailable');
    if (meta.approval !== 'allowed') return fail(`approval ${meta.approval}: ${name} was not executed`);
  }
  if (ctx.signal?.aborted) { meta.cancelled = true; return fail('cancelled: this tool was not executed.'); }
  try {
    const out = await bound.run();
    const total = out.content.length;
    const kept = Math.min(total, ctx.config.max_output_chars);
    const content = kept < total ? `${out.content.slice(0, kept)}\n[+${total - kept} chars not shown]` : out.content;
    return { content, is_error: out.is_error ?? false, meta: { ...meta, ...out.meta, total_chars: total, kept_chars: kept } };
  } catch (e) {
    const error = e as NodeJS.ErrnoException;
    if (error?.code && typeof error.path === 'string') {
      const path = name === 'run_shell' ? '.' : relative(ctx.cwd, error.path);
      return fail(`${error.code}: ${!path || isAbsolute(path) ? '.' : path}`);
    }
    return fail(e instanceof Error ? e.message : String(e));
  }
}
