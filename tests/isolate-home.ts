// Preloaded for every test run: global YASH memory (~/.yash/memory.md) must not leak into fixtures.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'yash-test-home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
