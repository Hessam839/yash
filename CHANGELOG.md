# Changelog

## 1.4.0

- Windows installer ships a full `yash.config.json` with every setting at its default. It is installed only when missing, never overwritten on upgrade, and kept on uninstall.
- Add task `status` (`todo`, `doing`, `done`) to PLAN.json. Autopilot saves it after each task and skips `done` tasks on later runs, so a rerun resumes where the last one stopped. Status is never written over an edit made during the run. The sidebar plan progress also reads saved status.
- Add Research `web_fetch` for reading one page as text, with approval on every call. Add optional `web_search_cli` backends (`ddgr`, `googler`) run from `PATH` without a shell, after SearXNG and before DuckDuckGo.
- Add optional self-hosted SearXNG to `web_search` with `searxng_url` (empty by default). It runs after Brave and before the DuckDuckGo fallback, through its `format=json` API, with http allowed only for loopback or private IPv4 addresses.
- Show plan progress at the bottom of the full-screen sidebar on terminals at least 80 columns wide: `PLAN.json` tasks with `[x]` done, `[>]` in progress, `[!]` failed, and `[ ]` pending. Status comes from the newest Autopilot run of the exact `PLAN.json` bytes (SHA-256 now recorded in `autopilot/plan`), persists in the workspace database, and resets to pending when the file changes. Hidden when `PLAN.json` is missing or invalid.
- Add an encrypted key store managed with `yash keys set|list|remove`. Keys live in `<home>/.yash/secrets.json`, encrypted with AES-256-GCM under a master key protected by DPAPI (Windows), the login Keychain (macOS), or the Secret Service (Linux). Environment variables still win; the store is used only when a variable is unset. Values are entered by hidden prompt or stdin, never arguments, and loaded keys are redacted from session events.
- Add Build, Plan, Research, and Conversation modes to full-screen chat. Show the active mode in the footer and cycle with Ctrl+M (Ctrl+] on legacy terminals). Plan uses workspace reads and PLAN.json writes; Conversation uses no tools.
- Add Research `web_search` using Brave (`YASH_BRAVE_API_KEY` from environment or `yash keys`) with a configurable `web_search_fallback` DuckDuckGo HTML scrape; `web_search_url` and `duckduckgo_url` select trusted endpoints. Research can save Markdown via `write_file`; `run_shell` and `run_node` always prompt. Approved scripts can still write any file. Queries may reach two third parties; the scrape may be blocked or break.

## 1.3.0

- Add `code_mode` and its skill guide for bounded JSON batches with per-step approvals and compact output.
- Group workspace operations under `file_system` and add recursive basename glob search. Case and dotfile matching follow the runtime.
- Add `load_capabilities` for per-turn tool discovery. Deferred capabilities become callable on the next model request; loading does not grant approval.
- Add `run_node` for CommonJS execution in Node.js without a shell, under the same approval, timeout, and output limits as `run_shell`.
- Add `knowledge_memory` for project and global Markdown documents. Replacing or clearing a document requires confirmation even with `--yes`.
- Register local functions, MCP tools, and skill files in trusted configuration. CLI and TUI approval prompts show the configured target.
- Harden workspace path checks against symlink escapes, cap provider error bodies, and fix rendering at zero width.

## 1.2.1

- Add `update_memory`: the model proposes one note; each append needs explicit confirmation, even with `--yes`. Project and global scopes.
- Add `/attach` and `/detach` for one JPEG, PNG, or UTF-8 text file per prompt. Images are stored under `.yash/attachments/` by hash; later turns do not resend them.
- Save the chosen theme in workspace SQLite preferences.
- Run queued full-screen chat prompts automatically in FIFO order. Ctrl+C cancels the current turn and pauses pickup.
- Add Forest, Lavender, Sunset, Glacier, Amber, and Slate themes. Preview palettes live in `/themes` without restarting.

## 1.2.0

- Add `ask_user` for questions with 2–9 numbered choices in full-screen and line modes. Without a terminal, it returns an error instead of choosing.
- Replace tool approval prompt with `1` Allow once, `2` Always allow exact call for this session, and `3` Deny. No Ctrl+R step; `y` and `n` remain shortcuts.
- Add named provider profiles, LM Studio discovery, and provider, model, and reasoning-effort selection in full-screen chat.
- Add a prompt queue and read-only user and workspace memory. Improve context fitting and show progress during longer turns.
- Add Node and Bun launch options. Windows installer manages its own user PATH entry.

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
