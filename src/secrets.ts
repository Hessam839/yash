// Encrypted key store under <home>/.yash/secrets.json. Entries use AES-256-GCM with a 32-byte master key that the OS protects:
// a DPAPI blob in the file on Windows, the login Keychain on macOS, the Secret Service (secret-tool) on Linux.
// Secret values never reach argv, env, logs, or error messages.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { addRedaction } from './db.ts';
import { settingsDir } from './model-settings.ts';
import { T } from './text.ts';

export type Backend = 'dpapi' | 'keychain' | 'secret-service';
// create: protect a new master key; returns the DPAPI blob (base64) or null when the OS store holds the key itself.
// load: return the master key for the file's master field.
export type Protector = { backend: Backend; create(key: Buffer): Promise<string | null>; load(master: string | null): Promise<Buffer> };
export type SecretStore = {
  get(name: string): Promise<string | undefined>;
  set(name: string, value: string): Promise<void>;
  remove(name: string): Promise<boolean>;
  names(): Promise<string[]>;
};
type Entry = { iv: string; tag: string; data: string };
type StoreFile = { backend: Backend; master: string | null; entries: Map<string, Entry> };

const FILE = 'secrets.json';
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
const BACKENDS: Backend[] = ['dpapi', 'keychain', 'secret-service'];
const MAX_VALUE_BYTES = 8192;
const MAX_FILE_BYTES = 1 << 20;
const OS_TIMEOUT_MS = 15_000;
const MAX_OS_OUTPUT = 64 * 1024;

const ERR = {
  location: 'Key store location is unsafe.',
  malformed: 'Key store file is malformed.',
  backend: 'Key store was created with a different OS backend.',
  unlock: 'Key store master key could not be unlocked.',
  name: 'Invalid key name: use letters, digits, and underscores (at most 64, not starting with a digit).',
  value: (name: string) => `Invalid value for key ${name}: must be 1-${MAX_VALUE_BYTES} bytes with no CR, LF, or NUL.`,
  auth: (name: string) => `Key store entry ${name} failed authentication.`,
  os: (backend: Backend) => `Key store OS protection (${backend}) is unavailable.`,
};

export const isKeyName = (name: string) => typeof name === 'string' && NAME.test(name);
const checkName = (name: string) => { if (typeof name !== 'string' || !NAME.test(name)) throw new Error(ERR.name); };
const b64 = (s: unknown, bytes?: number) => typeof s === 'string' && B64.test(s) && s.length % 4 === 0 && (bytes === undefined || Buffer.from(s, 'base64').length === bytes);

// Plaintext only on stdin/stdout; minimal environment; killed on timeout; tool output never reaches error messages.
const ENV_ALLOW = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR']);
const osEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => ENV_ALLOW.has(k.toUpperCase()) && !k.startsWith('YASH')));
function runOs(backend: Backend, command: string, args: string[], input: string): Promise<string> {
  return new Promise((done, fail) => {
    const error = () => fail(new Error(ERR.os(backend)));
    const child = spawn(command, args, { env: osEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), OS_TIMEOUT_MS);
    child.stdout.setEncoding('utf8').on('data', (s: string) => { out += s; if (out.length > MAX_OS_OUTPUT) child.kill('SIGKILL'); });
    child.stderr.resume();
    child.stdin.on('error', () => {}).end(input, 'utf8');
    child.on('error', () => { clearTimeout(timer); error(); });
    child.on('close', (code) => { clearTimeout(timer); code === 0 && out.length <= MAX_OS_OUTPUT ? done(out) : error(); });
  });
}

