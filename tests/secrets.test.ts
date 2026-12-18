import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRedactions, openSecrets, PROTECTORS, type Protector } from '../src/secrets.ts';
import { Store } from '../src/db.ts';

const temp = (p: string) => mkdtempSync(join(tmpdir(), `yash-secrets-${p}-`));
// Fake DPAPI: the "blob" is the key XOR 0x5a, base64. Counts unwraps to check the per-process cache.
const fake = (over: Partial<Protector> = {}) => {
  const p = { loads: 0, backend: 'dpapi' as const,
    create: async (key: Buffer) => Buffer.from(key.map((b) => b ^ 0x5a)).toString('base64'),
    load: async (master: string | null) => { p.loads++; return Buffer.from(Buffer.from(master!, 'base64').map((b) => b ^ 0x5a)); },
    ...over };
  return p;
};
const setup = (protector: Protector = fake()) => {
  const home = temp('home'), cwd = temp('ws');
  return { home, cwd, protector, file: join(home, '.yash', 'secrets.json'), open: (p = protector) => openSecrets({ home, cwd, protector: p }) };
};
const SECRET = 'sk-test-0123456789abcdef-SECRET';

test('secrets: round-trip, names without values, plaintext never on disk, master read once', async () => {
  const s = setup();
  const store = s.open();
  assert.equal(await store.get('YASH_API_KEY'), undefined);
  await store.set('YASH_API_KEY', SECRET);
  await store.set('OTHER_KEY', 'üñí value');
  assert.equal(await store.get('YASH_API_KEY'), SECRET);
  assert.equal(await store.get('OTHER_KEY'), 'üñí value');
  assert.deepEqual(await store.names(), ['OTHER_KEY', 'YASH_API_KEY']);
  const raw = readFileSync(s.file, 'utf8');
  assert.ok(!raw.includes(SECRET) && !raw.includes('üñí'));
  const parsed = JSON.parse(raw);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.backend, 'dpapi');
  assert.equal(typeof parsed.master, 'string');
  assert.deepEqual(Object.keys(parsed.entries.YASH_API_KEY).sort(), ['data', 'iv', 'tag']);
  assert.equal(Buffer.from(parsed.entries.YASH_API_KEY.iv, 'base64').length, 12);
  // Overwrite uses a fresh IV.
  await store.set('YASH_API_KEY', SECRET);
  assert.notEqual(JSON.parse(readFileSync(s.file, 'utf8')).entries.YASH_API_KEY.iv, parsed.entries.YASH_API_KEY.iv);
  assert.equal(await s.open().get('YASH_API_KEY'), SECRET);
  assert.equal((s.protector as ReturnType<typeof fake>).loads, 0, 'key created this process stays in memory');
  const p2 = fake();
  assert.equal(await s.open(p2).get('YASH_API_KEY'), SECRET);
  assert.equal(await s.open(p2).get('OTHER_KEY'), 'üñí value');
  assert.equal(p2.loads, 1, 'master key unwrapped at most once');
  assert.equal(await store.remove('OTHER_KEY'), true);
  assert.equal(await store.remove('OTHER_KEY'), false);
  assert.deepEqual(await store.names(), ['YASH_API_KEY']);
});

test('secrets: tampered data, IV, tag, or renamed entry fail authentication without leaking', async () => {
  const s = setup();
  await s.open().set('A_KEY', SECRET);
  await s.open().set('B_KEY', 'other-value');
  const original = readFileSync(s.file, 'utf8');
  const flip = (b64: string) => { const b = Buffer.from(b64, 'base64'); b[0] ^= 1; return b.toString('base64'); };
  const cases: [string, (f: any) => void][] = [
    ['data', (f) => { f.entries.A_KEY.data = flip(f.entries.A_KEY.data); }],
    ['iv', (f) => { f.entries.A_KEY.iv = flip(f.entries.A_KEY.iv); }],
    ['tag', (f) => { f.entries.A_KEY.tag = flip(f.entries.A_KEY.tag); }],
    ['rename', (f) => { f.entries.A_KEY = f.entries.B_KEY; }],
  ];
  for (const [label, edit] of cases) {
    const f = JSON.parse(original);
    edit(f);
    writeFileSync(s.file, JSON.stringify(f));
    await assert.rejects(s.open().get('A_KEY'), (e: Error) => {
      assert.equal(e.message, 'Key store entry A_KEY failed authentication.', label);
      return true;
    });
  }
  writeFileSync(s.file, original);
  assert.equal(await s.open().get('A_KEY'), SECRET);
});

test('secrets: wrong or missing master key fails; malformed file fails', async () => {
  const s = setup();
  await s.open().set('A_KEY', SECRET);
  await assert.rejects(s.open(fake({ load: async () => randomBytes(32) })).get('A_KEY'), { message: 'Key store entry A_KEY failed authentication.' });
  await assert.rejects(s.open(fake({ load: async () => { throw new Error(`os said ${SECRET}`); } })).get('A_KEY'), { message: 'Key store master key could not be unlocked.' });
  await assert.rejects(s.open(fake({ load: async () => Buffer.alloc(5) })).get('A_KEY'), { message: 'Key store master key could not be unlocked.' });
  await assert.rejects(s.open({ ...fake(), backend: 'keychain' }).get('A_KEY'), { message: 'Key store was created with a different OS backend.' });
  const f = JSON.parse(readFileSync(s.file, 'utf8'));
  writeFileSync(s.file, JSON.stringify({ ...f, master: null }));
  await assert.rejects(s.open(fake()).get('A_KEY'), { message: 'Key store file is malformed.' });
  writeFileSync(s.file, '{not json');
  await assert.rejects(s.open().names(), { message: 'Key store file is malformed.' });
  // Missing OS backend on first set.
  const t = setup(fake({ create: async () => { throw new Error('no backend'); } }));
  await assert.rejects(t.open().set('A_KEY', SECRET), { message: 'Key store OS protection (dpapi) is unavailable.' });
});

