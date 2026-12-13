import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { redact } from './db.ts';

const MAX_BYTES = 4096;

function readMemory(root: string, name: string): string {
  const path = join(root, name);
  try {
    const expected = join(realpathSync(root), name);
    const target = realpathSync(path);
    if (relative(expected, target)) throw new Error('linked memory files are not allowed');
    if (!statSync(target).isFile()) throw new Error('expected a regular file');
    const fd = openSync(target, 'r');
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
      return redact(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)).trim());
    } finally { closeSync(fd); }
  } catch (e) {
    const error = e as NodeJS.ErrnoException;
    if (error.code === 'ENOENT') return '';
    throw new Error(`Cannot load memory from ${path}: ${error.code ?? error.message}`);
  }
}

// ponytail: user-maintained notes only. Add explicit approval before any automatic memory updates.
export function loadMemory(cwd: string, home = homedir()) {
  const yash = readMemory(home, join('.yash', 'memory.md'));
  const project = readMemory(cwd, 'YASH_MEMORY.md');
  return yash || project ? JSON.stringify({ yash, project }) : '';
}
