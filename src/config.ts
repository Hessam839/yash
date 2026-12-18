import { readFileSync } from 'node:fs';
import { T } from './text.ts';
import { validRegistrations, type Registration } from './registrations.ts';

const APPROVAL_MODES = ['ask', 'smart', 'allow', 'disable'] as const;
export type ApprovalMode = typeof APPROVAL_MODES[number];
export const isApprovalMode = (value: unknown): value is ApprovalMode => APPROVAL_MODES.some((mode) => mode === value);

export const REASONING_EFFORTS = ['', 'low', 'medium', 'high'] as const;
export type ReasoningEffort = typeof REASONING_EFFORTS[number];

export const CONTEXT_FRAME_BYTES = 16;
export const SHELL_PIPE_DRAIN_GRACE_MS = 2000;

// Every tunable of the harness, with its default. UNMEASURED = a guess until phase 2 measures it.
// The API key is deliberately absent: it lives only in the YASH_API_KEY environment variable.
export const DEFAULTS = {
  provider_name: '', // display label; empty uses the API protocol name
  api: 'openai', // wire protocol: 'openai' | 'anthropic'
  base_url: '', // API root including /v1
  model: '',
  reasoning_effort: '' as ReasoningEffort, // empty leaves effort to provider
  lm_studio_base_url: 'http://127.0.0.1:1234/v1', // chat API root; catalog uses /api/v0/models on same server
  lm_studio_provider_name: 'LM Studio',
  lm_studio_model: '', // optional; empty lets /model select from catalog
  approval: 'ask' as ApprovalMode,
  max_tokens: 16_000, // UNMEASURED; output cap per reply, sent only by the anthropic wire
  max_steps: 150, // UNMEASURED; per turn, or total in autopilot; excludes summary requests
  autopilot_timeout_ms: 3_600_000, // UNMEASURED; wall-clock budget for the full run
  repeat_limit: 3, // UNMEASURED; identical call+result N times in a row = one nudge, 2N = stop
  max_output_chars: 20_000, // UNMEASURED; tool output shown to the model
  max_stream_chars: 1_000_000, // UNMEASURED; combined shell output before stopping the command
  max_file_bytes: 1_000_000, // read_file refuses larger files
  max_command_chars: 2_000, // longer shell commands are denied, never truncated for display
  shell_timeout_ms: 300_000, // UNMEASURED
  max_attempts: 3, // UNMEASURED; provider attempts per request
  request_timeout_ms: 300_000, // UNMEASURED
  registrations: {} as Record<string, Registration>,
  model_context_windows: {} as Record<string, number>, // total tokens by model ID, when the API omits limits
  web_search_url: 'https://api.search.brave.com/res/v1/web/search', // Brave endpoint; receives the YASH_BRAVE_API_KEY header
  web_search_fallback: 'duckduckgo', // used when Brave is unavailable; '' disables (queries then reach Brave only)
  duckduckgo_url: 'https://html.duckduckgo.com/html/', // keyless HTML endpoint for the fallback
  searxng_url: '', // self-hosted SearXNG base URL, tried after Brave and before DuckDuckGo; '' disables
  web_search_cli: [] as string[], // installed search CLIs ('ddgr', 'googler'), tried in order after SearXNG; empty disables
};
export const SEARCH_CLIS = ['ddgr', 'googler'] as const;

