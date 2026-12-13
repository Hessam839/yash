import { closeSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { redact } from './db.ts';

const MAX_BYTES = 4096;
const GLOBAL = join('.yash', 'memory.md');
const PROJECT = 'YASH_MEMORY.md';

function memoryFile(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat && (stat.isSymbolicLink() || relative(path, realpathSync(path)))) throw new Error('linked memory files are not allowed');
  if (stat && !stat.isFile()) throw new Error('expected a regular file');
  return stat;
}

function readText(path: string): string {
  const fd = openSync(path, 'r');
  try {
    if (!fstatSync(fd).isFile()) throw new Error('expected a regular file');
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const n = readSync(fd, bytes, size, bytes.length - size, null);
      if (!n) break;
      size += n;
    }
    if (size > MAX_BYTES) throw new Error(`limit is ${MAX_BYTES} bytes`);
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
  } finally { closeSync(fd); }
}

function readMemory(root: string, name: string): string {
  const path = join(root, name);
  try {
    const target = join(realpathSync(root), name);
    return memoryFile(target) ? redact(readText(target).trim()) : '';
  } catch (e) {
    const error = e as NodeJS.ErrnoException;
    if (error.code === 'ENOENT') return '';
    throw new Error(`Cannot load memory from ${path}: ${error.code ?? error.message}`);
  }
}

// ponytail: append only. Use manual Markdown edits for pruning or corrections.
export function appendMemory(cwd: string, scope: string, note: string, home = homedir()): void {
  if (scope !== 'project' && scope !== 'global') throw new Error('scope must be project or global');
  const entry = note.trim();
  if (!entry || !entry.isWellFormed() || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(entry)) throw new Error('note must be one non-empty line of valid UTF-8');
  if (redact(entry) !== entry) throw new Error('note looks like it contains a secret');
  const root = realpathSync(scope === 'global' ? home : cwd);
  const target = join(root, scope === 'global' ? GLOBAL : PROJECT);
  const parent = dirname(target);
  if (scope === 'global') mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (relative(parent, realpathSync(parent))) throw new Error('linked memory directories are not allowed');

  const before = memoryFile(target);
  const content = before ? readText(target) : '';
  const line = `- ${entry}`;
  if (content.split(/\r?\n/).includes(line)) return;
  const next = content + (content && !content.endsWith('\n') ? '\n' : '') + line + '\n';
  if (Buffer.byteLength(next) > MAX_BYTES) throw new Error(`limit is ${MAX_BYTES} bytes`);
  const temp = mkdtempSync(join(parent, '.yash-memory-'));
  try {
    const draft = join(temp, 'content');
    writeFileSync(draft, next, { flag: 'wx', mode: 0o600 });
    if (!before) { linkSync(draft, target); return; }
    const after = memoryFile(target);
    // ponytail: detect ordinary concurrent edits; use OS isolation for hostile filesystem writers.
    if (!after || after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
        after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) throw new Error('memory changed during update');
    renameSync(draft, target);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

export function loadMemory(cwd: string, home = homedir()) {
  const yash = readMemory(home, GLOBAL);
  const project = readMemory(cwd, PROJECT);
  return yash || project ? JSON.stringify({ yash, project }) : '';
}
