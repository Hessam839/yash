# Changelog

## 1.0.2

- Derive tool argument types from their schemas while preserving runtime validation, additional-property behavior, and approval flow.
- Reuse provider-specific wire sizing for OpenAI and Anthropic context fitting, including UTF-8 bytes and Anthropic role merging. Parity and serialization-work tests pass; no latency improvement is claimed.
- Name internal context-framing and shell-pipe drain constants without adding configuration keys.
- Defer batch transactions until a parallel producer or other concrete atomic-batch use case exists.

## 1.0.0

- Windows x64 per-user installer with compiled JavaScript and bundled Node.js v26.7.0. No global PATH changes, credentials, or workspace state included.
- Full-screen and line-mode chat, SQLite session history, local session naming and loading, an editable draft, model selection, and a context usage gauge.
- Five workspace tools, including literal `edit_file`, with configurable approval and a streaming shell output limit. The shell is not sandboxed.
- OpenAI Chat Completions and Anthropic Messages with streaming, retry handling, and offline scripted runs.
- Documented Windows checks and recorded long-task and fault-injection measurements. Linux and macOS have not been verified for this release.
