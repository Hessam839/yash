import { readFileSync } from 'node:fs';
import { T } from './text.ts';

const APPROVAL_MODES = ['ask', 'allow', 'disable'] as const;
export type ApprovalMode = typeof APPROVAL_MODES[number];
export const isApprovalMode = (value: unknown): value is ApprovalMode => APPROVAL_MODES.some((mode) => mode === value);

export const CONTEXT_FRAME_BYTES = 16;
export const SHELL_PIPE_DRAIN_GRACE_MS = 2000;

// Every tunable of the harness, with its default. UNMEASURED = a guess until phase 2 measures it.
// The API key is deliberately absent: it lives only in the YASH_API_KEY environment variable.
export const DEFAULTS = {
  provider_name: '', // display label; empty uses the API protocol name
  api: 'openai', // wire protocol: 'openai' | 'anthropic'
  base_url: '', // API root including /v1
  model: '',
  approval: 'ask' as ApprovalMode,
  max_tokens: 16_000, // UNMEASURED; output cap per reply, sent only by the anthropic wire
  max_steps: 150, // UNMEASURED; model requests per turn
  repeat_limit: 3, // UNMEASURED; identical call+result N times in a row = one nudge, 2N = stop
  max_output_chars: 20_000, // UNMEASURED; tool output shown to the model
  max_stream_chars: 1_000_000, // UNMEASURED; combined shell output before stopping the command
  max_file_bytes: 1_000_000, // read_file refuses larger files
  max_command_chars: 2_000, // longer shell commands are denied, never truncated for display
  shell_timeout_ms: 300_000, // UNMEASURED
  max_attempts: 3, // UNMEASURED; provider attempts per request
  request_timeout_ms: 300_000, // UNMEASURED
  model_context_windows: {} as Record<string, number>, // total tokens by model ID, when the API omits limits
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
    if (key === 'approval' && !isApprovalMode(value)) throw new Error(T.configBadValue(key, APPROVAL_MODES.join(' | ')));
    if (key === 'model_context_windows') {
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
          Object.entries(value).some(([id, n]) => !id.trim() || !Number.isSafeInteger(n) || n < 2)) {
        throw new Error(T.configBadValue(key, 'an object mapping model IDs to integer context windows of at least 2 tokens'));
      }
      config[key] = value;
      continue;
    }
    const numeric = typeof config[key] === 'number';
    // 2^31-1 is the largest delay a Node timer honours; larger values fire after 1 ms
    const valid = numeric ? Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 2 ** 31 - 1 : typeof value === 'string';
    if (!valid) throw new Error(T.configBadValue(key, numeric ? T.wantInteger : T.wantString));
    config[key] = value;
  }
  return config as Config;
}
