// Test-only preload for CLI subprocesses (node --import): replaces the OS protectors so no real DPAPI/Keychain/Secret Service runs.
// The master key sits in <HOME>/fake-master. YASH_TEST_PROTECTOR=fail makes unlocking fail.
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PROTECTORS, type Backend } from '../src/secrets.ts';

const file = () => join(homedir(), 'fake-master');
for (const backend of Object.keys(PROTECTORS) as Backend[]) {
  PROTECTORS[backend] = {
    backend,
    create: async (key) => { writeFileSync(file(), key.toString('hex')); return backend === 'dpapi' ? 'ZmFrZQ==' : null; },
    load: async () => {
      if (process.env.YASH_TEST_PROTECTOR === 'fail') throw new Error('fake protector failure');
      return Buffer.from(readFileSync(file(), 'utf8'), 'hex');
    },
  };
}
