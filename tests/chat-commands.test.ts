import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/db.ts';
import { DEFAULTS } from '../src/config.ts';
import { handleChatCommand, type ChatCommandContext } from '../src/chat-commands.ts';

const ROOT = '/workspace/project';
const OUTSIDE = '/workspace/other';
const CONFIG = `${ROOT}/custom-config.json`;
const DB = ':memory:';
const store = new Store(DB);
store.createSession('s-current', 'effective-model', ROOT);
store.append('s-current', 'turn/start', {});
store.append('s-current', 'tool/call', { name: 'write_file', arguments: { path: 'private.txt' } });
store.append('s-current', 'tool/result', {
  name: 'write_file', is_error: true, content: 'denied', meta: { unknown: true },
});
store.append('s-current', 'turn/end', { reason: 'interrupted', detail: 'cancelled' });
store.createSession('s-other', 'other-model', OUTSIDE);

after(() => store.close());

const context: ChatCommandContext = {
  cwd: ROOT,
  configPath: CONFIG,
  dbPath: DB,
  config: { ...DEFAULTS, model: 'effective-model', base_url: 'secret-credential-value' },
  store,
  sessionId: 's-current',
};

test('help catalog and config report effective paths and settings without credentials', () => {
  const help = handleChatCommand('/help', context);
  assert.equal(help.handled, true);
  assert.match(help.text!, /\/help/);
  assert.match(help.text!, /\/status/);
  assert.match(help.text!, /\/log/);
  assert.match(help.text!, /\/layout \[classic\|refresh\|zen\|cockpit\] — Choose a screen layout \(TUI only\)/);

  const configHelp = handleChatCommand('/help config', context);
  assert.equal(configHelp.handled, true);
  assert.ok(configHelp.text!.includes(CONFIG));
  assert.ok(configHelp.text!.includes(DB));
  assert.ok(configHelp.text!.includes('effective-model'));
  assert.ok(!configHelp.text!.includes('secret-credential-value'));
});

test('status identifies an interrupted latest turn and handles no session', () => {
  const status = handleChatCommand('/status', context);
  assert.equal(status.handled, true);
  assert.ok(status.text!.includes(ROOT));
  assert.ok(status.text!.includes('effective-model'));
  assert.match(status.text!, /interrupted/i);

  const noSession = handleChatCommand('/status', { ...context, sessionId: undefined });
  assert.equal(noSession.handled, true);
  assert.match(noSession.text!, /no (current )?session/i);
});

test('log is bounded, summarizes tool errors and unknown effects, and isolates workspaces', () => {
  for (let i = 0; i < 80; i++) store.append('s-current', 'system/message', { content: `entry-${i}` });
  store.append('s-current', 'turn/start', {});
  store.append('s-current', 'tool/result', { name: 'write_file', is_error: true, meta: { unknown: true } });
  store.append('s-current', 'turn/end', { reason: 'interrupted' });

  const log = handleChatCommand('/log', context);
  assert.equal(log.handled, true);
  assert.match(log.text!, /error|failed/i);
  assert.match(log.text!, /unknown|uncertain/i);
  assert.ok(log.text!.length < 8_000);

  const outside = handleChatCommand('/log s-other', context);
  assert.equal(outside.handled, true);
  assert.match(outside.text!, /workspace/i);
  assert.doesNotMatch(outside.text!, /other-model/);
});

test('unknown command stays local; double slash escapes to ordinary prompt', () => {
  const unknown = handleChatCommand('/missing', context);
  assert.equal(unknown.handled, true);
  assert.match(unknown.text!, /unknown|not found/i);

  const escaped = handleChatCommand('//missing', context);
  assert.equal(escaped.handled, false);
  assert.equal(escaped.prompt, '/missing');
});