test('secrets: invalid names and values are rejected', async () => {
  const store = setup().open();
  for (const name of ['', '1ABC', 'A-B', 'A B', 'A'.repeat(65), 'ÄKEY', 'A\nB'])
    await assert.rejects(store.set(name, 'v'), /Invalid key name/, JSON.stringify(name));
  await assert.rejects(store.get('../x'), /Invalid key name/);
  await store.set('A'.repeat(64), 'ok');
  for (const value of ['', 'a\nb', 'a\rb', 'a\0b', 'x'.repeat(8193), 'é'.repeat(4097)])
    await assert.rejects(store.set('A_KEY', value), (e: Error) => /^Invalid value for key A_KEY/.test(e.message) && !e.message.includes(value || '\u0001'));
  await store.set('A_KEY', 'x'.repeat(8192));
  await store.set('__proto__', 'proto-value');
  assert.equal(await store.get('__proto__'), 'proto-value');
});

test('secrets: symlinked or in-workspace .yash directory is rejected', async () => {
  const home = temp('home'), target = temp('target'), cwd = temp('ws');
  symlinkSync(target, join(home, '.yash'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(openSecrets({ home, cwd, protector: fake() }).set('A_KEY', SECRET), { message: 'Key store location is unsafe.' });
  assert.deepEqual(readdirSync(target), []);
  const ws = temp('ws-home');
  await assert.rejects(openSecrets({ home: ws, cwd: ws, protector: fake() }).set('A_KEY', SECRET), { message: 'Key store location is unsafe.' });
  const nested = join(ws, 'sub');
  mkdirSync(nested);
  await assert.rejects(openSecrets({ home: nested, cwd: ws, protector: fake() }).names(), { message: 'Key store location is unsafe.' });
});

test('secrets: failed rename keeps the previous file and removes the temp file', async () => {
  const s = setup();
  await s.open().set('A_KEY', SECRET);
  const before = readFileSync(s.file, 'utf8');
  const broken = openSecrets({ home: s.home, cwd: s.cwd, protector: s.protector, rename: () => { throw new Error('disk full'); } });
  await assert.rejects(broken.set('B_KEY', 'other-value'), { message: 'Key store file could not be written.' });
  await assert.rejects(broken.remove('A_KEY'), { message: 'Key store file could not be written.' });
  assert.equal(readFileSync(s.file, 'utf8'), before);
  assert.deepEqual(readdirSync(join(s.home, '.yash')), ['secrets.json']);
  assert.equal(await s.open().get('A_KEY'), SECRET);
});

test('secrets: failed initial rename does not cache an unwritten master', async () => {
  const s = setup();
  const broken = openSecrets({ home: s.home, cwd: s.cwd, protector: s.protector, rename: () => { throw new Error('disk full'); } });
  await assert.rejects(broken.set('A_KEY', SECRET), { message: 'Key store file could not be written.' });
  assert.deepEqual(readdirSync(join(s.home, '.yash')), []);
  await s.open().set('A_KEY', SECRET);
  assert.equal(await s.open().get('A_KEY'), SECRET);
});

// Real OS integration: run on Windows desktops; hosted CI runners time out on CurrentUser DPAPI (the fake protector covers the logic).
test('secrets: real DPAPI round-trip', { skip: process.platform !== 'win32' || !!process.env.GITHUB_ACTIONS }, async () => {
  const key = randomBytes(32);
  const blob = await PROTECTORS.dpapi.create(key);
  assert.ok(blob && !blob.includes(key.toString('base64')));
  assert.deepEqual(await PROTECTORS.dpapi.load(blob), key);
  const home = temp('home'), cwd = temp('ws');
  await openSecrets({ home, cwd, protector: PROTECTORS.dpapi }).set('YASH_API_KEY', SECRET);
  assert.equal(await openSecrets({ home, cwd, protector: PROTECTORS.dpapi }).get('YASH_API_KEY'), SECRET);
});

test('secrets: loadRedactions redacts every stored value by exact value; a corrupted entry is skipped', async () => {
  const s = setup();
  // Values matching no SECRET pattern, never resolved through resolveKey.
  await s.open().set('PLAIN_KEY', 'zq9 plain value');
  await s.open().set('BROKEN_KEY', 'must stay readable');
  await s.open().set('Z_KEY', 'zz other stored value');
  const f = JSON.parse(readFileSync(s.file, 'utf8'));
  const tag = Buffer.from(f.entries.BROKEN_KEY.tag, 'base64'); tag[0] ^= 1;
  f.entries.BROKEN_KEY.tag = tag.toString('base64');
  writeFileSync(s.file, JSON.stringify(f));
  const p = fake();
  const warnings: string[] = [];
  await loadRedactions(s.open(p), { warn: (m) => warnings.push(m) });
  assert.equal(p.loads, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /BROKEN_KEY/);
  const db = new Store(join(temp('db'), 'yash.db'));
  try {
    db.createSession('s-1', 'm', s.cwd);
    db.append('s-1', 'user/message', { content: 'a zq9 plain value b zz other stored value c must stay readable' });
    assert.equal(db.events('s-1')[0].payload.content, 'a [REDACTED] b [REDACTED] c must stay readable');
  } finally { db.close(); }
});

test('secrets: loadRedactions without a secrets file never calls the protector', async () => {
  const s = setup();
  const p = fake({ load: async () => { throw new Error('protector must not run'); } });
  await loadRedactions(s.open(p), { warn: () => assert.fail('no warning expected') });
  assert.equal(p.loads, 0);
});
