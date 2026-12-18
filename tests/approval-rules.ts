import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS, type Config } from '../src/config.ts';
import { execute, readApprovalRules, ruleAllows, type ApprovalRule } from '../src/tools.ts';

const temp = (p: string) => mkdtempSync(join(tmpdir(), `yash-rules-${p}-`));
const writeRules = (home: string, value: unknown) => {
  mkdirSync(join(home, '.yash'), { recursive: true });
  writeFileSync(join(home, '.yash', 'approvals.json'), typeof value === 'string' ? value : JSON.stringify(value));
};
const RULES = { version: 1, rules: [{ tool: 'run_shell', command_prefix: 'npm test' }, { tool: 'file_system', path_prefix: 'src' }, { tool: 'file_system', path_prefix: '.' }] };
const config = { ...DEFAULTS, approval: 'ask' } as Config;

test('approvals: command rules match at a token boundary and never with shell metacharacters', () => {
  const rules: ApprovalRule[] = [{ tool: 'run_shell', command_prefix: 'npm test' }];
  const cwd = temp('ws');
  const ok = (command: string) => ruleAllows(rules, 'run_shell', { command }, cwd);
  assert.equal(ok('npm test'), true);
  assert.equal(ok('npm test -- x'), true);
  for (const bad of ['npm testing', 'npm test && rm x', 'npm test | tee x', 'npm test; rm x', 'npm test > x', 'npm test `x`', 'npm test $(x)', 'npm test\nrm x', 'npm tes'])
    assert.equal(ok(bad), false, bad);
  assert.equal(ruleAllows(rules, 'run_node', { code: 'npm test' }, cwd), false, 'rule names its tool');
  assert.equal(ruleAllows(rules, 'run_shell', { command: 'npm test' }, cwd, true), false, 'Research always asks');
});

test('approvals: path rules cover the workspace prefix only, never escapes or yash.config.json', () => {
  const cwd = temp('ws');
  const rules: ApprovalRule[] = [{ tool: 'file_system', path_prefix: 'src' }, { tool: 'file_system', path_prefix: '.' }];
  const write = (path: string) => ruleAllows(rules, 'file_system', { operation: 'write_file', path, content: 'x' }, cwd);
  assert.equal(write('src/a.ts'), true);
  assert.equal(ruleAllows([rules[0]], 'file_system', { operation: 'write_file', path: 'srcx/a.ts' }, cwd), false, 'prefix is a directory, not text');
  assert.equal(write('../x'), false);
  assert.equal(write('yash.config.json'), false);
  assert.equal(ruleAllows(rules, 'update_memory', { scope: 'project', note: 'x' }, cwd), false);
  assert.equal(ruleAllows(rules, 'knowledge_memory', { operation: 'write', scope: 'project', kind: 'memory', value: 'x' }, cwd), false);
});

test('approvals: read only from home; missing is empty, malformed is a notice; a new read sees the same rules', () => {
  const home = temp('home'), cwd = temp('ws');
  assert.deepEqual(readApprovalRules(cwd, home), { rules: [] });
  writeRules(cwd, RULES); // planted in the workspace: never read
  assert.deepEqual(readApprovalRules(cwd, home), { rules: [] });
  writeRules(home, RULES);
  const first = readApprovalRules(cwd, home);
  assert.equal(first.rules.length, 3);
  assert.deepEqual(readApprovalRules(cwd, home), first, 'a new session reads the same rules from home');
  for (const bad of ['{', { version: 2, rules: [] }, { version: 1, rules: [{ tool: 'run_shell', command_prefix: 'a', path_prefix: 'b' }] },
    { version: 1, rules: [{ tool: 'run_shell' }] }, { version: 1, rules: [{ tool: 'web_fetch', command_prefix: 'x' }] },
    { version: 1, rules: [{ tool: 'run_shell', command_prefix: 'x', extra: 1 }] },
    { version: 1, rules: Array.from({ length: 101 }, () => ({ tool: 'run_shell', command_prefix: 'x' })) }]) {
    writeRules(home, bad);
    const read = readApprovalRules(cwd, home);
    assert.deepEqual(read.rules, [], JSON.stringify(bad));
    assert.match(read.notice!, /malformed/);
  }
  // Home inside the workspace is refused, so a workspace cannot pose as home.
  assert.match(readApprovalRules(cwd, cwd).notice!, /malformed/);
});

test('approvals: execute runs a rule-approved call without asking; Research run_shell still asks', async () => {
  const cwd = temp('ws');
  const rules = readApprovalRules(cwd, (() => { const h = temp('home'); writeRules(h, RULES); return h; })()).rules;
  let asked = 0;
  const approve = async () => { asked++; return 'rejected' as const; };
  const written = await execute('file_system', JSON.stringify({ operation: 'write_file', path: 'src/a.ts', content: 'ok' }), { cwd, approve, config, approvalRules: rules });
  assert.equal(written.is_error, false, written.content);
  assert.equal(readFileSync(join(cwd, 'src', 'a.ts'), 'utf8'), 'ok');
  assert.equal(written.meta.approval_rule, true);
  assert.equal(asked, 0);
  const cfg = await execute('file_system', JSON.stringify({ operation: 'write_file', path: 'yash.config.json', content: '{}' }), { cwd, approve, config, approvalRules: rules });
  assert.equal(cfg.is_error, true);
  assert.equal(existsSync(join(cwd, 'yash.config.json')), false);
  assert.equal(asked, 1);
  const research = await execute('run_shell', JSON.stringify({ command: 'npm test' }), { cwd, approve, config, approvalRules: rules, markdownOnly: true });
  assert.match(research.content, /approval rejected/);
  assert.equal(asked, 2);
});
