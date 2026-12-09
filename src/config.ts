import { readFileSync } from 'node:fs';
import { T } from './text.ts';

// Every tunable of the harness, with its default. UNMEASURED = a guess until phase 2 measures it.
// The API key is deliberately absent: it lives only in the YASH_API_KEY environment variable.
export const DEFAULTS = {
  api: 'openai', // wire protocol: 'openai' | 'anthropic'
  base_url: '', // API root including /v1
  model: '',
  max_tokens: 16_000, // UNMEASURED; output cap per reply, sent only by the anthropic wire
  max_steps: 25, // UNMEASURED; model requests per turn
  repeat_limit: 3, // UNMEASURED; identical call+result N times in a row = one nudge, 2N = stop
  max_output_chars: 20_000, // UNMEASURED; tool output shown to the model
  max_file_bytes: 1_000_000, // read_file refuses larger files
  max_command_chars: 2_000, // longer shell commands are denied, never truncated for display
  shell_timeout_ms: 60_000, // UNMEASURED
  max_attempts: 3, // UNMEASURED; provider attempts per request
  request_timeout_ms: 300_000, // UNMEASURED
};
export type Config = typeof DEFAULTS;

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
  for (const [key, value] of Object.entries({ ...file, ...overrides })) {
    if (!Object.hasOwn(DEFAULTS, key)) throw new Error(T.configUnknownKey(key));
    const numeric = typeof config[key] === 'number';
    // 2^31-1 is the largest delay a Node timer honours; larger values fire after 1 ms
    const valid = numeric ? Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 2 ** 31 - 1 : typeof value === 'string';
    if (!valid) throw new Error(T.configBadValue(key, numeric ? T.wantInteger : T.wantString));
    config[key] = value;
  }
  return config as Config;
}
