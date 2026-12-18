# Changelog

## 1.5.1

- **`run_shell` on Windows:** Persian and other non-ASCII output from `cmd.exe` builtins (such as `echo`) is no longer turned into `????` on systems whose console code page is not UTF-8. `cmd.exe` reads the code page once per command line, so the old `chcp 65001 && <command>` never applied to the command itself. An outer `cmd` now switches to UTF-8 and a fresh inner `cmd` runs the command; quoting, `&`, `|`, `%`, and exit codes behave as before. Without a console, builtins still use the system code page.
- **CI:** the Windows job is green. The real DPAPI key-store test is skipped on hosted GitHub runners, where CurrentUser DPAPI does not answer; it still runs on Windows desktops, and the fake protector covers the logic. Linux and macOS jobs run but are non-blocking: some web-search, registration, and memory tests still fail there (those platforms remain unverified).

## 1.5.0

- **Key-store redaction:** at the start of `run` and `chat`, every value in the encrypted key store is added to exact-value redaction, so a stored key never reaches the event log even if this run never uses it. Only when `secrets.json` exists, so env-only setups start no OS tool. Pattern redaction stays as the fallback.
- **Context estimate calibration:** after the first reply that reports `prompt_tokens`, the context estimate scales wire bytes by that ratio plus 10% (never above the byte count) for the rest of the session. Before that, or without usage, the estimate is unchanged. `request/header` usage gains an additive `calibrated: true` when applied. The v1.5 baseline measured the old estimate at about 1.8x real tokens.
- **`mcp_server` registrations:** one entry per MCP server with a required `tools` allowlist. Each listed tool becomes `<id>_<tool>` with the server's schema; server tools not listed are never exposed. All calls to one entry within a turn share one MCP session, closed at turn end or cancel. Existing `mcp` entries are unchanged.
- **Approval rules (`~/.yash/approvals.json`):** opt-in persistent rules by command prefix (`run_shell`, `run_node`) or workspace path prefix (`file_system`). Read only from the home folder, never the workspace. Never cover `yash.config.json` writes, Research always-ask tools, memory confirmations, or extensions. A malformed file is ignored with one notice.
- **Benchmark and CI:** `npm run bench` (`scripts/research/bench.ts`) runs the five recorded live tasks; `--offline` uses scripted replies. Baseline in `docs/research/runs/v1.5-baseline.json`. GitHub Actions runs typecheck, tests (Node and Bun), smoke, and the offline benchmark: Windows required, Linux and macOS non-blocking.
- **Bun tests:** `npm run test:bun` uses a 30-second per-test timeout (Bun defaults to 5 s; CLI subprocess tests need longer), and the CLI key-store tests load their test protector by path under Bun, so they pass in a folder whose path contains spaces.
- **Research:** `docs/research/windows-restricted-shell.md` answers whether `run_shell` can run restricted on Windows without native code (partial; recommendation for 2.0).

- **TUI keys:** Ctrl+G no longer queues a prompt (use Ctrl+Enter) and Ctrl+M no longer cycles mode (use Ctrl+]). The footer hint now reads `Ctrl+T layout` instead of `^T layout`.
- **`yash add-provider`:** a new interactive command, or one that reads piped answers. It adds a provider to the trusted config and stores its key in the encrypted key store as `<ID>_API_KEY`, never in the config. It converts version-1 configs to version 2, keeping other settings, and writes atomically after validation. It then probes `{base_url}/models` and prints `connection OK (N models)` or a warning.
- **Anthropic prompt caching:** always on for the `anthropic` wire. Breakpoints go on the system prompt, the last tool, and the last user-role block, never on assistant blocks. New `cache_read_tokens` and `cache_write_tokens` appear in usage, the log, `yash metrics`, and the TUI TOKENS section (only when reported). Extended thinking is unchanged and still set by `reasoning_effort`.
- **`visualize` tool:** the model sends structured data and YASH draws a table, bar chart, or line chart as text.
  - It's offered in Build, Plan, and Research, and needs no approval.
  - The full-screen chat shows the full chart; line mode prints it to stdout.
  - Limits: 200 rows, 50 columns, 5 series, and 2000 points.
- **Markdown tables:** complete tables in assistant replies are drawn as boxed tables in the full-screen chat only. Stored text and line mode keep the raw Markdown.
- **New `src/chart.ts`:** the pure text renderer behind both features.
- **Layouts:** the full-screen chat has four layouts: Classic (default, unchanged), Refresh (header with context gauge, message markers, tool rail, rounded input box), Zen (one centred column of at most 88 cells; Ctrl+B shows the sidebar as a floating panel), and Cockpit (chat plus a right pane with Activity, Diff, Plan, and Session tabs; Tab, F2, F3). `/layout` previews with Enter/Esc, `/layout <name>` applies directly, and Ctrl+T cycles while idle. The choice is saved per workspace, independent of the theme. Cockpit below 110 columns shows Refresh without changing the saved choice.
- **Command menu:** moving through the `/` menu no longer repaints the whole screen, so it no longer flickers on terminals without synchronized output.
- **Tables:** long body cells wrap instead of being cut with `…`. `visualize` tables take `style`: `rounded` (new default), `grid` (the previous look), or `minimal`. In the full-screen chat, header rows use the accent colour, rules are dimmed, and charts are redrawn to fit the chat column; stored results are unchanged.
- **Wide characters:** CJK characters and emoji count as two terminal cells in the chat and in charts.

- Fix `model error: incomplete` stopping work when a gateway cuts a reply stream. The stream reader now parses a last line without a newline, `\r\n` framing, and `[DONE]`, and records `stream_end` (`done` or `eof`) in the log. A cut-off or empty reply is resent in the same step, up to `max_attempts` requests, with a visible notice. New `/retry` continues an interrupted job (also after `/load`), and Autopilot gives a builder turn that ended with `provider_error` or `length` one continuation turn before stopping.

- MCP registrations work with authenticated, current servers such as TinyFish. `api_key_env` names a key from the environment or `yash keys`, sent as a Bearer token to that URL only and redacted from results and logs. YASH accepts protocols `2025-11-25`, `2025-06-18`, and `2025-03-26`, any 2xx initialized reply, and event-stream replies. `"schema": "server"` uses the server's own argument schema (size- and shape-checked, cached 5 minutes) instead of `args`, so array and optional arguments work. Registrations that fail are left out with a notice. Example with `TINYFISH_API_KEY` in docs/reference.md.
- Search results and `web_fetch` URLs with an empty host (such as `http:///go/v1/...`) are rejected.

- Internal refactor, no behavior change: UI-free logic (provider construction and key resolution, the approval policy, Git status, PLAN task state) moves from `tui.ts` and `cli.ts` into `src/session.ts`; `planSidebar` moves to `src/screen.ts`. A test now enforces the layering.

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
