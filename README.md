# YASH — Yet Another Simple Harness

A simple single-agent command-line harness (TypeScript + SQLite) for testing the results of harness-engineering research.

YASH یک هارنس تک‌عامل خط فرمان است: حلقهٔ «مدل، ابزار، نتیجه» با خروجی استریم، لاگ کامل رویدادها در SQLite و متریک دقیق. هدفش اجرای عملی یافته‌های پژوهش مهندسی هارنس و برگرداندن عددهای اندازه‌گیری‌شده به همان پژوهش است.

## نسخه‌ها

آخرین نسخهٔ منتشرشده [YASH v1.3.0](https://github.com/Hessam839/yash/releases/tag/v1.3.0) است. برای Windows 10 یا جدیدتر (x64)، [نصب‌کننده](https://github.com/Hessam839/yash/releases/download/v1.3.0/YASH-1.3.0-windows-x64-setup.exe) و [چک‌سام SHA-256](https://github.com/Hessam839/yash/releases/download/v1.3.0/SHA256SUMS.txt) را بگیرید. نصب‌کننده امضای دیجیتال ندارد، برای کاربر جاری نصب می‌شود و Node.js v26.7.0 را همراه دارد. مسیر پیش‌فرض `%LOCALAPPDATA%\Programs\YASH` است. حذف از بخش Apps ویندوز انجام می‌شود.

نسخهٔ کد منبع در [`package.json`](package.json) ثبت شده است. تغییرات این نسخه در [CHANGELOG.md](CHANGELOG.md#130) آمده‌اند. برای ساخت نصب‌کنندهٔ محلی، [راهنمای توسعه](docs/development.md) را ببینید.

برای کد منبع، [Node.js v26.7.0](https://nodejs.org/) را نصب و اجرا کنید:

```bash
npm ci
npm link
```

راهنمای کامل در [مرجع YASH](docs/reference.md) است.

## وضعیت و قابلیت‌ها

فرمان‌های گفتگو: `/help`، `/help <command>` و `/help config` برای راهنما و تنظیمات مؤثر؛ `/status` برای وضعیت workspace و نشست؛ `/context` برای آمار آخرین درخواست مدل؛ `/log [session-id]` برای خلاصهٔ آخرین نوبت؛ `/name <name>`، `/save`، `/sessions`، `/load <id-or-name>` و `/new` برای مدیریت نشست؛ و `/approve [ask|smart|allow|disable]` برای حالت تأیید. این فرمان‌ها محلی‌اند و به مدل فرستاده نمی‌شوند. `/model` و `/commands` فقط در گفتگوی تمام‌صفحه (TUI) در دسترس‌اند؛ `/exit` گفتگو را می‌بندد.

در TUI، `/commands` یا تایپ `/` منوی فرمان را باز می‌کند. برای فیلتر، چند حرف از ابتدای نام فرمان را بعد از `/` بنویسید (مثلاً `/mo`). با ↑/↓ گزینه را انتخاب کنید و Tab را بزنید تا فقط به پیش‌نویس افزوده شود؛ Tab فرمان را اجرا نمی‌کند. برای فرمان پارامتردار، متن را کامل کنید و سپس Enter بزنید. Enter هنگام باز بودن منو همچنان فرمان برجسته را اجرا می‌کند. فرمان ناشناخته مانند `/missing` پاسخ محلی می‌دهد؛ برای فرستادن متن آغازشونده با slash به مدل، آن را با `//` شروع کنید (مثلاً `//missing`). راهنمای کامل در [مرجع YASH](docs/reference.md) است. نشست‌ها خودکار در SQLite ذخیره می‌شوند.

اندازه‌گیری‌های اجرا روی دو پروتکل در [یافته‌های پژوهشی](docs/research/yash-findings.md) ثبت شده‌اند. Linux و macOS در این انتشار تأیید نشده‌اند.

- کد در `src/` و تست‌ها در `tests/`.
- نمونهٔ اجرای بدون مدل: [`examples/demo.script.json`](examples/demo.script.json).
- دو پروتکل provider: OpenAI Chat Completions و Anthropic Messages.

## طراحی در یک نگاه

- **یک فرایند، بدون وابستگی npm در زمان اجرا.** توسعه با اجرای مستقیم `.ts` روی Node ≥ 24؛ بستهٔ Windows جاوااسکریپت کامپایل‌شده و SQLite داخلی Node را دارد.
- **لاگ تنها منبع حقیقت است.** هر رویداد یک ردیف در جدول append-only است. تاریخچهٔ گفتگو، ادامهٔ نشست و متریک‌ها همه از همان جدول ساخته می‌شوند.
- **دو پروتکل provider:** OpenAI Chat Completions و Anthropic Messages، هر دو با استریم و tool calling.
- **ابزارهای داخلی:** `file_system` (خواندن، فهرست، جست‌وجو، نوشتن و ویرایش)، `ask_user`، `load_capabilities`، `list_capabilities`، `run_shell`، `run_node`، `git_diff`، `run_checks`، `update_memory`، `knowledge_memory` و `code_mode`. `list_capabilities` فقط در صورت ثبت قابلیت سفارشی در دسترس است. [جزئیات ابزارها و ثبت قابلیت‌ها](docs/reference.md#ابزارها).
- **قابل آزمون توسط عامل دیگر:** با `--script` پاسخ‌های مدل از فایل JSON خوانده می‌شود و بقیهٔ هارنس واقعی اجرا می‌شود؛ خروجی `--json` و کد خروج قرارداد ثابت دارند.
- **زبان رابط:** فقط انگلیسی. ترمینال‌های Windows متن فارسی را برعکس یا با جعبهٔ خالی نشان می‌دهند ([`spikes/001-tui-bidi`](spikes/001-tui-bidi/README.md)). دادهٔ فارسی (درخواست کاربر، پاسخ مدل، نام فایل) بدون تغییر ذخیره و استریم می‌شود. تاریخ‌ها ISO-8601 UTC.
- **همهٔ تنظیم‌ها در یک فایل کانفیگ** و ثبت‌شده در لاگ هر نوبت.

## ساختار مخزن

```text
.
├── README.md
├── IDEA.md                 ایدهٔ اولیه
├── package.json            اسکریپت‌های test / typecheck / yash
├── tsconfig.json           تنظیمات بررسی TypeScript
├── docs/
│   ├── architecture.md     اجزا، جریان یک نوبت، قاعده‌های طراحی، مرز امنیتی
│   ├── reference.md        CLI، کانفیگ، ابزارها، رویدادها، متریک‌ها
│   ├── development.md      روش کار، gateها، قواعد کد، بازخورد به پژوهش
│   └── dev-metrics.md      متریک فرایند توسعه: توکن، زمان، دوباره‌کاری
├── src/                    کد هارنس
├── tests/                  تست‌ها
├── examples/               اسکریپت نمونه برای اجرای بدون مدل
├── installer/              پروژهٔ Inno Setup برای Windows
├── scripts/                ساخت، دودآزمایی، اندازه‌گیری و متریک توسعه
├── devmetrics/             دادهٔ متریک توسعه (فقط عدد و زمان، بدون متن)
└── .hermes/plans/          طرح اجرایی و board
```

## استفاده

نصب‌کننده پوشهٔ نصب را به `PATH` کاربر اضافه می‌کند. پس از نصب، ترمینال تازه باز کنید و `yash --help` را اجرا کنید. حذف نصب فقط ورودی‌ای را برمی‌دارد که نصب‌کننده اضافه کرده است.

نصب‌کنندهٔ جدید `yash.config.json` را کنار `yash.cmd` می‌سازد. `base_url` و `model` را از اطلاعات ارائه‌دهنده پر کنید. برای Anthropic Messages، `api` را `anthropic` بگذارید؛ پیش‌فرض `openai` است. در اجرای سورس یا با `--config` می‌توانید فایل دیگری بدهید. کلید در متغیر محیطی `YASH_API_KEY` یا در key store رمزشده (`yash keys set YASH_API_KEY`) قرار می‌گیرد؛ هرگز در کانفیگ. نمونهٔ فایل تکمیل‌شده:

```json
{ "provider_name": "Example Gateway", "api": "openai", "base_url": "https://host/v1", "model": "..." }
```

`provider_name` is an optional TUI label. When blank or omitted, the header shows the API protocol name.

### Adding a provider (`yash add-provider`)

```text
yash add-provider                  interactive; or --config file to edit another config
```

It asks, in this order:

1. provider ID (`a-z`, `0-9`, `-`, `_`, at most 32);
2. a `y` to replace the provider if the ID already exists;
3. display name (default: the ID);
4. API type, `openai` or `anthropic` (default `openai`);
5. base URL (http or https, no credentials, query, or fragment);
6. model (optional; empty lets `/model` pick from the catalog);
7. API key (hidden; empty for keyless local servers);
8. whether to make it the default provider.

- **Piped stdin:** supply the same answers one per line. A wrong answer or missing line exits 1 without saving.
- **Where things go:**
  - The provider goes into the trusted config: `--config`, or the `yash.config.json` next to the harness, never the workspace.
  - The key goes into the encrypted key store as `<ID uppercased, - as _>_API_KEY`, for example `ROUTER_9_API_KEY` for `router-9`. It's never written to the config.
- **Old configs:** a version-1 config is converted to version 2. Its existing provider becomes profile `default` (key `YASH_API_KEY`), its LM Studio settings become profile `lmstudio`, and all other settings are kept.
- **Safe write:** the file is checked first and replaced atomically, so on any error the old file is untouched.
- **Connection probe:** afterwards it calls `{base_url}/models` with the new key and prints `connection OK (N models)`, or a warning with the HTTP status. A failed probe still exits 0, since the provider is saved.

### Encrypted key store (`yash keys`)

API keys no longer have to live in environment variables. Store them under their environment-variable names:

```text
yash keys set YASH_API_KEY        hidden prompt (no echo); or pipe the value: printf '%s\n' "$KEY" | yash keys set YASH_API_KEY
yash keys list                    names only, never values
yash keys remove YASH_API_KEY
```

- Values are read only from hidden terminal input or stdin (up to the first newline). A value given as an argument is rejected, so keys never land in shell history.
- File: `<home>/.yash/secrets.json`, never in the workspace. Entries use AES-256-GCM with a random master key protected by the OS: DPAPI (current user) on Windows, the login Keychain on macOS, and the Secret Service via `secret-tool` on Linux. No password prompt.
- The file is bound to the current OS user and machine; a copy elsewhere cannot be decrypted.
- Headless Linux without a Secret Service (no `secret-tool` or no D-Bus session) cannot use the store; it reports a clear error and environment variables still work.
- Resolution order: a non-empty environment variable, then the key store, then the built-in default (`lm-studio` for LM Studio). Environment variables still work unchanged, which keeps CI setups as they are.
- Loaded keys are never written to `process.env` or child processes, and a stored key echoed by the model or a tool is saved in session events as `[REDACTED]`.

### MCP servers with an API key (TinyFish example)

An `mcp_server` registration covers one server: `tools` lists exactly which server tools to expose (required), each as `<id>_<tool>` with the server's own argument schema. All calls to it within a turn share one MCP session. `api_key_env` names a key; YASH sends it as `Authorization: Bearer` to that URL only, and redacts it from results and logs. For TinyFish web search and page fetch:

```text
yash keys set TINYFISH_API_KEY
```

```json
"registrations": {
  "ext_tinyfish": { "kind": "mcp_server", "url": "https://agent.tinyfish.ai/mcp", "tools": ["search", "fetch_content"], "api_key_env": "TINYFISH_API_KEY", "description": "TinyFish web search and page fetch" }
}
```

This exposes `ext_tinyfish_search` and `ext_tinyfish_fetch_content`. The older one-tool `mcp` entries (`"kind": "mcp"`, `"tool"`, `"schema": "server"`) still work.

Every call still asks for approval. Never register tools that spend money (for example `top_up_wallet`). If `run_web_automation` returns an error, the run may still be executing: check `get_run` or `list_runs` before retrying. Details: [docs/reference.md](docs/reference.md#mcp-servers).

### Troubleshooting: `model error: incomplete`

The provider's reply stream ended without a finish reason, usually because a gateway cut a long stream. YASH now resends a cut-off or empty reply in the same step, up to `max_attempts` times (1 s, 2 s, 4 s apart), showing `Reply was cut off (incomplete); retrying 2/3`. If every attempt fails:

- type `/retry` in the same session to continue the task (tool results already done are kept; it also works after `/load`);
- in Autopilot, a cut-off builder turn gets one continuation turn automatically; if the run still stops, run `/autopilot` again, since tasks saved as `done` are skipped;
- check `stream_end` (`done` or `eof`) in `yash log <session> --json` to see how each stream ended.

Details: [docs/reference.md](docs/reference.md).

### Anthropic prompt caching

With `api: "anthropic"`, YASH always uses prompt caching. It marks three cache breakpoints:

- the system prompt;
- the last tool definition;
- the last block of the latest user or tool-result message.

There is no setting to turn it off; for a gateway that rejects `cache_control`, use the `openai` wire.

- **Metrics:** `yash metrics` and the TUI TOKENS section show `cache read tokens` and `cache write tokens` when the provider reports them.
- **Extended thinking:** still controlled by `reasoning_effort`.

### Charts and tables

- **`visualize` tool:** the model can call it to draw a `table` (`columns` + `rows`), a `bar` chart (`labels` + `values`), or a `line` chart (`series` of `{name, values}`, with optional x `labels`).
  - **Options:** optional `title` and `width` (20–200, default 72).
  - **Limits:** 200 rows or bars, 50 columns, 5 series, and 2000 points per series.
  - **Approval:** none needed.
  - **Modes:** offered in Build, Plan, and Research, but not in Conversation or the Autopilot planner.
  - **Display:** the full-screen chat shows the chart in place of the tool summary; line mode prints it to stdout; `--json` prints none.
- **Markdown tables:** in the full-screen chat, a complete Markdown table in a reply is drawn as a boxed table that fits the chat width.
  - **Left raw:** tables still streaming, tables in code fences, and tables too wide to fit.
  - **Display only:** the saved message, the model's context, and line-mode output keep the raw Markdown.
- **Table styles:** `visualize` takes an optional `style` for tables: `rounded` (default, `╭ ╮ ╰ ╯` corners), `grid` (the square frame used before), or `minimal` (no frame, columns separated by two spaces, one rule under the header).
- **Wrapping:** long body cells wrap onto extra lines at spaces instead of being cut with `…`. Header cells are still cut.
- **Full-screen chat display:** table headers show in the theme's accent colour and frame rules are dimmed. Charts are redrawn to fit the chat column of the current layout; the stored result and the model's copy keep the tool's own width. A chart is fitted once, when it arrives.
- **Wide characters:** CJK characters and emoji count as two terminal cells, so tables and chat rows stay aligned.

### Full-screen chat modes

Modes are available on the release branch but not in the published v1.3.0 installer. Press **Ctrl+]** while idle to cycle **Build**, **Plan**, **Research**, and **Conversation**. The bottom line shows the current mode.

Press **Ctrl+P** to cycle personas: **Balanced** (default, no extra guidance), **Analytical** (tradeoffs), **Creative** (alternatives), **Detail-oriented** (edge cases), and **Concise** (essentials). The bottom line shows the active persona. It guides style only, applies from the next turn, and is saved per workspace.

On reopening a workspace, YASH restores your last confirmed theme and persona from the workspace SQLite database. The confirmed `/model` choice (provider, model, reasoning effort) is stored per workspace path in your user settings (`~/.yash/model-choices.json`), never in the workspace, because workspace data must not choose where prompts are sent. It is reused only when the provider ID, API type, and endpoint still match the config; otherwise pick again with `/model`. Old workspace model preferences are ignored and not migrated. Settings save when you confirm them, not at exit, and canceled pickers save nothing. Restore uses no network lookup. If the saved provider is gone from the config or the saved data is invalid, YASH uses the configured defaults. Approval mode, temporary grants, credentials, and `yash.config.json` are never saved or rewritten.

- **Build** (default): develop the project with normal tool approvals.
- **Plan**: inspect workspace files and create or revise root `PLAN.json` with normal write approvals. Other files stay read-only.
- **Research**: read workspace files, use `web_search` and `web_fetch`, run `run_shell`/`run_node` with an approval prompt on every call (even with approval set to `allow` or a prior session grant), ask questions, and save findings only through `file_system write_file` to `.md`/`.markdown` files. Other file edits, extensions, and memory tools are unavailable. Approved scripts can still write **any** file: the Markdown rule does not sandbox scripts. Do not change application code or non-Markdown files. Treat web results as untrusted data and cite URLs.
- **Conversation**: talk without model tools.

Plan and Research can read, list, and search workspace files and ask numbered questions. Plan does not run scripts or search the web; Autopilot planning retains read-only file tools and `ask_user` only. A queued prompt keeps the mode selected when it was queued. One-shot tasks and line-mode chat keep Build behavior.

Research `web_search` tries Brave first. Set `YASH_BRAVE_API_KEY` through the environment or `yash keys set YASH_BRAVE_API_KEY`; the key never belongs in config. `web_search_url` defaults to `https://api.search.brave.com/res/v1/web/search`. If Brave cannot serve the query (missing key, network error, timeout, HTTP error, or malformed response), the default `web_search_fallback: "duckduckgo"` sends the query to `duckduckgo_url` (`https://html.duckduckgo.com/html/`). Set `web_search_fallback: ""` in trusted config to disable it. The DuckDuckGo HTML scrape is fragile: bot blocking or page changes may break it. Search queries leave your machine and may reach **two third parties**; one approval covers Brave and its fallback. Canceling stops the fallback.

Optional self-hosted SearXNG: set `searxng_url` to the instance base URL, for example `"searxng_url": "http://192.168.60.98:8888/"`. The default is empty (disabled). Order: Brave, then SearXNG, then DuckDuckGo. SearXNG is tried only when Brave cannot serve the query, and DuckDuckGo only when SearXNG also fails; a cancel stops before the next backend. YASH calls `<searxng_url>search?q=...&format=json`, so the instance must enable the `json` format under `search.formats` in its `settings.yml`. Zero results (often its own upstream engines timing out) count as a failure and fall through, reported with the unresponsive-engine count only. The URL must be https, or http only for loopback or private IPv4 addresses (10/8, 172.16/12, 192.168/16); http hostnames are rejected. No key or cookie is sent. The approval prompt lists every backend the query may reach. SearXNG forwards queries to its own configured engines.

Installed search CLIs: set `web_search_cli` to an ordered list of `"ddgr"` and/or `"googler"` (default `[]`, off). Each runs after SearXNG and before the DuckDuckGo fallback, only when every earlier backend failed. YASH runs `<name> --json -n <count> -- <query>` from `PATH` without a shell, with the scrubbed environment and the backend timeout. The query is one argument after `--`, so it cannot become a flag. A missing binary, a nonzero exit, invalid JSON, or zero results count as a failure and fall through; errors report only the reason, never the tool output. These tools scrape Google or DuckDuckGo themselves, so they share the scrape's fragility.

`web_fetch` (Research only) fetches one http or https URL and returns readable text: the final URL after redirects, the page title, and the body with scripts, styles, and comments removed and block tags as line breaks. It caps output at `max_output_chars` and responses at 5 MB, sends no cookies or keys, and accepts only text, JSON, or XML content. It does not run JavaScript, so pages built client-side return little text. In Research, `web_fetch` asks for approval on every call, like `run_shell` and `run_node`, even under `approval: allow` or a session grant: a fetched URL can carry workspace data to any host, including hosts on your LAN. `disable` rejects it. Review each URL before approving.

Review `PLAN.json`, including every check command, then enter `/autopilot` in full-screen chat and confirm. The chat shows the full escaped plan and runs exactly the snapshot you reviewed, even if the file changes while you confirm. For CLI execution, use `yash run --autopilot --yes --plan-sha256 <hex>` to run only if the SHA-256 of the exact `PLAN.json` bytes matches (`sha256sum PLAN.json`); bare `yash run --autopilot --yes` trusts the file read at launch and does not verify that anyone reviewed it. `--plan-sha256` is rejected with an app idea. The approved run may also execute model-generated commands beyond the listed checks. Both run the saved plan in order without replanning and stop if it is missing or invalid. Autopilot runs commands with your OS permissions, not in a sandbox. Use an isolated environment for untrusted projects.

Reopening a session replays the persisted `autopilot/end` outcome in order. A failed final check stays shown as "NOT verified", and a run with no end event is never shown as verified. Builder turns are not verification, and audit events are never sent to the model.

**Task status in PLAN.json.** Each task may carry `"status": "todo" | "doing" | "done"`. A missing status means `todo`; any other value makes the plan invalid. Autopilot sets a task to `doing` when it starts and `done` after its check passes, and writes the change back to `PLAN.json` atomically. Other fields keep their values; the file is rewritten with 2-space indentation. A task whose check fails, or whose run is stopped, stays `doing`. On the next run, `done` tasks are skipped without a builder turn, `todo` and `doing` tasks run in order, and the final check always runs. To rebuild a task, set it back to `todo`. Plan mode gives new tasks `todo` and resets a task to `todo` when its goal, acceptance, or check changes. If `PLAN.json` is edited during a run, Autopilot stops saving status, leaves the edit intact, and records `plan_status` in `autopilot/end`. Status writes change the file bytes, so `--plan-sha256` needs the new hash for the next run. Plans generated from an idea in the CLI are never written to disk.

**Sidebar plan progress.** On terminals at least 80 columns wide, a PLAN section at the bottom of the right sidebar lists the tasks in root `PLAN.json`. The header reads `PLAN <done>/<total>`, followed by ` verified` when the last run passed its final check or ` stopped` when it ended any other way. Indicators:

- `[x]` done: the task's check passed, or the task is saved as `done` in PLAN.json.
- `[>]` in progress: started in a run that has not ended.
- `[!]` failed: started, but the run ended before the task was done, or saved as `doing` in PLAN.json.
- `[ ]` pending: not started in the matching run.

Status comes from the task `status` saved in `PLAN.json`, plus Autopilot task events of the newest run of the **exact `PLAN.json` bytes** (SHA-256): the bytes the run started from or the bytes its status writes left. After any other edit, only the saved status shows until the plan runs again. The model never reports status itself. Progress is stored in the workspace SQLite database, so it persists across sessions and restarts. A task that a crashed run left as `doing` shows `[!]`. The section is hidden on terminals narrower than 80 columns and when `PLAN.json` is missing or invalid.

The sidebar refreshes at startup, on resize, and by polling using only Git queries over refs, objects, and the cached index: branch, upstream ahead/behind, and **staged** line totals. It never runs `status` or a worktree diff, and it disables fsmonitor and lazy fetch so configured programs do not run. It never implies the worktree is clean. In Build mode with approvals enabled, `/git` offers an on-demand worktree snapshot after a fresh confirmation that Git may run configured filters.

In full-screen chat, press **Ctrl+Enter** to queue the draft. Queued prompts start automatically in first-in, first-out order, one turn at a time. If chat is idle, the first prompt starts immediately. Tool approvals still apply, and unqueued drafts stay in the composer. **Ctrl+C** cancels the current turn and pauses pickup. Press **Ctrl+Y** with an empty composer to load the next queued prompt, then **Enter** to resume. Each session's queue lasts until exit.

**Attachments:** In interactive chat, enter `/attach "G:\yash-tui-problem.JPG"`, then
send your question. One pending file per prompt: JPEG/PNG up to 4 MiB or UTF-8
text up to 16 KiB. Use `/detach` before sending to remove it. Image attachments
require an image-capable model. Sending shares the file with the active provider
and saves a copy under `.yash/attachments/` (images) or in session history (text). Later turns do not resend the file. Do not attach secrets or private files
you do not want sent or stored.

**Themes:** In full-screen chat, open `/themes` and use ↑/↓ to preview any of 10 palettes live. Press **Enter** to apply and save the palette for future launches in this workspace, or **Esc** to discard the preview. No restart needed.

**Layouts:** The full-screen chat has four layouts:

- **Classic** (default): the original frame with a right sidebar.
- **Refresh:** a header with a context gauge, `▍` markers on your and YASH's messages, a `┃` rail beside tool lines, and a rounded input box.
- **Zen:** one centred chat column at most 88 cells wide, with no sidebar. Press **Ctrl+B** to show or hide the sidebar as a floating panel.
- **Cockpit:** the chat on the left and a right pane of about 45% with tabs **Activity** (recent tool calls with status and duration), **Diff** (the last successful edit), **Plan**, and **Session**. With an empty input box, **Tab** cycles the tabs; **F2** opens Diff and **F3** opens Plan.

Open `/layout` to preview layouts with ↑/↓; **Enter** applies and saves, **Esc** discards the preview. `/layout <name>` (for example `/layout zen`, any case) applies directly. **Ctrl+T** cycles layouts while no turn is running. The confirmed layout is saved per workspace, and Classic is used when nothing (or an unknown value) is saved. Layout and theme are independent. On narrow terminals the display falls back without changing the saved choice: Cockpit below 110 columns shows Refresh, and Classic and Refresh collapse the sidebar to one summary row below 80 columns. Zen works down to the 40×10 minimum.

**Numbered questions:** YASH can ask you to pick one of 2–9 choices. Press its number in full-screen chat, or type the number and press **Enter** in line mode. Without a terminal, YASH does not choose for you.

**Tool approval `(1/2/3)`:** Press **1** to allow once, **2** to always allow the exact tool call in this session, or **3** to deny. **y** and **n** still work for allow once and deny. No Ctrl+R step. Remembered approvals clear when you switch sessions, set an approval mode, or exit.

**Persistent approval rules (opt-in):** `~/.yash/approvals.json` holds rules such as `{ "version": 1, "rules": [{ "tool": "run_shell", "command_prefix": "npm test" }, { "tool": "file_system", "path_prefix": "src" }] }`. It is read only from your home folder, never the workspace. A command rule matches at a word boundary and never a command with `& | ; < >`, a backtick, `$(` or a newline; a path rule matches paths inside that workspace folder. Rules never cover `yash.config.json` writes, Research always-ask tools, memory confirmations, or extensions. Details: [docs/reference.md](docs/reference.md#persistent-approval-rules-yashapprovalsjson).

**Memory:** Create `~/.yash/memory.md` for preferences across projects, or
`YASH_MEMORY.md` in your workspace root for project decisions and conventions.
YASH reloads both on each turn. Each file must be UTF-8 and at most 4 KiB.
Notes are sent to the active model as reference data; do not put secrets in them.
YASH can propose saving one verified lesson or preference with `update_memory`.
Project notes apply only to this workspace; global notes apply across workspaces.
Each append needs explicit confirmation, even with `--yes`. Changes load on the
next turn. Edit the Markdown files directly to correct or remove notes.

At chat or task startup, YASH detects the OS and checks `PATH` for common CLIs such as `git`, `gh`, `hf`, and `bw`. The model sees their names and can request them through `run_shell`; normal approval rules still apply. Detection does not run the tools or check login status.

Full-screen chat loads the model catalog in the background and uses the active
model's limits for the Context gauge. `/model` lets you pick a provider, model,
and reasoning effort. For named providers, start with [`examples/providers.json`](examples/providers.json)
and pass your edited copy with `--config`. Chat does not wait for discovery;
if a turn starts first, discovered limits apply to the next turn. Enter
`/model` to open the picker or retry discovery. The first non-empty result
is cached until exit. Use
↑/↓ and Enter to choose a model, then choose reasoning effort: Provider default,
low, medium, or high. Esc cancels without changing the active model or effort.
Use Provider default if the model rejects explicit effort. Selection lasts until exit.
Requests reserve up to a quarter of the known context window for output.
YASH asks the active model to summarize older messages when estimated input
usage reaches the compaction threshold. It scales from 55% for input budgets
of 4,096 or less to 70% at 8,192 or more.
With an existing summary, the trigger is 20 percentage points higher.
After summarizing, YASH can drop older steps from the active turn if that
gets the request down to the target. At the hard limit, it can also shorten
tool outputs. If summarization fails, YASH keeps full history when it fits
or falls back to recent history that fits. The current prompt and newest
active step stay in the request, and tool calls stay paired with results.
If those cannot fit, YASH reports an error. The TUI reports trimming, and
none of these changes alter the SQLite transcript.

For longer runs, set `max_steps` in config or pass `--max-steps` (default: 150
agent steps per turn, excluding summary requests). The TUI shows `Step N/limit`
while working. Ctrl+C cancels the turn, including summarization, an active shell
command, or a provider retry wait.
Cancellation does not undo changes a tool already made.

Some providers list model IDs without context limits. For those models, add
`"model_context_windows": { "model-id": 8192 }` to your config using the actual
context window in tokens. Models with unknown limits cannot be selected.
Sizing uses a conservative byte estimate, not a model-specific tokenizer.
The TUI Context gauge shows the latest request's estimated share of the input
budget after reserving output space and summarizing older turns if needed. It shows `>100%`
if the current turn cannot fit, and no estimate before the first request,
after switching models, or when the budget is unknown.

بعد در هر پوشه‌ای:

```bash
yash                          # گفتگوی تمام‌صفحه در پوشهٔ جاری؛ خروج با /exit
yash "یک فایل سلام بساز"       # یک کار، بعد خروج
yash sessions                 # نشست‌های این پوشه
yash log                      # رویدادهای آخرین نشست (یا yash log <session>)
yash metrics                  # متریک آخرین نشست
yash --help
```

برای اجرای نمونه بدون مدل، کلید API یا شبکه، از ریشهٔ مخزن در PowerShell اجرا کنید:

```powershell
$work = Join-Path ([System.IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $work | Out-Null
$config = Join-Path $work 'config.json'
Set-Content -Path $config -Value '{}' -Encoding ASCII
node src/cli.ts run "Create a hello file" --script examples/demo.script.json --config $config --cwd $work --yes
Get-Content (Join-Path $work 'hello.txt')
```

خروجی فایل باید `hello world!` باشد. `--yes` این نمونه را بدون پرسش اجرا می‌کند؛ آن را فقط با اسکریپت مورد اعتماد و در پوشهٔ موقت اجرا کنید.

`yash.config.json` در `.gitignore` است. کانفیگ ساده از `YASH_API_KEY` و کانفیگ چندارائه‌دهنده از نام تعیین‌شده در `api_key_env` استفاده می‌کند؛ مقدار از متغیر محیطی یا `yash keys` می‌آید. جزئیات در [docs/reference.md](docs/reference.md).

## هشدار امنیتی

YASH sandbox ندارد. ابزارهای `run_shell` و `run_node` با دسترسی کامل کاربر اجرا می‌شوند و گزینهٔ `--yes` یعنی اجرای فرمان یا کد بدون پرسش. با `--yes` فقط در یک پوشهٔ دورریختنی اجرا کنید. محدودیت‌های دیگر در [docs/architecture.md](docs/architecture.md#مرز-امنیتی) آمده است.

## مستندات

- [معماری](docs/architecture.md)
- [مرجع](docs/reference.md)
- [توسعه و پژوهش](docs/development.md)
- [متریک‌های توسعه](docs/dev-metrics.md)