// Search endpoints receive queries (and Brave a key): https only, except http on loopback for local tests. No credentials, query, or fragment.
// privateHttp: also allow http to private IPv4 literals (10/8, 172.16/12, 192.168/16) for a self-hosted engine on the LAN. Never hostnames: DNS could point anywhere.
export function validSearchUrl(value: unknown, privateHttp = false): value is string {
  if (typeof value !== 'string' || /[?#\s]/.test(value) || !URL.canParse(value)) return false;
  const u = new URL(value);
  const loopback = u.hostname === 'localhost' || u.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(u.hostname);
  const lan = privateHttp && /^(?:10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2})$/.test(u.hostname);
  return (u.protocol === 'https:' || (u.protocol === 'http:' && (loopback || lan))) && !u.username && !u.password;
}
type Profile = Pick<typeof DEFAULTS, 'api' | 'provider_name' | 'model' | 'base_url'> & { api_key_env: string };
export type Config = typeof DEFAULTS & { config_version?: 2; default_provider?: string; providers?: Record<string, Profile> };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

// Fail-closed: an unknown key or a wrong type stops the run instead of being ignored.
// overrides (command-line flags) win over the file; the file wins over DEFAULTS.
export function loadConfig(path?: string, overrides: Record<string, unknown> = {}): Config {
  let file: unknown = {};
  if (path !== undefined) {
    try {
      file = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')); // Windows editors prepend a BOM
    } catch (e) {
      throw new Error(T.configUnreadable(path, e instanceof Error ? e.message : String(e)));
    }
  }
  if (typeof file !== 'object' || file === null || Array.isArray(file)) throw new Error(T.configNotObject);
  const config: Record<string, unknown> = { ...DEFAULTS };
  let settings = { ...file } as Record<string, unknown>;
  if (settings.config_version === 1) delete settings.config_version;
  else if ('config_version' in settings) {
    const { config_version, providers, default_provider, ...global } = settings;
    if (config_version !== 2) throw new Error(T.configBadValue('config_version', '1 or 2'));
    if (!object(providers) || typeof default_provider !== 'string' || !Object.hasOwn(providers, default_provider)) throw new Error(T.configBadValue('default_provider', 'a configured provider ID'));
    const profiles: Record<string, Profile> = Object.create(null);
    for (const [id, p] of Object.entries(providers)) {
      if (!id.trim() || !object(p) || Object.entries(p).some(([k,v]) => !['provider_name','api','base_url','model','api_key_env'].includes(k) || typeof v !== 'string') ||
          !(p.api === 'openai' || p.api === 'anthropic') || typeof p.base_url !== 'string' || !/^https?:\/\//i.test(p.base_url) || !URL.canParse(p.base_url) ||
          (p.api_key_env !== undefined && p.api_key_env !== '' && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(p.api_key_env)))) throw new Error(T.configBadValue(`providers.${id}`, 'provider settings'));
      profiles[id] = { provider_name: id, model: '', api_key_env: '', ...p, api: p.api, base_url: p.base_url };
    }
    for (const key of Object.keys(global)) if (key in profiles[default_provider] || key.startsWith('lm_studio_')) throw new Error(T.configUnknownKey(key));
    const { api_key_env, ...active } = profiles[default_provider];
    Object.assign(config, { config_version, providers: profiles, default_provider });
    settings = { ...global, ...active };
  }
  for (const [key, value] of Object.entries({ ...settings, ...overrides })) {
    if (!Object.hasOwn(DEFAULTS, key)) throw new Error(T.configUnknownKey(key));
    if (key === 'approval' && !isApprovalMode(value)) throw new Error(T.configBadValue(key, APPROVAL_MODES.join(' | ')));
    if (key === 'reasoning_effort' && !REASONING_EFFORTS.some((effort) => effort === value)) throw new Error(T.configBadValue(key, 'empty string | low | medium | high'));
    if (key === 'registrations') {
      if (!validRegistrations(value)) throw new Error(T.configBadValue(key, 'valid ext_ function, MCP tool, or skill registrations'));
      config[key] = value;
      continue;
    }
    if (key === 'web_search_cli') {
      if (!Array.isArray(value) || value.some((v) => !SEARCH_CLIS.includes(v)) || new Set(value).size !== value.length)
        throw new Error(T.configBadValue(key, `a list of distinct names from: ${SEARCH_CLIS.join(', ')}`));
      config[key] = value;
      continue;
    }
    if (key === 'model_context_windows') {
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
          Object.entries(value).some(([id, n]) => !id.trim() || !Number.isSafeInteger(n) || n < 2)) {
        throw new Error(T.configBadValue(key, 'an object mapping model IDs to integer context windows of at least 2 tokens'));
      }
      config[key] = value;
      continue;
    }
    if (key === 'web_search_fallback' && value !== 'duckduckgo' && value !== '') throw new Error(T.configBadValue(key, "'duckduckgo' or an empty string to disable"));
    if (key === 'searxng_url' && value !== '' && !validSearchUrl(value, true)) throw new Error(T.configBadValue(key, 'an empty string, or an https URL (http only for loopback or private IPv4 addresses) without credentials, query, or fragment'));
    if ((key === 'web_search_url' || key === 'duckduckgo_url') && !validSearchUrl(value)) throw new Error(T.configBadValue(key, 'an https URL (http only for loopback hosts) without credentials, query, or fragment'));
    const numeric = typeof config[key] === 'number';
    // 2^31-1 is the largest delay a Node timer honours; larger values fire after 1 ms
    const valid = numeric ? Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 2 ** 31 - 1 : typeof value === 'string';
    if (!valid) throw new Error(T.configBadValue(key, numeric ? T.wantInteger : T.wantString));
    config[key] = value;
  }
  return config as Config;
}
