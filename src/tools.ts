import { accessSync, chmodSync, constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { SHELL_PIPE_DRAIN_GRACE_MS, type Config } from './config.ts';
import type { ToolSchema } from './types.ts';
import { appendMemory } from './memory.ts';

export type Approval = 'allowed' | 'rejected' | 'unavailable';
export type AskUser = (question: string, options: string[]) => Promise<number | undefined>;
export type ToolCtx = { cwd: string; approve: (tool: string, args: Record<string, unknown>) => Promise<Approval>; askUser?: AskUser; config: Config; signal?: AbortSignal };
// ponytail: exact arguments only, in memory. Add explicit rule management before broader or persistent grants.
export const approvalKey = (tool: string, args: Record<string, unknown>) => JSON.stringify([tool, Object.entries(args).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)]);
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

// ponytail: hide default state from read/list only, not from approved shell commands. Upgrade: OS sandbox.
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
  const { max_command_chars, max_output_chars, max_stream_chars, shell_timeout_ms } = ctx.config;
  if (command.length > max_command_chars) throw new Error(`command longer than ${max_command_chars} chars; write a script file instead`);
  const win = SHELL === 'cmd.exe';
  const shellPath = win && process.env.SystemRoot ? resolve(process.env.SystemRoot, 'System32', SHELL) : SHELL;
  return new Promise((done) => {
    // chcp 65001 makes cmd.exe builtins emit UTF-8 so Persian output survives.
    const child = spawn(win ? `chcp 65001>nul && ${command}` : command,
      { cwd: ctx.cwd, shell: shellPath, env: scrubbedEnv(), windowsHide: true, detached: !win, stdio: ['ignore', 'pipe', 'pipe'] });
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
      dropTimer = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, SHELL_PIPE_DRAIN_GRACE_MS).unref();
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, shell_timeout_ms);
    ctx.signal?.addEventListener('abort', stop, { once: true });
    const add = (s: string) => {
      if (timedOut || streamCapped || ctx.signal?.aborted) return;
      seen += s.length;
      if (out.length <= max_output_chars) out += s;
      if (seen >= max_stream_chars) { streamCapped = true; stop(); }
    };
    child.stdout.setEncoding('utf8').on('data', add);
    child.stderr.setEncoding('utf8').on('data', add);
    child.on('error', (e) => { clearTimeout(timer); ctx.signal?.removeEventListener('abort', stop); done({ content: String(e), is_error: true }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(dropTimer);
      ctx.signal?.removeEventListener('abort', stop);
      const cancelled = ctx.signal?.aborted === true;
      done({ content: `exit_code: ${cancelled ? 'cancelled' : timedOut ? 'timeout' : streamCapped ? 'stopped' : code}\n${streamCapped ? 'output limit reached; command stopped\n' : ''}${out}`,
        is_error: cancelled || timedOut || streamCapped || code !== 0, meta: { exit_code: code, cancelled, timed_out: timedOut, stream_capped: streamCapped, stream_chars: seen } });
    });
  });
}

const str = (description: string) => ({ type: 'string', description });
const obj = <const P extends Schema['properties']>(properties: P) => ({ type: 'object' as const, properties, required: Object.keys(properties) as (keyof P & string)[] });

const TOOLS: Tool[] = [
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
  defineTool({ name: 'write_file', description: 'Create or overwrite a UTF-8 text file inside the workspace. Needs user approval.', needsApproval: true,
    parameters: obj({ path: str('Path relative to the workspace'), content: str('Full new content of the file') }),
    run: ({ path, content }, { cwd, config }) => {
      const bytes = Buffer.byteLength(content);
      if (bytes > config.max_file_bytes) throw new Error(`file larger than ${config.max_file_bytes} bytes`);
      const target = writeTarget(cwd, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, 'utf8');
      return { content: `wrote ${bytes} bytes to ${path}` };
    } }),
  defineTool({ name: 'run_shell', needsApproval: true,
    description: `Run one shell command in the workspace (${SHELL}). Returns the exit code and combined output. Needs user approval.`,
    parameters: obj({ command: str('The command line') }),
    run: shell }),
  defineTool({ name: 'edit_file', description: 'Replace exactly one literal match in an existing UTF-8 workspace file. Needs user approval.', needsApproval: true,
    parameters: obj({ path: str('Path relative to the workspace'), old_text: str('Non-empty exact text that occurs once'), new_text: str('Replacement text; empty deletes the match') }),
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

export const TOOL_SCHEMAS: ToolSchema[] = TOOLS.map(({ name, description, parameters }) => ({ name, description, parameters }));

// Tool failures are data for the model, never exceptions for the loop.
export async function execute(name: string, argsJson: string, ctx: ToolCtx): Promise<ToolResult> {
  const meta: Record<string, unknown> = {};
  const fail = (content: string): ToolResult => ({ content, is_error: true, meta });
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return fail(`unknown tool: ${name}. available: ${TOOLS.map((t) => t.name).join(', ')}`);
  let raw: unknown;
  try { raw = JSON.parse(argsJson); } catch { return fail('malformed arguments JSON; nothing was executed'); }
  const bound = tool.bind(raw, ctx);
  if ('error' in bound) return fail(`${bound.error}; nothing was executed`);
  const args = bound.args;
  if (tool.needsApproval) {
    const mode = ctx.config.approval;
    meta.approval = mode === 'disable' ? 'rejected' : mode === 'allow' && name !== 'update_memory' ? 'allowed'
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
