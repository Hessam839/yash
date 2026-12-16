import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS, loadConfig } from '../src/config.ts';

const dir = mkdtempSync(join(tmpdir(), 'yash-cfg-'));
let n = 0;
const file = (content: string) => {
  const path = join(dir, `c${n++}.json`);
  writeFileSync(path, content);
  return path;
};

test('config: defaults, then the file, then flags; a BOM is tolerated', () => {
  assert.deepEqual(loadConfig(), DEFAULTS);
  assert.deepEqual(Object.keys(DEFAULTS), ['provider_name', 'api', 'base_url', 'model', 'reasoning_effort', 'lm_studio_base_url', 'lm_studio_provider_name', 'lm_studio_model', 'approval', 'max_tokens', 'max_steps', 'repeat_limit', 'max_output_chars', 'max_stream_chars',
    'max_file_bytes', 'max_command_chars', 'shell_timeout_ms', 'max_attempts', 'request_timeout_ms', 'registrations', 'model_context_windows']);
  const path = file('\uFEFF' + JSON.stringify({ provider_name: 'Example Gateway', api: 'anthropic', model: 'مدل', max_steps: 7 }));
  assert.deepEqual(loadConfig(path), { ...DEFAULTS, provider_name: 'Example Gateway', api: 'anthropic', model: 'مدل', max_steps: 7 });
  assert.equal(loadConfig(path, { max_steps: 2 }).max_steps, 2);
  assert.equal(loadConfig(undefined, { repeat_limit: 5 }).repeat_limit, 5);
  assert.equal(DEFAULTS.max_stream_chars, 1_000_000);
  assert.equal(DEFAULTS.max_steps, 150); // loading never mutates the defaults
});

test('config: nested providers select explicit default, reject invalid inactive profiles', () => {
  const schema = { config_version: 2, providers: { first: { api: 'anthropic', base_url: 'https://example.org/v1' }, local: { api: 'openai', base_url: 'http://localhost:1234/v1', model: 'local-model' } }, default_provider: 'local' };
  const load = () => loadConfig(file(JSON.stringify(schema)));
  assert.equal(load().model, 'local-model');
  assert.equal(load().providers?.first.api, 'anthropic');
  schema.providers.first.api = 'typo';
  assert.throws(load, /providers.first/);
});

test('config: fail-closed on unknown keys, wrong types and unreadable files', () => {
  const bad = (content: string, pattern: RegExp) => assert.throws(() => loadConfig(file(content)), pattern, content);
  bad('{"max_stepz": 5}', /unknown config key "max_stepz"/);
  bad('{"api_key": "sk-secret"}', /unknown config key "api_key"/); // the key cannot live in the file
  bad('{"__proto__": {"max_steps": 1}}', /unknown config key "__proto__"/);
  bad('{"max_steps": "25"}', /invalid value for "max_steps" in config; expected an integer from 1 to 2147483647/);
  bad('{"max_steps": 0}', /"max_steps"/);
  bad('{"max_steps": 2.5}', /"max_steps"/);
  bad('{"shell_timeout_ms": 2147483648}', /"shell_timeout_ms"/); // above 2^31-1 Node fires a timer after 1 ms
  for (const max_stream_chars of [0, 2 ** 31]) bad(JSON.stringify({ max_stream_chars }), /max_stream_chars/);
  bad('{"shell_timeout_ms": null}', /"shell_timeout_ms"/);
  bad('{"model_context_windows":{"m":"8192"}}', /"model_context_windows"/);
  bad('{"reasoning_effort":"invalid"}', /"reasoning_effort"/);
  assert.equal(loadConfig(file('{"reasoning_effort":"high"}')).reasoning_effort, 'high');
  assert.deepEqual(loadConfig(file('{"model_context_windows":{"m":8192}}')).model_context_windows, { m: 8192 });
  for (const approval of ['ask', 'smart', 'allow', 'disable']) assert.equal(loadConfig(file(JSON.stringify({ approval }))).approval, approval);
  bad('{"approval":"always"}', /"approval"/);
  bad('{"approval":true}', /"approval"/);
  bad('{"model": 5}', /invalid value for "model" in config; expected a string/);
  bad('[]', /the config must be a JSON object/);
  bad('"x"', /the config must be a JSON object/);
  bad('{"max_steps": ', /cannot read config file/);
  assert.throws(() => loadConfig(join(dir, 'missing.json')), /cannot read config file ".*missing\.json"/);
  assert.throws(() => loadConfig(undefined, { max_steps: NaN }), /"max_steps"/); // --max-steps abc
});
