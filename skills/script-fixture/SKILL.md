---
name: script-fixture
description: Write and run model-free YASH tests with --script fixtures.
---

# Script fixtures

1. A fixture is a JSON array; each item is one model response: `{"content"?, "tool_calls"?: [{"name","arguments"}], "finish_reason"?, "usage"?: {"prompt_tokens","completion_tokens"}, "error"?}`. String `arguments` are sent as-is (use for malformed-JSON tests). See `examples/demo.script.json`.
2. File operations: call `file_system` with an `operation` field. Deferred capabilities: `load_capabilities` in one response, the tool call in the next.
3. Run: `node src/cli.ts run "<prompt>" --script <file> --yes --json --config <file> --cwd <empty dir>`. Always pass `--config` so the real harness config cannot change results. `--yes` does not approve memory or registered capabilities.
4. Assert observable output: the stdout JSON line `{session_id, reason, detail, steps, text}`, the exit code (0 done, 2 other reason, 1 input/config error), and `node src/cli.ts log <id> --json --cwd <dir>` events.
5. Run tests with `npm test -- <file>` and `npm run test:bun`, never bare `node --test`: the scripts preload `tests/isolate-home.ts` so global memory does not leak into fixtures.
6. Do not assume Node/Bun parity (glob case and dotfile matching differ). Check both runtimes before documenting behavior.
