// User-owned model selection, stored under the home directory, never in the workspace: workspace data must not choose where prompts go.
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, isAbsolute, sep } from 'node:path';
import { REASONING_EFFORTS, type ReasoningEffort } from './config.ts';

export type ModelPick = { id: string; context?: number; input?: number; output?: number };
export type Binding = { provider: string; api: string; endpoint: string };
export type SavedChoice = { binding: Binding; model: ModelPick; effort: ReasoningEffort };
export type ModelSettings = { load(binding: Binding[]): (SavedChoice & { provider: string }) | undefined; save(c: SavedChoice): void };

// Endpoint identity: scheme, host, port and path only. Credentials, query and fragment are dropped (and never stored).
export function endpointIdentity(url: string | undefined): string {
  try {
    const u = new URL(url ?? '');
    return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
  } catch { return ''; }
}

const FILE = 'model-choices.json';
const positive = (n: unknown) => n === undefined || (typeof n === 'number' && Number.isSafeInteger(n) && n > 0);

function validChoice(v: any): SavedChoice | undefined {
  const b = v?.binding;
  if (typeof b?.provider !== 'string' || typeof b.api !== 'string' || typeof b.endpoint !== 'string' || !b.endpoint) return;
  if (typeof v.model?.id !== 'string' || !v.model.id || !REASONING_EFFORTS.some((e) => e === v.effort)) return;
  const { id, context, input, output } = v.model;
  if (![context, input, output].every(positive)) return;
  return { binding: { provider: b.provider, api: b.api, endpoint: b.endpoint }, model: { id, context, input, output }, effort: v.effort };
}

// Returns the settings file path, or throws when the location is unsafe (inside the workspace, a link, or not a directory).
export function settingsDir(workspace: string, home: string): string {
  const root = realpathSync(home);
  const dir = join(root, '.yash');
  const outside = relative(workspace, dir);
  if (outside === '' || (outside !== '..' && !outside.startsWith('..' + sep) && !isAbsolute(outside))) throw new Error('settings location is inside the workspace');
  const entry = lstatSync(dir, { throwIfNoEntry: false });
  if (entry && (entry.isSymbolicLink() || !entry.isDirectory())) throw new Error('unsafe settings location');
  if (!entry) mkdirSync(dir, { recursive: true });
  const real = realpathSync(dir);
  if (real !== join(root, '.yash')) throw new Error('unsafe settings location');
  const rel = relative(workspace, real);
  if (rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))) throw new Error('settings location is inside the workspace');
  return real;
}

const read = (path: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
};

// ponytail: one JSON file for all workspaces; switch to per-key files if concurrent TUIs lose updates.
export function userModelSettings(cwd: string, home = homedir()): ModelSettings {
  let workspace: string;
  try { workspace = realpathSync(cwd); } catch { workspace = cwd; }
  const key = process.platform === 'win32' ? workspace.toLowerCase() : workspace;
  return {
    load(bindings) {
      try {
        const saved = validChoice(read(join(settingsDir(workspace, home), FILE))[key]);
        if (!saved) return;
        const match = bindings.find((b) => b.provider === saved.binding.provider && b.api === saved.binding.api && b.endpoint === saved.binding.endpoint);
        return match ? { ...saved, provider: match.provider } : undefined;
      } catch { return; } // storage unavailable: configured defaults
    },
    save(c) {
      const dir = settingsDir(workspace, home);
      const path = join(dir, FILE);
      const all = read(path);
      const { id, context, input, output } = c.model;
      all[key] = { binding: c.binding, model: { id, context, input, output }, effort: c.effort };
      const tmp = join(dir, `${FILE}.${process.pid}.${Date.now()}.tmp`);
      try {
        writeFileSync(tmp, JSON.stringify(all), { flag: 'wx', mode: 0o600 });
        renameSync(tmp, path); // atomic: a failed write leaves the previous file intact
      } catch (e) { rmSync(tmp, { force: true }); throw e; }
    },
  };
}
