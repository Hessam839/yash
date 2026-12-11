import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { SHELL_PIPE_DRAIN_GRACE_MS, type Config } from './config.ts';
import type { ToolSchema } from './types.ts';

export type Approval = 'allowed' | 'rejected' | 'unavailable';
export type ToolCtx = { cwd: string; approve: (tool: string, args: Record<string, unknown>) => Promise<Approval>; config: Config };
export type ToolResult = { content: string; is_error: boolean; meta: Record<string, unknown> };
type Out = { content: string; is_error?: boolean; meta?: Record<string, unknown> };
type StringArgs<P extends Record<string, { type: string }>> = {
  [K in keyof P]: string
};
type Schema = { type: 'object'; properties: Record<string, { type: string; description: string }>; required: string[] };
type Tool<P extends Schema = Schema> = ToolSchema & {
  needsApproval: boolean;
  parameters: P;
  bind: (raw: unknown, ctx: ToolCtx) => { error: string } | { args: Record<string, unknown>; run: () => Out | Promise<Out> };
};
type ToolDefinition<P extends Schema> = Omit<ToolSchema, 'parameters'> & {
  needsApproval: boolean;
  parameters: P;
  run: (args: StringArgs<P['properties']>, ctx: ToolCtx) => Out | Promise<Out>;
};
const defineTool = <const P extends Schema>(tool: ToolDefinition<P>): Tool<P> => ({
  name: tool.name, description: tool.description, needsApproval: tool.needsApproval,
  parameters: tool.parameters,
  bind: (raw, ctx) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { error: 'arguments must be a JSON object' };
    for (const key of tool.parameters.required) {
      const want = tool.parameters.properties[key].type;
      if (typeof (raw as Record<string, unknown>)[key] !== want) return { error: `argument \"${key}\" must be a ${want}` };
    }
    const args = raw as Record<string, unknown>;
    return { args, run: () => tool.run(args as StringArgs<P['properties']>, ctx) };
  },
});
// ponytail: lexical containment only; a symlink inside the workspace can still point outside. Upgrade: realpath check.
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

// ponytail: hide default state from read/list only, not from approved shell commands. Upgrade: OS sandbox.
function readable(cwd: string, path: string): string {
  const abs = inside(cwd, path);
  if (topName(cwd, abs) === '.yash' || topName(realpathSync(cwd), realpathSync(abs)) === '.yash') throw new Error('harness state is not accessible');
  return abs;
}

export const SHELL = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
const ENV_ALLOW = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LANG', 'APPDATA', 'LOCALAPPDATA']);
const scrubbedEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => ENV_ALLOW.has(k.toUpperCase())));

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
      if (child.pid !== undefined) killTree(child.pid);
      // A detached descendant may still hold the pipes open.
      dropTimer = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, SHELL_PIPE_DRAIN_GRACE_MS).unref();
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, shell_timeout_ms);
    const add = (s: string) => {
      if (timedOut || streamCapped) return;
      seen += s.length;
      if (out.length <= max_output_chars) out += s;
      if (seen >= max_stream_chars) { streamCapped = true; stop(); }
    };
    child.stdout.setEncoding('utf8').on('data', add);
    child.stderr.setEncoding('utf8').on('data', add);
    child.on('error', (e) => { clearTimeout(timer); done({ content: String(e), is_error: true }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(dropTimer);
      done({ content: `exit_code: ${timedOut ? 'timeout' : streamCapped ? 'stopped' : code}\n${streamCapped ? 'output limit reached; command stopped\n' : ''}${out}`,
        is_error: timedOut || streamCapped || code !== 0, meta: { exit_code: code, timed_out: timedOut, stream_capped: streamCapped, stream_chars: seen } });
    });
  });
}

const str = (description: string) => ({ type: 'string', description });
const obj = <const P extends Record<string, { type: string; description: string }>>(properties: P) => ({ type: 'object' as const, properties, required: Object.keys(properties) as (keyof P & string)[] });

const TOOLS: Tool[] = [
  defineTool({ name: 'read_file', description: 'Read a UTF-8 text file inside the workspace.', needsApproval: false,
    parameters: obj({ path: str('Path relative to the workspace') }),
    run: ({ path }, { cwd, config }) => {
      const abs = readable(cwd, path);
      if (statSync(abs).size > config.max_file_bytes) throw new Error(`file larger than ${config.max_file_bytes} bytes`);
      return { content: readFileSync(abs, 'utf8') };
    } }),
  defineTool({ name: 'list_dir', description: 'List a directory inside the workspace. Directories end with "/".', needsApproval: false,
    parameters: obj({ path: str('Path relative to the workspace; "." is the workspace itself') }),
    run: ({ path }, { cwd }) => {
      const abs = readable(cwd, path);
      const atRoot = !relative(realpathSync(cwd), realpathSync(abs));
      return { content: readdirSync(abs, { withFileTypes: true }).filter((e) => !atRoot || normalizeName(e.name) !== '.yash')
        .map((e) => e.name + (e.isDirectory() ? '/' : '')).sort().join('\n') };
    } }),
  defineTool({ name: 'write_file', description: 'Create or overwrite a UTF-8 text file inside the workspace. Needs user approval.', needsApproval: true,
    parameters: obj({ path: str('Path relative to the workspace'), content: str('Full new content of the file') }),
    run: ({ path, content }, { cwd, config }) => {
      const bytes = Buffer.byteLength(content);
      if (bytes > config.max_file_bytes) throw new Error(`file larger than ${config.max_file_bytes} bytes`);
      const abs = inside(cwd, path);
      guardWrite(cwd, abs);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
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
      const abs = inside(cwd, path);
      guardWrite(cwd, abs);
      const root = realpathSync(cwd);
      const target = inside(root, realpathSync(abs));
      guardWrite(root, target);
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
    meta.approval = mode === 'allow' ? 'allowed' : mode === 'ask'
      ? await Promise.resolve().then(() => ctx.approve(name, args)).catch(() => 'unavailable')
      : 'rejected';
    if (meta.approval !== 'allowed') return fail(`approval ${meta.approval}: ${name} was not executed`);
  }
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
