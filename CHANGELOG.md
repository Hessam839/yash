# Changelog

## 1.0.0

- Windows x64 per-user installer with compiled JavaScript and bundled Node.js v26.7.0. No global PATH changes, credentials, or workspace state included.
- Full-screen and line-mode chat, SQLite session history, local session naming and loading, an editable draft, model selection, and a context usage gauge.
- Five workspace tools, including literal `edit_file`, with configurable approval and a streaming shell output limit. The shell is not sandboxed.
- OpenAI Chat Completions and Anthropic Messages with streaming, retry handling, and offline scripted runs.
- Documented Windows checks and recorded long-task and fault-injection measurements. Linux and macOS have not been verified for this release.
