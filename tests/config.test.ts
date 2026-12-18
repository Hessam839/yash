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
  assert.deepEqual(Object.keys(DEFAULTS), ['provider_name', 'api', 'base_url', 'model', 'reasoning_effort', 'lm_studio_base_url', 'lm_studio_provider_name', 'lm_studio_model', 'approval', 'max_tokens', 'max_steps', 'autopilot_timeout_ms', 'repeat_limit', 'max_output_chars', 'max_stream_chars',
    'max_file_bytes', 'max_command_chars', 'shell_timeout_ms', 'max_attempts', 'request_timeout_ms', 'registrations', 'model_context_windows', 'web_search_url', 'web_search_fallback', 'duckduckgo_url', 'searxng_url', 'web_search_cli']);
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

test('config: web_search_url defaults to Brave, allows loopback http, rejects unsafe URLs', () => {
  assert.equal(DEFAULTS.web_search_url, 'https://api.search.brave.com/res/v1/web/search');
  const load = (url: unknown) => loadConfig(file(JSON.stringify({ web_search_url: url }))).web_search_url;
  for (const ok of ['http://127.0.0.1:8080/search', 'http://localhost/s', 'http://[::1]:9/x', 'https://search.example.org/v1/web'])
    assert.equal(load(ok), ok);
  for (const bad of ['http://example.org/search', 'http://127.0.0.1.example.org/x', 'https://user:pass@example.org/s', 'https://user@example.org/s',
    'https://example.org/s?key=1', 'https://example.org/s?', 'https://example.org/s#frag', 'ftp://127.0.0.1/s', 'not a url', '', 5])
    assert.throws(() => load(bad), /invalid value for "web_search_url"/, String(bad));
});

test('config: searxng_url is off by default; allows https, loopback or private-IPv4 http, and rejects the rest', () => {
  assert.equal(DEFAULTS.searxng_url, '');
  const load = (url: unknown) => loadConfig(file(JSON.stringify({ searxng_url: url }))).searxng_url;
  for (const ok of ['', 'http://192.168.60.98:8888/', 'http://10.0.0.5/searx', 'http://172.16.0.1:8080/', 'http://172.31.255.255/', 'http://127.0.0.1:8888/', 'https://searx.example.org/'])
    assert.equal(load(ok), ok);
  for (const bad of ['http://searx.lan/', 'http://172.32.0.1/', 'http://192.169.1.1/', 'http://8.8.8.8/', 'http://192.168.60.98.evil.example/',
    'https://u:p@searx.example.org/', 'http://192.168.60.98:8888/search?format=json', 'http://192.168.60.98:8888/#x', 'ftp://192.168.1.1/', 5])
    assert.throws(() => load(bad), /invalid value for "searxng_url"/, String(bad));
  assert.throws(() => loadConfig(file(JSON.stringify({ web_search_url: 'http://192.168.1.1/' }))), /web_search_url/, 'private http stays SearXNG-only');
});

test('config: web_search_cli is an ordered list of known search CLIs, empty by default', () => {
  assert.deepEqual(DEFAULTS.web_search_cli, []);
  const load = (v: unknown) => loadConfig(file(JSON.stringify({ web_search_cli: v }))).web_search_cli;
  for (const ok of [[], ['ddgr'], ['googler', 'ddgr']]) assert.deepEqual(load(ok), ok);
  for (const bad of [['curl'], ['ddgr', 'ddgr'], 'ddgr', [1], null, ['/usr/bin/ddgr']])
    assert.throws(() => load(bad), /invalid value for "web_search_cli"/, JSON.stringify(bad));
});

test('config: web_search_fallback and duckduckgo_url defaults and validation', () => {
  assert.equal(DEFAULTS.web_search_fallback, 'duckduckgo');
  assert.equal(DEFAULTS.duckduckgo_url, 'https://html.duckduckgo.com/html/');
  const load = (o: Record<string, unknown>) => loadConfig(file(JSON.stringify(o)));
  assert.equal(load({ web_search_fallback: '' }).web_search_fallback, '');
  assert.equal(load({ web_search_fallback: 'duckduckgo' }).web_search_fallback, 'duckduckgo');
  for (const bad of ['google', 'DuckDuckGo', ' ', 0, null])
    assert.throws(() => load({ web_search_fallback: bad }), /invalid value for "web_search_fallback"/, String(bad));
  assert.equal(load({ duckduckgo_url: 'http://127.0.0.1:9/html/' }).duckduckgo_url, 'http://127.0.0.1:9/html/');
  for (const bad of ['http://html.duckduckgo.com/html/', 'https://u:p@html.duckduckgo.com/html/', 'https://html.duckduckgo.com/html/?q=x', 'https://html.duckduckgo.com/html/#x', ''])
    assert.throws(() => load({ duckduckgo_url: bad }), /invalid value for "duckduckgo_url"/, bad);
});

test('config: a provider api_key_env may be empty (keyless) or a variable name, nothing else', () => {
  const v2 = (api_key_env: unknown) => file(JSON.stringify({ config_version: 2, default_provider: 'p', providers: { p: { api: 'openai', base_url: 'http://127.0.0.1:1/v1', api_key_env } } }));
  assert.equal(loadConfig(v2('')).providers!.p.api_key_env, '');
  assert.equal(loadConfig(v2('MY_KEY')).providers!.p.api_key_env, 'MY_KEY');
  for (const bad of ['1KEY', 'A-B', 'A B']) assert.throws(() => loadConfig(v2(bad)), /providers\.p/, bad);
});