const powershell = () => resolve(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const dpapiScript = (op: 'Protect' | 'Unprotect') => Buffer.from(`$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security
$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$o=[Security.Cryptography.ProtectedData]::${op}($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($o))`, 'utf16le').toString('base64');
const dpapi = (op: 'Protect' | 'Unprotect', data: string) =>
  runOs('dpapi', powershell(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', dpapiScript(op)], data).then((s) => s.trim());

export const PROTECTORS: Record<Backend, Protector> = {
  dpapi: {
    backend: 'dpapi',
    create: (key) => dpapi('Protect', key.toString('base64')),
    load: async (master) => Buffer.from(await dpapi('Unprotect', master ?? ''), 'base64'),
  },
  keychain: {
    backend: 'keychain',
    // 'security -i' reads the command from stdin, so the key never appears in argv.
    create: async (key) => { await runOs('keychain', '/usr/bin/security', ['-i'], `add-generic-password -U -s yash -a master-key -w ${key.toString('hex')}\n`); return null; },
    load: async () => Buffer.from((await runOs('keychain', '/usr/bin/security', ['-i'], 'find-generic-password -s yash -a master-key -w\n')).trim(), 'hex'),
  },
  'secret-service': {
    backend: 'secret-service',
    create: async (key) => { await runOs('secret-service', 'secret-tool', ['store', '--label=yash master key', 'service', 'yash', 'account', 'master-key'], key.toString('hex')); return null; },
    load: async () => Buffer.from((await runOs('secret-service', 'secret-tool', ['lookup', 'service', 'yash', 'account', 'master-key'], '')).trim(), 'hex'),
  },
};
export const osProtector = (): Protector => PROTECTORS[process.platform === 'win32' ? 'dpapi' : process.platform === 'darwin' ? 'keychain' : 'secret-service'];

// Master keys are read at most once per process per protector, file, and blob; kept only in memory.
const masters = new WeakMap<Protector, Map<string, Promise<Buffer>>>();

export function openSecrets(opts: { cwd?: string; home?: string; protector?: Protector; rename?: typeof renameSync } = {}): SecretStore {
  const protector = opts.protector ?? osProtector();
  const rename = opts.rename ?? renameSync;
  let lock: Promise<unknown> = Promise.resolve();
  const serial = <T>(f: () => Promise<T>): Promise<T> => { const next = lock.then(f, f); lock = next.catch(() => {}); return next; };

  const dir = () => {
    try {
      let workspace = opts.cwd ?? process.cwd();
      try { workspace = realpathSync(workspace); } catch { /* keep lexical path */ }
      return settingsDir(workspace, opts.home ?? homedir());
    } catch { throw new Error(ERR.location); }
  };
  const read = (): { path: string; file?: StoreFile } => {
    const path = join(dir(), FILE);
    let entry;
    try { entry = lstatSync(path, { throwIfNoEntry: false }); } catch { throw new Error(ERR.malformed); }
    if (!entry) return { path };
    if (!entry.isFile()) throw new Error(ERR.location);
    if (entry.size > MAX_FILE_BYTES) throw new Error(ERR.malformed);
    let v: any;
    try { v = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new Error(ERR.malformed); }
    if (!v || typeof v !== 'object' || v.version !== 1 || !BACKENDS.includes(v.backend) || !v.entries || typeof v.entries !== 'object' || Array.isArray(v.entries)) throw new Error(ERR.malformed);
    if (v.backend === 'dpapi' ? !b64(v.master) || !v.master : v.master !== null) throw new Error(ERR.malformed);
    const entries = new Map<string, Entry>();
    for (const [name, e] of Object.entries(v.entries as Record<string, any>)) {
      if (!NAME.test(name) || !e || typeof e !== 'object' || !b64(e.iv, 12) || !b64(e.tag, 16) || !b64(e.data)) throw new Error(ERR.malformed);
      entries.set(name, { iv: e.iv, tag: e.tag, data: e.data });
    }
    if (v.backend !== protector.backend) throw new Error(ERR.backend);
    return { path, file: { backend: v.backend, master: v.master, entries } };
  };
  const write = (path: string, file: StoreFile) => {
    const entries = Object.fromEntries([...file.entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ version: 1, backend: file.backend, master: file.master, entries }), { flag: 'wx', mode: 0o600 });
      rename(tmp, path); // atomic: a failed write leaves the previous file intact
    } catch { try { rmSync(tmp, { force: true }); } catch { /* preserve the fixed error */ } throw new Error('Key store file could not be written.'); }
  };
  const masterKey = (path: string, master: string | null) => {
    let cache = masters.get(protector);
    if (!cache) masters.set(protector, cache = new Map());
    const id = `${path}\0${master ?? ''}`;
    let key = cache.get(id);
    if (!key) {
      key = protector.load(master).then((k) => { if (!Buffer.isBuffer(k) || k.length !== 32) throw new Error(); return k; })
        .catch(() => { cache.delete(id); throw new Error(ERR.unlock); });
      cache.set(id, key);
    }
    return key;
  };

  return {
    get: (name) => serial(async () => {
      checkName(name);
      const { path, file } = read();
      const e = file?.entries.get(name);
      if (!file || !e) return;
      const key = await masterKey(path, file.master);
      try {
        const d = createDecipheriv('aes-256-gcm', key, Buffer.from(e.iv, 'base64'));
        d.setAAD(Buffer.from(name, 'utf8'));
        d.setAuthTag(Buffer.from(e.tag, 'base64'));
        return Buffer.concat([d.update(Buffer.from(e.data, 'base64')), d.final()]).toString('utf8');
      } catch { throw new Error(ERR.auth(name)); }
    }),
    set: (name, value) => serial(async () => {
      checkName(name);
      if (typeof value !== 'string' || !value || Buffer.byteLength(value) > MAX_VALUE_BYTES || /[\r\n\0]/.test(value)) throw new Error(ERR.value(name));
      const { path, file: existing } = read();
      let file = existing, key: Buffer;
      let newMaster: string | null | undefined;
      if (file) key = await masterKey(path, file.master);
      else {
        // ponytail: no cross-process lock; two first-time sets in separate processes can race. Add a lock file if that matters.
        key = randomBytes(32);
        let master: string | null;
        try { master = await protector.create(key); } catch { throw new Error(ERR.os(protector.backend)); }
        file = { backend: protector.backend, master, entries: new Map() };
        newMaster = master;
      }
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, iv);
      c.setAAD(Buffer.from(name, 'utf8'));
      const data = Buffer.concat([c.update(value, 'utf8'), c.final()]);
      file.entries.set(name, { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') });
      write(path, file);
      if (newMaster !== undefined) {
        let cache = masters.get(protector);
        if (!cache) masters.set(protector, cache = new Map());
        cache.set(`${path}\0${newMaster ?? ''}`, Promise.resolve(key));
      }
    }),
    remove: (name) => serial(async () => {
      checkName(name);
      const { path, file } = read();
      if (!file?.entries.delete(name)) return false;
      write(path, file);
      return true;
    }),
    names: () => serial(async () => [...(read().file?.entries.keys() ?? [])].sort()),
  };
}

// One store per process, opened on first need, so env-only setups never start an OS tool.
let shared: SecretStore | undefined;
const warned = new Set<string>();

const warnOnce = (name: string, warn?: (message: string) => void) => {
  if (warned.has(name)) return;
  warned.add(name);
  (warn ?? ((m) => process.stderr.write(m + '\n')))(T.keyStoreWarning(name));
};

/** Non-empty environment variable, then the key store, then fallback. Never writes process.env. A store failure warns once per name. */
export async function resolveKey(name: string, opts: { fallback?: string; cwd?: string; store?: SecretStore; warn?: (message: string) => void } = {}): Promise<string> {
  const env = process.env[name];
  if (env) return env;
  try {
    const value = await (opts.store ?? (shared ??= openSecrets({ cwd: opts.cwd }))).get(name);
    if (value) { addRedaction(value); return value; }
  } catch { warnOnce(name, opts.warn); }
  return opts.fallback ?? '';
}

/**
 * Adds every key-store value to the exact-value redaction set, so a stored key never reaches the event log even when this run
 * never resolves it. names() only reads the file, so with no secrets file the OS protector never starts. A failing entry or
 * unlock is skipped with the one-time warning; this never throws. The default (shared) store is loaded once per process.
 */
let loadedShared: Promise<void> | undefined;
export function loadRedactions(store?: SecretStore, opts: { cwd?: string; warn?: (message: string) => void } = {}): Promise<void> {
  const load = async (s: SecretStore) => {
    let names: string[];
    try { names = await s.names(); } catch { return; } // unreadable file: resolveKey reports it when a key is actually needed
    for (const name of names) {
      try { const value = await s.get(name); if (value) addRedaction(value); } catch { warnOnce(name, opts.warn); }
    }
  };
  if (store) return load(store);
  return loadedShared ??= load(shared ??= openSecrets({ cwd: opts.cwd }));
}
