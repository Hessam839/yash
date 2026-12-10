import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import type { Config } from './config.ts';
import type { ToolSchema } from './types.ts';

export type Approval = 'allowed' | 'rejected' | 'unavailable';
export type ToolCtx = { cwd: string; approve: (tool: string, args: Record<string, unknown>) => Promise<Approval>; config: Config };
export type ToolResult = { content: string; is_error: boolean; meta: Record<string, unknown> };
type Out = { content: string; is_error?: boolean; meta?: Record<string, unknown> };
type Tool = ToolSchema & { needsApproval: boolean; run: (args: any, ctx: ToolCtx) => Out | Promise<Out> };

// ponytail: lexical containment only; a symlink inside the workspace can still point outside. Upgrade: realpath check.
function inside(root: string, p: string): string {
  if (!p || p.includes('\0')) throw new Error('invalid path');
  const abs = resolve(root, p);
  const rel = relative(root, abs);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error(`path escapes the workspace: ${p}`);
  return abs;
}

const ENV_ALLOW = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LANG', 'APPDATA', 'LOCALAPPDATA']);
const scrubbedEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => ENV_ALLOW.has(k.toUpperCase())));

function killTree(pid: number): void {
  if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)]);
  else try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
}

function shell({ command }: { command: string }, ctx: ToolCtx): Promise<Out> {
  const { max_command_chars, max_output_chars, shell_timeout_ms } = ctx.config;
  if (command.length > max_command_chars) throw new Error(`command longer than ${max_command_chars} chars; write a script file instead`);
  const win = process.platform === 'win32';
  return new Promise((done) => {
    // chcp 65001 makes cmd.exe builtins emit UTF-8 so Persian output survives.
    const child = spawn(win ? `chcp 65001>nul && ${command}` : command,
      { cwd: ctx.cwd, shell: true, env: scrubbedEnv(), windowsHide: true, detached: !win, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let seen = 0; // chars produced, including those dropped: lets a reviewer tell "not shown" from "not stored"
    let timedOut = false;
    const add = (s: string) => { seen += s.length; if (out.length <= max_output_chars) out += s; };
    child.stdout.setEncoding('utf8').on('data', add);
    child.stderr.setEncoding('utf8').on('data', add);
    // A grandchild that escaped the kill can hold the pipes open; dropping them lets 'close' fire anyway.
    const drop = () => { child.stdout.destroy(); child.stderr.destroy(); };
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid!); setTimeout(drop, 2000).unref(); }, shell_timeout_ms);
    child.on('error', (e) => { clearTimeout(timer); done({ content: String(e), is_error: true }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ content: `exit_code: ${timedOut ? 'timeout' : code}\n${out}`, is_error: timedOut || code !== 0, meta: { exit_code: code, timed_out: timedOut, stream_chars: seen } });
    });
  });
}

const str = (description: string) => ({ type: 'string', description });
const obj = (properties: Record<string, { type: string; description: string }>) => ({ type: 'object' as const, properties, required: Object.keys(properties) });

const TOOLS: Tool[] = [
  { name: 'read_file', description: 'Read a UTF-8 text file inside the workspace.', needsApproval: false,
    parameters: obj({ path: str('Path relative to the workspace') }),
    run: ({ path }, { cwd, config }) => {
      const abs = inside(cwd, path);
      if (statSync(abs).size > config.max_file_bytes) throw new Error(`file larger than ${config.max_file_bytes} bytes`);
      return { content: readFileSync(abs, 'utf8') };
    } },
  { name: 'list_dir', description: 'List a directory inside the workspace. Directories end with "/".', needsApproval: false,
    parameters: obj({ path: str('Path relative to the workspace; "." is the workspace itself') }),
    run: ({ path }, { cwd }) => ({
      content: readdirSync(inside(cwd, path), { withFileTypes: true }).map((e) => e.name + (e.isDirectory() ? '/' : '')).sort().join('\n'),
    }) },
  { name: 'write_file', description: 'Create or overwrite a UTF-8 text file inside the workspace. Needs user approval.', needsApproval: true,
    parameters: obj({ path: str('Path relative to the workspace'), content: str('Full new content of the file') }),
    run: ({ path, content }, { cwd }) => {
      const abs = inside(cwd, path);
      // Windows ignores trailing dots/spaces and reads 'name:stream' as the file 'name': compare what it would open.
      const top = relative(cwd, abs).split(sep)[0].toLowerCase().split(':')[0].replace(/[. ]+$/, '');
      // yash.config.json decides where the API key is sent; it is in reach when YASH works on its own repo.
      // ponytail: this guards write_file only; run_shell can still change the file. Upgrade: OS sandbox.
      if (top === '.git' || top === '.yash' || top === 'yash.config.json' || /~\d/.test(top)) throw new Error(`writing to ${top} is not allowed`); // ~1: 8.3 short names
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
      return { content: `wrote ${Buffer.byteLength(content)} bytes to ${path}` };
    } },
  { name: 'run_shell', needsApproval: true,
    description: `Run one shell command in the workspace (${process.platform === 'win32' ? 'cmd.exe' : '/bin/sh'}). Returns the exit code and combined output. Needs user approval.`,
    parameters: obj({ command: str('The command line') }),
    run: shell },
];

export const TOOL_SCHEMAS: ToolSchema[] = TOOLS.map(({ name, description, parameters }) => ({ name, description, parameters }));

function validate(tool: Tool, args: unknown): string | null {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return 'arguments must be a JSON object';
  for (const key of tool.parameters.required) {
    const want = tool.parameters.properties[key].type;
    if (typeof (args as Record<string, unknown>)[key] !== want) return `argument "${key}" must be a ${want}`;
  }
  return null;
}

// Tool failures are data for the model, never exceptions for the loop.
export async function execute(name: string, argsJson: string, ctx: ToolCtx): Promise<ToolResult> {
  const meta: Record<string, unknown> = {};
  const fail = (content: string): ToolResult => ({ content, is_error: true, meta });
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return fail(`unknown tool: ${name}. available: ${TOOLS.map((t) => t.name).join(', ')}`);
  let args: any;
  try { args = JSON.parse(argsJson); } catch { return fail('malformed arguments JSON; nothing was executed'); }
  const bad = validate(tool, args);
  if (bad) return fail(`${bad}; nothing was executed`);
  if (tool.needsApproval) {
    const mode = ctx.config.approval;
    meta.approval = mode === 'allow' ? 'allowed' : mode === 'ask'
      ? await Promise.resolve().then(() => ctx.approve(name, args)).catch(() => 'unavailable')
      : 'rejected';
    if (meta.approval !== 'allowed') return fail(`approval ${meta.approval}: ${name} was not executed`);
  }
  try {
    const out = await tool.run(args, ctx);
    const total = out.content.length;
    const kept = Math.min(total, ctx.config.max_output_chars);
    const content = kept < total ? `${out.content.slice(0, kept)}\n[+${total - kept} chars not shown]` : out.content;
    return { content, is_error: out.is_error ?? false, meta: { ...meta, ...out.meta, total_chars: total, kept_chars: kept } };
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}
