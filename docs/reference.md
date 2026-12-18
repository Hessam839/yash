# مرجع YASH

این سند قرارداد بیرونی هارنس است: فرمان‌ها، کانفیگ، ابزارها، شمای لاگ و متریک‌ها.

## خط فرمان

```text
yash                                   گفتگو در پوشهٔ جاری (= yash chat)
yash "متن"                             یک کار (= yash run "متن")
yash sessions | log [نشست] | metrics [نشست] | config
yash keys set NAME | list | remove NAME
yash add-provider [--config فایل]
     [--session شناسه] [--json] [--yes] [--script فایل]
     [--config فایل] [--db مسیر] [--cwd پوشه] [--max-steps عدد] [--help]
```

`yash` از نصب‌کنندهٔ [Windows x64](https://github.com/Hessam839/yash/releases) یا با `npm link` از سورس در دسترس است. بدون نصب، `node src/cli.ts` همان فرمان است. اگر متن یک کار دقیقاً نام یک فرمان باشد (مثل `sessions`)، `yash run "sessions"` لازم است. `log` و `metrics` بدون شناسه آخرین نشست همین پوشه را نشان می‌دهند.

| فرمان | کار |
|---|---|
| `run "متن"` | یک نوبت اجرا می‌کند و خارج می‌شود |
| `chat` | گفتگوی تعاملی؛ خروج با `/exit`. در ترمینال واقعی تمام‌صفحه است: پنل راست متریک زنده، تأیید درون گفتگو، Ctrl+C لغو نوبت یا خروج در حالت بیکار، Ctrl+D خروج. اسکرول گفتگو: چرخ ماوس و فلش‌های بالا/پایین (۳ خط)، PgUp/PgDn (یک صفحه)، Home/End (اول و آخر). وقتی بالا رفته‌اید خروجی تازه نما را جابه‌جا نمی‌کند؛ End یا رسیدن به پایین دوباره دنبال خروجی می‌رود. با pipe، بدون TTY یا با `--json` خطی است |
| `sessions` | فهرست نشست‌ها |
| `log <نشست>` | رویدادهای یک نشست |
| `metrics <نشست>` | متریک‌های یک نشست |
| `config` | کانفیگ مؤثر را چاپ می‌کند؛ دیتابیس نمی‌سازد |
| `keys set NAME` | مقدار کلید را از ورودی پنهان ترمینال (بدون echo) یا stdin تا اولین newline می‌خواند و رمزشده ذخیره می‌کند. مقدار به‌صورت آرگومان رد می‌شود |
| `keys list` | فقط نام کلیدهای ذخیره‌شده را چاپ می‌کند |
| `keys remove NAME` | کلید را حذف می‌کند؛ نبودن کلید خطا با کد ۱ است |
| `add-provider` | adds a provider to the trusted config and its key to the key store (see below) |

### Provider setup (`yash add-provider`)

Prompts go to stderr, in this order:

1. **Provider ID**: `^[a-z0-9][a-z0-9_-]{0,31}$`.
2. **If the ID exists**: confirmation to replace it (`y/N`).
3. **Display name**: defaults to the ID.
4. **API type**: `openai` or `anthropic`; defaults to `openai`.
5. **Base URL**: http or https, with a host and no credentials, query, or fragment. A trailing slash is trimmed.
6. **Model**: optional; empty lets `/model` pick from the catalog.
7. **API key**: hidden on a terminal; empty is allowed for keyless local servers.
8. **Default provider?**: `y/N`; the default is yes when the file had no provider yet.

- **Bad answers:** on a terminal, an invalid answer is asked again.
- **Piped stdin:** answers come one per line in the same order, including the replace answer when the ID exists. An invalid answer or missing line exits 1, and nothing is saved. Example: `printf '%s\n' myprov "My Provider" anthropic https://api.example.com/v1 claude-x "$KEY" y | yash add-provider`.
- **Where the config goes:** the target is `--config` when given, otherwise the `yash.config.json` next to the harness, never the workspace. A missing file is created.
- **Where the key goes:**
  - It's stored in the key store (`yash keys`) as the ID uppercased with `-` as `_`, plus `_API_KEY`; `router-9` becomes `ROUTER_9_API_KEY`. An ID starting with a digit gets a leading `_`.
  - That name becomes the profile's `api_key_env`. An empty key stores nothing and writes `"api_key_env": ""`.
  - The key never appears in the config, argv, stdout, or error messages.
- **Version 1 or empty files:** these are converted to version 2.
  - The top-level `provider_name`, `api`, `base_url`, and `model` become profile `default` with `api_key_env` `YASH_API_KEY`.
  - The `lm_studio_*` settings become profile `lmstudio`, so nothing is lost. They're dropped only when the new provider's ID is `lmstudio`.
  - Every other key is kept unchanged.
- **Atomic write:**
  1. The merged file is written to a temp file opened with `wx`.
  2. It must pass the same validation as a normal start.
  3. The key is stored.
  4. The temp file is renamed over the target.

  On any failure before the rename, the old file is untouched.
- **Connection probe:** after saving, it prints the config path and key name, then requests `{base_url}/models` with the matching wire's headers (`x-api-key` for anthropic, `Authorization: Bearer` for openai) and a 10-second timeout.
  - It prints `connection OK (N models)` on success.
  - Otherwise it prints a one-line warning with the HTTP status only.
  - A failed probe still exits 0, since the provider is saved.

### Key store (`yash keys`)

- `yash keys` keys are stored under their environment-variable names (`YASH_API_KEY`, each `api_key_env`, `LM_STUDIO_API_KEY`), so existing config keeps working.
- Names match `^[A-Za-z_][A-Za-z0-9_]{0,63}$`. Values are 1–8192 bytes with no CR, LF, or NUL.
- File: `<home>/.yash/secrets.json` (mode 0600, written atomically). It is never in the workspace and is not configurable. The location is rejected when `.yash` is a symlink, not a directory, or inside the workspace.
- Format: `{"version":1,"backend":"dpapi"|"keychain"|"secret-service","master":<DPAPI blob or null>,"entries":{NAME:{"iv","tag","data"}}}`. Each entry is AES-256-GCM with a fresh 12-byte IV and the name as additional authenticated data, so edited or swapped entries fail authentication.
- OS backends for the 32-byte master key: Windows DPAPI (CurrentUser, via `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`); macOS login Keychain (`/usr/bin/security`, service `yash`, account `master-key`); Linux Secret Service (`secret-tool`, same attributes). The key passes only on stdin/stdout, never argv or environment.
- The file is bound to the current OS user and machine. Headless Linux without a Secret Service cannot use the store; environment variables still work.
- Resolution: a non-empty environment variable wins, then the store, then the default (`lm-studio` for LM Studio, otherwise empty). The store is opened only when the variable is unset, and the OS tool runs only when a stored entry is actually read. If the store fails, the key counts as missing and one warning suggests `yash keys set NAME`.
- Resolved keys are never assigned to `process.env`, so `run_shell`, `run_node`, and other child processes never see them. Stored values that were loaded are redacted to `[REDACTED]` in session events.
- Exit codes: 0 on success, 1 on any error (usage, invalid name or value, missing entry, store failure).

فرمان‌های محلی گفتگو (در حالت خطی و تمام‌صفحه): `/name <name>` نام نشست را تعیین یا عوض می‌کند؛ `/save` ذخیرهٔ خودکار در SQLite را تأیید می‌کند؛ `/sessions` نشست‌های همین پوشه را فهرست می‌کند؛ `/load <id-or-name>` نشست را با تاریخچه باز می‌کند؛ `/new` نشست تازه می‌سازد. این فرمان‌ها به مدل فرستاده نمی‌شوند.

### اجرای خودکار از ایده تا پیاده‌سازی

```bash
yash run --autopilot --yes
yash run --autopilot --yes "Build a local expense tracker" --max-steps 200
```

- در حالت `Plan`، عامل می‌تواند `PLAN.json` را در ریشهٔ پوشهٔ کاری بسازد، بخواند و با تأیید عادی ویرایش کند. فایل‌های دیگر فقط خواندنی‌اند. پس از بررسی طرح و فرمان‌های آزمون، در گفتگوی تمام‌صفحه `/autopilot` را وارد و تأیید کنید، یا فرمان اول بالا را اجرا کنید. اگر فایل وجود نداشته یا معتبر نباشد، اجرا متوقف می‌شود و طرح دیگری ساخته نمی‌شود.
- اگر ایده را مستقیم به CLI بدهید، هارنس ابتدا یک طرح فقط‌خواندنی تولید می‌کند. در هر دو مسیر، طرح و فرمان‌های آزمون پیش از پیاده‌سازی در SQLite ثبت می‌شوند.
- عامل کارها را در همان نشست، به‌ترتیب و بدون پرسش اجرا می‌کند. بعد از گزارش `STATUS: DONE`، خود هارنس فرمان آزمون را اجرا می‌کند. اگر آزمون شکست بخورد، عامل یک نوبت برای رفع مشکل دارد. فقط پس از موفقیت آزمون، کار `done` می‌شود. آزمون نهایی کل برنامه هم باید موفق شود. کیفیت آزمون به طرح و تست‌های تولیدشده بستگی دارد.
- `--max-steps` سقف کل درخواست‌های مدل در این اجراست (جز خلاصه‌سازی و تلاش مجدد provider). `autopilot_timeout_ms` مهلت اجرای کامل است (پیش‌فرض یک ساعت). خطا، پایان بودجه، رد مجوز یا Ctrl+C اجرا را متوقف می‌کند.
- برای CLI، `--yes` اجباری است؛ در گفتگوی تمام‌صفحه تأیید جداگانه لازم است. فرمان‌های ساخته‌شده توسط مدل با مجوزهای حساب کاربر اجرا می‌شوند؛ پوشهٔ کاری sandbox نیست. برای پروژهٔ نامطمئن از محیط ایزوله و پوشهٔ موقت استفاده کنید. مجوزهای نیازمند تأیید جداگانه خودکار داده نمی‌شوند.
- برای بازبینی پیشرفت و خروجی آزمون‌ها از `yash log <session-id> --json` استفاده کنید. خروجی `--json` اجرا شمار `completed_tasks` و `total_tasks` را نیز دارد. اجرا در پیش‌زمینه است؛ پس از قطع فرایند به‌طور خودکار ادامه نمی‌یابد و `--session` با `--autopilot` پشتیبانی نمی‌شود.

### فرمان‌های گفتگوی تمام‌صفحه

- در ترمینال‌های با پهنای ۸۰ ستون یا بیشتر، ستون راست نام شاخهٔ Git، وضعیت تغییرات و فاصله از شاخهٔ بالادست (در صورت وجود) را برای پوشهٔ کاری نشان می‌دهد. در حالت detached HEAD، شناسهٔ کوتاه commit نمایش داده می‌شود.

- `/help` فهرست فرمان‌های چت و کاربردشان را نشان می‌دهد؛ `/help <command>` راهنمای یک فرمان (با یا بدون `/`) را می‌دهد. `/help config` مسیر فایل کانفیگ مؤثر، تقدم تنظیمات، مسیر دیتابیس، مدل و حالت تأیید مؤثر را نشان می‌دهد؛ کلید API را نمایش نمی‌دهد. این فرمان‌ها فقط وضعیت را می‌خوانند و هیچ‌یک فایل کانفیگ را تغییر نمی‌دهد؛ ویرایش دستی کانفیگ دست‌نخورده می‌ماند.
- `/context` برآورد توکن به تفکیک منبع، ابزارهای نمایان‌شده و شمار پیام‌های حذف یا خلاصه‌شده در آخرین درخواست نشست را نشان می‌دهد. این برآورد با شمارش واقعی provider یکی نیست.
- `/status` پوشهٔ کاری، نشست جاری، مدل و حالت تأیید، وضعیت آخرین نوبت و مسیر دیتابیس را نشان می‌دهد.
- `/log` خلاصهٔ آخرین نوبت نشست جاری را نشان می‌دهد؛ `/log <session-id>` نشست مشخص را خلاصه می‌کند، مشروط بر اینکه در همین پوشهٔ کاری باشد. نشست ناموجود یا متعلق به پوشه‌ای دیگر یافت نمی‌شود.
- فرمان ناشناخته پیام راهنما می‌دهد و به مدل فرستاده نمی‌شود. برای فرستادن متنی که با `/` شروع می‌شود به مدل، آن را با `//` آغاز کنید؛ یک `/` ابتدایی حذف می‌شود (برای نمونه `//hello` به صورت `/hello` فرستاده می‌شود).
- فرمان‌های `/help`، `/status`، `/log` و `/context` محلی‌اند: به provider یا شبکه نیاز ندارند و بدون اعتبارنامه هم کار می‌کنند. این تضمین دربارهٔ اجرای نوبت مدل نیست.
- `/retry` (TUI and line mode) continues an interrupted job. If the session's last turn ended with `provider_error`, `length`, `cancelled`, `interrupted`, or `max_steps`, it starts a new turn in the current mode with a fixed prompt asking the model to continue from where it stopped, without repeating finished steps. Tool results from the earlier turn are already in the history. Otherwise it prints "Nothing to retry" and sends nothing. It reads the reason from stored events, so it also works after `/load` or `--session`. A pending attachment is not sent with it.

#### Layouts

| Layout | What it shows |
|---|---|
| Classic (default) | The original frame: chat, right sidebar (80+ columns), status, composer, and hint rows |
| Refresh | Header with `◆ YASH` and a five-cell context gauge (`▰▰▰▱▱ 58%`); `▍` marker on the first row of each message; `┃` rail beside tool lines; rounded three-row input box; hint row with the status right-aligned |
| Zen | Centred header, one chat column of `min(88, cols - 4)` cells with `you`/`yash` label rows, no sidebar or divider, a centred input box at most 60 cells wide. **Ctrl+B** shows or hides the sidebar as a floating panel |
| Cockpit | Header with the summary right-aligned, tab row, chat on the left, and a right pane of `floor(cols * 0.45)` cells with tabs Activity, Diff, Plan, and Session |

- **Switching:** `/layout` opens a picker; ↑/↓ previews, **Enter** applies and saves, **Esc** restores the previous layout without writing. `/layout <name>` (case-insensitive) applies and saves directly; an unknown name lists the valid ones and changes nothing. **Ctrl+T** (`\x14`, or `\x1b[116;5u` with the enhanced keyboard protocol) cycles Classic, Refresh, Zen, Cockpit while no turn, choice prompt, or picker is active. In line mode `/layout` is reported as full-screen only.
- **Persistence:** the confirmed layout is stored in the workspace SQLite `preferences` table under key `layout`, like theme and persona. A missing or unknown value means Classic. Layout and theme are independent.
- **Width fallback:** what is drawn depends on the terminal width; the saved choice never changes. Cockpit below 110 columns draws Refresh. Classic and Refresh below 80 columns replace the sidebar with one summary row. Zen works down to 40×10.
- **Cockpit tabs:** **Tab** with an empty composer and the command menu closed cycles the tabs; **F2** (`\x1bOQ`, `\x1b[12~`) selects Diff and **F3** (`\x1bOR`, `\x1b[13~`) selects Plan.
  - **Activity:** the last 200 tool calls of this run as `HH:MM:SS ✓|✗|… tool target duration`.
  - **Diff:** the old (`-`) and new (`+`) text of the last successful `edit_file` or `apply_patch`, not a file diff.
  - **Plan:** the PLAN block.
  - **Session:** the usual sidebar.
  - Activity and Diff come from live tool events only, so a session loaded with `/load` starts with them empty. Nothing new is stored.

#### Markdown tables in replies

In the full-screen chat, a GitHub-style Markdown table in an assistant reply is drawn as a boxed table fitted to the chat column.

- **What counts as a table:** a header row, a separator row of dashes and colons with the same cell count, and at least one body row.
- **Alignment:** a right marker (`--:`) right-aligns a column. Left and center markers show as left.
- **Pipes:** a `|` inside backticks or written as `\|` stays inside its cell.
- **When it's converted:** only once complete, meaning a later line has started or the reply has finished. While streaming, the table shows as raw lines.
- **Left raw:** tables inside fenced code blocks (``` or ~~~), and tables too wide to give each column at least 20 cells (or its natural width, if smaller).

- **Look:** the default `rounded` style; the header row uses the theme's accent colour, frame rules are dimmed, and long body cells wrap.

This changes only the TUI display. The stored message, session events, the model's context, `yash log`, and line-mode output keep the raw Markdown.

#### Troubleshooting: `model error: incomplete`

- **Meaning.** The provider's reply stream ended without a finish reason: no `finish_reason` and no `data: [DONE]` (OpenAI wire), or no `stop_reason` and no `message_stop` (Anthropic wire). This is usually a gateway or proxy cutting a long stream. A stream that ends with `[DONE]` or `message_stop` but no stated reason counts as complete when its text or tool calls are whole.
- **Automatic retries.** A cut-off or empty reply is resent in the same step, up to `max_attempts` requests (default 3), waiting 1 s, 2 s, then 4 s. You see `Reply was cut off (incomplete); retrying 2/3`. The cut-off reply never enters history, and its tool calls never run. Only when every attempt is cut off does the turn end with this error.
- **Continue.** Type `/retry` in the same session to continue the task. In Autopilot, a builder turn that ends with `provider_error` or `length` gets one continuation turn automatically. If that also fails, run `/autopilot` again: tasks saved as `done` in PLAN.json are skipped, and the interrupted task (`doing`) runs again.
- **Diagnose.** `yash log <session> --json` shows `stream_end` (`done` or `eof`) on each `assistant/message` and `assistant/attempt`. Repeated `eof` attempts point at the gateway; try a higher `request_timeout_ms`, a shorter task, or another provider.

در تمام‌صفحه `/commands` منوی فرمان را باز می‌کند. با فلش بالا/پایین مورد را انتخاب کنید؛ Tab آن فرمان را فقط در پیش‌نویس می‌گذارد و اجرا نمی‌کند. Enter وقتی منوی انتخاب باز است رفتار قبلی را حفظ می‌کند: فرمان انتخاب‌شده اجرا می‌شود (فرمان‌هایی با ورودی، مانند `/help` و `/log`، را می‌توان پس از Tab ویرایش کرد و سپس با Enter فرستاد). بیرون منو، Enter پیش‌نویس را می‌فرستد. ویرایش پیش‌نویس: فلش چپ/راست، Home/End، Backspace و Delete؛ وقتی پیش‌نویس خالی است Home/End گفتگو را جابه‌جا می‌کند.

| گزینه | معنا |
|---|---|
| `--session` | ادامهٔ یک نشست؛ اگر نوبت قبلی ناتمام مانده باشد اول ترمیم می‌شود |
| `--json` | خروجی ماشین‌خوان روی stdout |
| `--yes` | حالت آغازین `approval` را روی `allow` می‌گذارد و بر فایل کانفیگ مقدم است |
| `--script` | پاسخ‌های مدل از فایل JSON؛ بدون شبکه |
| `--config` | فایل کانفیگ جایگزین |
| `--db` | مسیر دیتابیس؛ پیش‌فرض `<cwd>/.yash/yash.db` |
| `--cwd` | پوشهٔ کاری؛ پیش‌فرض پوشهٔ جاری |
| `--max-steps` | بر `max_steps` کانفیگ مقدم است |
| `--engine node`، `--engine bun` | انتخاب runtime؛ `--node` و `--bun` میان‌برند. runtime انتخابی باید در `PATH` باشد |

در حالت عادی متن مدل روی stdout استریم می‌شود و خط‌های ابزار و خلاصهٔ نوبت روی stderr می‌آیند. با `--json`، فرمان `run` فقط یک خط چاپ می‌کند:

```json
{"session_id": "s-1a2b3c4d", "reason": "done", "detail": "", "steps": 2, "text": "..."}
```

### تأیید ابزار

- `"approval": "ask"` (پیش‌فرض): برای `write_file`، `edit_file` و `apply_patch` در `file_system`، ابزارهای `run_shell`، `run_node` و `git_diff` و عملیات `run` در `run_checks` بپرس؛ بدون ورودی ترمینال رد کن.
- `"approval": "smart"`: درخواست فعلی و آرگومان‌های ابزار را برای یک توصیهٔ تأیید یا رد به مدل فعال می‌فرستد. مدل بازبین دسترسی به ابزار ندارد. تصمیم نهایی با کاربر است؛ بدون ورودی ترمینال ابزار اجرا نمی‌شود. اگر بازبینی در دسترس نباشد، تأیید دستی همچنان لازم است.
- `"approval": "disable"`: هر عملیات یا ابزار نیازمند تأیید را بدون پرسش رد کن.
- `"approval": "allow"`: نوشتن و ویرایش فایل و اجرای `run_shell`، `run_node`، `git_diff` و عملیات `run` در `run_checks` را بدون پرسش تأیید کن. ذخیرهٔ حافظه، جایگزینی یا پاک‌کردن سند و قابلیت‌های ثبت‌شده همچنان از مسیر تأیید می‌گذرند. فقط در محیطی که به مدل و ورودی آن اعتماد دارید از این حالت استفاده کنید.

منوی تأیید `(1/2/3)` سه گزینه دارد: `1` تأیید یک‌باره، `2` تأیید همین ابزار با همین آرگومان‌ها برای نشست جاری، و `3` رد. `y` و `n` میان‌برهای تأیید یک‌باره و رد هستند. در حالت تمام‌صفحه کلید را مستقیم بزنید؛ در حالت خطی پس از آن Enter بزنید. Ctrl+R لازم نیست. تأییدهای به‌یادسپرده‌شده با تعویض نشست، تنظیم حالت تأیید یا خروج پاک می‌شوند و در کانفیگ یا دیتابیس ذخیره نمی‌شوند.

#### Persistent approval rules (`~/.yash/approvals.json`)

Opt-in. The file lives only in the YASH home folder (`<home>/.yash/approvals.json`); a file inside the workspace is never read, and a home `.yash` inside the workspace or behind a link is refused. It is read once per process.

```json
{ "version": 1, "rules": [
  { "tool": "run_shell", "command_prefix": "npm test" },
  { "tool": "file_system", "path_prefix": "src" }
] }
```

- `tool` is `run_shell` or `run_node` with `command_prefix`, or `file_system` with `path_prefix`; exactly one prefix per rule, at most 100 rules, no other keys.
- A command rule matches when the command (for `run_node`, the code) starts with the prefix at a word boundary (`npm test` matches `npm test -- x`, not `npm testing`) and contains none of `& | ; < >`, a backtick, `$(` or a newline.
- A path rule matches when the path, after symlink and escape checks, lies inside the prefix folder of the workspace.
- A match counts as approval, also without a terminal; the tool result gets `approval_rule: true`. `approval: disable` still rejects everything.
- Rules never cover writes to `yash.config.json`, Research always-ask tools (`run_shell`, `run_node`, `web_fetch` in Research), `update_memory` and `knowledge_memory` confirmations, or registered extensions.
- Missing file: no rules. Malformed file: ignored, with one notice.

در chat، `/approve` حالت کنونی را نشان می‌دهد. `/approve ask`، `/approve smart`، `/approve allow` و `/approve disable` با ورودی ترمینال، حالت را تا خروج تنظیم می‌کنند. فایل کانفیگ تغییر نمی‌کند.

### سؤال چندگزینه‌ای

مدل می‌تواند با `ask_user` یک سؤال و ۲ تا ۹ گزینه نمایش دهد. شمارهٔ یک گزینه را بزنید (در حالت خطی با Enter). بدون ترمینال، پاسخ انتخاب نمی‌شود. پاسخ به این سؤال جایگزین تأیید ابزار نیست.

### کد خروج

| کد | معنا |
|---|---|
| 0 | `reason` برابر `done` |
| 2 | نوبت تمام شد ولی نه با `done` |
| 1 | خطای ورودی یا کانفیگ؛ stdout خالی، پیام روی stderr |

### مقدارهای `reason`

| مقدار | معنا |
|---|---|
| `done` | آخرین خط پاسخ `STATUS: DONE` بود |
| `blocked` | آخرین خط `STATUS: BLOCKED <دلیل>` بود؛ دلیل در `detail` |
| `no_status` | مدل بدون خط وضعیت تمام کرد |
| `max_steps` | به سقف گام رسید |
| `stuck` | همان فراخوانی با همان نتیجه پشت سر هم تکرار شد |
| `length` | خروجی مدل بریده شد |
| `provider_error` | خطای provider، پاسخ خالی، یا دلیل پایان ناشناخته |
| `cancelled` | کاربر لغو کرد |
| `interrupted` | فقط توسط ترمیم پس از crash نوشته می‌شود |

### قالب `--script`

آرایه‌ای از پاسخ‌های مدل، به ترتیب مصرف:

```json
[
  {"tool_calls": [{"name": "file_system", "arguments": {"operation": "write_file", "path": "a.txt", "content": "درود"}}]},
  {"content": "نوشته شد.\nSTATUS: DONE", "usage": {"prompt_tokens": 30, "completion_tokens": 9}}
]
```

فیلدهای اختیاری هر عضو: `content`، `tool_calls`، `finish_reason`، `usage`، `error`. اگر `arguments` رشته باشد همان‌طور فرستاده می‌شود؛ این برای آزمون JSON خراب است.

## کانفیگ

- محل پیش‌فرض: `yash.config.json` کنار هارنس (پوشهٔ والد `src/`). `--config <file>` آن را جایگزین می‌کند.
- نصب‌کنندهٔ جدید Windows این فایل را کنار `yash.cmd` می‌سازد. `base_url` و `model` را پر کنید. نصب مجدد فایل موجود را بازنویسی نمی‌کند و حذف برنامه آن را نگه می‌دارد.
- فایل کانفیگِ درون پوشهٔ کاری خودکار خوانده نمی‌شود.
- اولویت: flag، بعد فایل، بعد پیش‌فرض. فقط کلیدهایی را بنویسید که عوض می‌کنید.
- کلید ناشناخته، نوع غلط، یا عدد غیرصحیح یا کمتر از ۱ اجرا را با کد ۱ متوقف می‌کند.
- کلید API در فایل پذیرفته نمی‌شود. کانفیگ ساده از `YASH_API_KEY` استفاده می‌کند. در کانفیگ `config_version: 2`، `providers` نمایه‌ها و `default_provider` شناسهٔ آغازین را تعیین می‌کند؛ `api_key_env` نام متغیر محیطی هر نمایه است، نه مقدار کلید؛ همان نام در `yash keys` هم به کار می‌رود. نمونه: [`examples/providers.json`](../examples/providers.json). `/model` در TUI امکان انتخاب provider، مدل و میزان reasoning را می‌دهد.

| کلید | پیش‌فرض | معنا |
|---|---|---|
| `api` | `"openai"` | پروتکل: `openai` یا `anthropic` |
| `base_url` | `""` | ریشهٔ API شامل `/v1` |
| `model` | `""` | نام مدل |
| `max_tokens` | 16000 | سقف توکن خروجی هر پاسخ؛ فقط در پروتکل `anthropic` فرستاده می‌شود |
| `max_steps` | 150 | سقف درخواست به مدل در هر نوبت |
| `repeat_limit` | 3 | تکرار یکسان فراخوانی و نتیجه: N بار یک تذکر، 2N بار توقف |
| `max_output_chars` | 20000 | سقف خروجی ابزار که مدل می‌بیند |
| `max_stream_chars` | 1000000 | سقف مجموع خروجی stdout و stderr؛ با رسیدن به سقف فرمان قطع می‌شود (`UNMEASURED`) |
| `max_file_bytes` | 1000000 | سقف بایت برای خواندن، نوشتن و ویرایش فایل، کد `run_node`، متن skill و هر پاسخ MCP |
| `max_command_chars` | 2000 | فرمان بلندتر رد می‌شود |
| `shell_timeout_ms` | 300000 | مهلت `run_shell` و `run_node` |
| `max_attempts` | 3 | تلاش provider برای هر درخواست |
| `request_timeout_ms` | 300000 | مهلت هر درخواست به مدل و مهلت مجموع فراخوانی MCP |
| `provider_name` | `""` | نام نمایشی provider؛ مقدار خالی یعنی نام پروتکل |
| `reasoning_effort` | `""` | پیش‌فرض ارائه‌دهنده، یا `low`، `medium`، `high` |
| `lm_studio_base_url` | `"http://127.0.0.1:1234/v1"` | نشانی API محلی در کانفیگ ساده |
| `lm_studio_provider_name` | `"LM Studio"` | نام نمایشی نمایهٔ محلی در کانفیگ ساده |
| `lm_studio_model` | `""` | مدل محلی؛ مقدار خالی یعنی انتخاب از کاتالوگ |
| `approval` | `"ask"` | سیاست آغازین: `ask`، `smart`، `allow` یا `disable` |
| `registrations` | `{}` | قابلیت‌های ثبت‌شده در کانفیگ مورد اعتماد |
| `model_context_windows` | `{}` | نگاشت شناسهٔ مدل به اندازهٔ پنجرهٔ context در صورت گزارش نشدن توسط provider |

### Anthropic wire: prompt caching and extended thinking

With `api: "anthropic"`, every request uses prompt caching. Each `cache_control: {"type":"ephemeral"}` marker (a breakpoint) goes on:

- **the system prompt:** sent as one text block, with the marker on it; omitted when there is no system text;
- **the last tool definition:** omitted when no tools are sent;
- **the last content block of the last user-role message:** for a tool-result turn, that is the last `tool_result`.

That is at most 3 breakpoints, within Anthropic's limit of 4.

- **Untouched:** assistant blocks, including thinking blocks and their signatures, are never changed, and the OpenAI wire is unchanged.
- **Always on:** caching can't be turned off; there is no config key. If a gateway rejects `cache_control`, use the `openai` wire for that gateway.
- **Usage:** gains `cache_read_tokens` and `cache_write_tokens`, from `cache_read_input_tokens` and `cache_creation_input_tokens`. `prompt_tokens` still counts all input tokens, cached or not. These fields are kept in the event log and summed in the metrics (see Metrics).
- **Extended thinking:** set by `reasoning_effort`, as before. A non-empty value sends `thinking: {"type":"adaptive"}` with `output_config.effort`, and thinking blocks return with their signatures unchanged within the same turn.

همهٔ پیش‌فرض‌های عددی به‌جز `max_file_bytes` و `max_command_chars` حدس‌اند (`UNMEASURED`) تا فاز ۲ آن‌ها را اندازه بگیرد.

**تغییر نسبت به طرح اولیه:** `shell_timeout_ms` از `60000` به `300000` میلی‌ثانیه (۵ دقیقه برای هر فرمان `run_shell`) و `max_steps` از `25` به `150` درخواست مدل در هر نوبت افزایش یافت. این‌ها پیش‌فرض‌اند، نه سقف‌های بهینهٔ اندازه‌گیری‌شده. `max_steps` با کانفیگ یا `--max-steps` و `shell_timeout_ms` با کانفیگ قابل تغییر است. `request_timeout_ms` تنظیم مستقلی برای درخواست مدل است.

## ابزارها

| ابزار | ورودی | تأیید | رفتار |
|---|---|---|---|
| `load_capabilities` | `capabilities` (آرایهٔ نام ابزارها) | نه | نمایان کردن طرح‌وارهٔ قابلیت‌هایی مانند `edit_file`، `run_shell`، `run_node`، `update_memory` و `knowledge_memory` از درخواست بعدی مدل تا پایان همان نوبت؛ بدون اعطای مجوز اجرا |
| `list_capabilities` | `{}` | نه | فقط با وجود قابلیت ثبت‌شده؛ فهرست نام، نوع و توضیح، بدون بارگذاری یا اجرا |
| `ask_user` | `question`، `options` | نه | یک سؤال تک‌خطی تا ۲۰۰ نویسه و ۲ تا ۹ گزینهٔ متمایز تک‌خطی، هرکدام تا ۸۰ نویسه؛ خروجی JSON با `choice` (شماره از ۱) و `option` (متن گزینه)، یا خطا اگر پاسخی نرسد |
| `visualize` | `kind` and the data for that kind (see below) | No | Draws a table, bar chart, or line chart as text; offered in Build, Plan, and Research |
| `file_system` | `operation`، `path` و فیلدهای عملیات | فقط برای نوشتن و ویرایش | عملیات `read_file`، `list_dir`، `find`، `code_lookup`، `write_file`، `edit_file` و `apply_patch` |
| `run_shell` | `command` | بله | `cmd.exe` در Windows و `/bin/sh` در بقیه؛ کد خروج و خروجی ترکیبی |
| `code_mode` | `code` (رشتهٔ JSON) | برای هر گام طبق ابزار | اجرای ترتیبی حداکثر هشت فراخوانی با خروجی گزینشی |
| `run_node` | `code` | مانند `run_shell` | اجرای JavaScript از نوع CommonJS در Node.js، در پوشهٔ کاری و بدون shell؛ کد خروج و خروجی ترکیبی |
| `git_diff` | `scope`: `staged` یا `unstaged`؛ `view`: `summary` یا `hunks`؛ `path` فقط برای `hunks` | مانند `run_shell` | خلاصهٔ تغییرات فایل‌های تحت کنترل Git یا diff یک فایل؛ نیازمند Git در PATH |
| `run_checks` | `operation`: `run` با `command` یا `output` با `offset` اختیاری | فقط `run`، مانند `run_shell` | کد خروج، مدت و گزیدهٔ خروجی؛ خواندن صفحه‌ای خروجی ذخیره‌شده بدون اجرای دوباره |
| `update_memory` | `scope`، `note` | هر بار، حتی با `--yes` | افزودن یک یادداشت تک‌خطی به `YASH_MEMORY.md` (`project`) یا `~/.yash/memory.md` (`global`)؛ سقف هر فایل ۴۰۹۶ بایت UTF-8 |
| `knowledge_memory` | `operation`، `scope`، `kind`، `value` برای `search` و `write` | `write` و `clear` هر بار، حتی با `--yes` | خواندن، جست‌وجوی لفظی بدون حساسیت به بزرگی حروف، جایگزینی کل سند یا خالی کردن آن |

### `visualize`

Draws structured data as text with `src/chart.ts`. The description tells the model the user already sees the chart, so its reply should give the takeaway rather than repeat the data.

| `kind` | Arguments | Drawing |
|---|---|---|
| `table` | `columns` (strings), `rows` (lists of strings, numbers, booleans, or null), optional `style` | Table with a header row. Numeric columns are right-aligned on every line. Short rows are padded and long rows cut. When too wide, the widest columns shrink; body cells wrap at spaces (a longer word is broken) and a row is as tall as its tallest cell. Header cells are cut with `…` |
| `bar` | `labels` (strings), `values` (numbers), same length | One bar per label, scaled to the largest absolute value, with eighth-block steps. Negative values grow left of a zero axis |
| `line` | `series` (`[{name, values}]`, equal lengths), optional `labels` (one per point) | Grid with max, middle, and min y labels, an x-axis, one marker per series (`● ○ ◆ ◇ ▲`), and a legend. `labels` adds an `x: first … last` line. More points than columns are averaged |

- **Common arguments:** optional `title` (at most 200 characters) and `width` (20–200 columns, default 72).
- **Table `style`:** `rounded` (default, corners `╭ ╮ ╰ ╯`), `grid` (square corners `┌ ┐ └ ┘`, the pre-1.5 look), or `minimal` (no frame or vertical lines, columns separated by two spaces, one `─` rule under the header). Any other value, or `style` on a bar or line chart, is an `is_error` reason.
- **Limits:** at most 200 rows or bars, 50 columns, 5 series, and 2000 points per series.
- **Errors:** invalid input, an argument that belongs to another kind, a limit overrun, or a non-finite number (for example `1e999`) returns a short `is_error` reason. Nothing is drawn.
- **Output:** the result is the chart text, capped at `max_output_chars`. It never asks for approval.
- **Where it's offered:**
  - Build: offered directly, not deferred.
  - Plan and Research: offered.
  - Conversation (no tools) and the Autopilot planner's read-only tool set: not offered.
- **Display:**
  - Full-screen chat: a successful result appears as the full chart instead of the one-line tool summary. The chart is redrawn from the call's arguments at `min(width, chat column width)` for the current layout, once when the result arrives (a later resize or layout change does not redraw it). Table header rows and titles use the accent colour; frame rules and the `(N more columns not shown)` note are dimmed. If redrawing fails, the stored text is shown. The stored result and the model's copy stay the tool's own render.
  - Line mode: the chart is written to stdout followed by a newline, while the usual summary line still goes to stderr.
  - `--json`: prints no chart.
- **Character set:** charts use only single-cell box-drawing and block characters (U+2500–U+259F), which legacy conhost draws at one column. Width is counted in terminal cells: CJK (East Asian Wide and Fullwidth) characters and pictographic emoji at U+1F000 or above count as two, combining marks and zero-width joiners as none. A wide character is never split at a column edge; the gap is padded. Emoji below U+1F000 (for example ☀) count as one.

برای `knowledge_memory` ابتدا `load_capabilities` را با `{"capabilities":["knowledge_memory"]}` فراخوانی کنید. نمونهٔ جست‌وجو: `{"operation":"search","scope":"global","kind":"knowledge","value":"build"}`. برای `read` و `clear`، `value` را نفرستید.

دانش در `YASH_KNOWLEDGE.md` (`project`) یا `~/.yash/knowledge.md` (`global`) ذخیره می‌شود؛ سقف هر سند ۱۶۳۸۴ بایت UTF-8 است و فقط درخواستی خوانده می‌شود. حافظه همان فایل‌های `update_memory` است و به‌عنوان متن نامطمئن به نوبت‌های بعدی اضافه می‌شود. عامل‌های یک workspace اسناد پروژه را به اشتراک می‌گذارند؛ اسناد سراسری برای workspaceهای همان حساب سیستم‌عامل مشترک‌اند. همگام‌سازی شبکه وجود ندارد. رمز و توکن ذخیره نکنید. اگر پس از توقف ناگهانی قفل `<document>.lock` باقی ماند، تنها پس از اطمینان از توقف همهٔ نویسنده‌ها، پوشهٔ خالی قفل را حذف کنید.

در fixtureهای قدیمی، نام‌های مستقل `read_file`، `list_dir`، `write_file` و `edit_file` را با `file_system` و فیلد `operation` جایگزین کنید. برای `edit_file`، `apply_patch`، `run_shell`، `run_node`، `git_diff`، `run_checks`، `update_memory`، `knowledge_memory` و ابزارهای ثبت‌شده، فراخوانی `load_capabilities` را در یک پاسخ مدلِ جداگانه و پیش از فراخوانی ابزار بگذارید.

برای `run_node` ابتدا `load_capabilities` را با `{"capabilities":["run_node"]}` فراخوانی کنید. سقف اندازهٔ `code` برابر `max_file_bytes` است؛ مهلت و سقف خروجی همان تنظیمات `run_shell` هستند. این ابزار sandbox نیست: کد با دسترسی‌های کاربر اجرا می‌شود. در اجرای YASH با Bun، باید Node.js در `PATH` نصب باشد.

در `file_system`، عملیات `write_file` به `content` و `edit_file` به `old_text` و `new_text` نیاز دارد. `edit_file` با `load_capabilities` از درخواست بعدی به همین ابزار اضافه می‌شود؛ ابزار جداگانه نیست. `old_text` باید غیرخالی و یکتا باشد؛ `new_text` خالی یعنی حذف. نوشتن و ویرایش در `.git` و `.yash` ممنوع است. نوشتن در `yash.config.json` ریشه همیشه تأیید می‌خواهد، حتی با `approval: allow` یا تأیید نشست. `list_dir` نام‌ها را مرتب می‌کند و برای پوشه‌ها `/` می‌گذارد. `find` از پوشهٔ `path` به‌صورت بازگشتی فایل‌ها و پوشه‌ها را با `pattern` (الگوی نام، مانند `*.ts`) پیدا می‌کند و مسیرهای نسبی از ریشهٔ workspace را برمی‌گرداند. پیوندهای نمادین و پوشهٔ `.yash` در ریشه نادیده گرفته می‌شوند. حساسیت به بزرگی حروف و تطبیق نام‌های نقطه‌دار تابع قواعد runtime است.

- `code_lookup` با `rg` در PATH، متن ثابت `query` را در فایل یا پوشهٔ `path` پیدا می‌کند و شمارهٔ خط را برمی‌گرداند. این عملیات جست‌وجوی نماد نیست؛ قواعد ignore در `rg` برقرارند.
- `apply_patch` در `file_system` به `path` و `patch` نیاز دارد. `patch` رشتهٔ JSON شامل ۱ تا ۶۴ جفت `old_text` و `new_text` است. هر `old_text` باید در متن اصلی یک بار پیدا شود و بازه‌ها نباید هم‌پوشانی داشته باشند. همهٔ تغییرات روی یک فایل UTF-8 موجود، یکجا اعمال می‌شوند؛ ساخت و حذف فایل یا unified diff پشتیبانی نمی‌شود.
- `run_checks` فقط خروجی آخرین اجرای همان نوبت را تا سقف `max_stream_chars` نگه می‌دارد. برای صفحهٔ بعد، `next_offset` را به صورت رشته در `offset` بفرستید. فرمان با همان مجوزها و محدودیت‌های `run_shell` اجرا می‌شود و sandbox نیست.

مسیرها نسبت به پوشهٔ کاری‌اند و خروج از آن رد می‌شود. خروجی بلندتر از `max_output_chars` بریده می‌شود و نشانگر `[+N chars not shown]` می‌گیرد. مسیر `.yash` در ریشهٔ workspace از `list_dir` پنهان و برای ابزارهای فایل مسدود است. نوشتن بزرگ‌تر از `max_file_bytes` پیش از تغییر فایل رد می‌شود. نام‌های دستگاه Windows (مانند `NUL` و `CON`) در `file_system` رد می‌شوند.

### `code_mode`

`code_mode` یک رشتهٔ JSON در فیلد `code` می‌گیرد و حداکثر هشت فراخوانی را به‌ترتیب اجرا می‌کند. ابتدا آن و قابلیت‌های مورد نیاز را با `load_capabilities` نمایان کنید. هر گام اعتبارسنجی، تأیید و لاگ مستقل دارد، اما فقط نتیجهٔ فراخوانی اصلی وارد تاریخچهٔ مکالمه می‌شود. دسته با نخستین خطا متوقف می‌شود و اثر گام‌های قبلی باقی می‌ماند. `keep: true` بخشی از خروجی آن گام را به مدل برمی‌گرداند. اجرای JavaScript، فرمان shell و دستهٔ تو‌در‌تو مجاز نیست. [راهنما و نمونه](../skills/code_mode/SKILL.md).

### ثبت قابلیت‌ها

در فایل کانفیگ مورد اعتماد (مسیر نصب یا `--config`)، کلید اختیاری `registrations` را تنظیم کنید:

```json
{
  "registrations": {
    "ext_format": { "kind": "function", "description": "Format text", "path": "C:/trusted/format.mjs", "args": ["text"] },
    "ext_lookup": { "kind": "mcp", "description": "Look up a term", "url": "http://127.0.0.1:8080/mcp", "tool": "lookup", "args": ["term"] },
    "ext_workflow": { "kind": "skill", "description": "Review workflow", "path": "C:/trusted/SKILL.md" }
  }
}
```

- مدل با `list_capabilities` فقط نام، نوع و توضیح را می‌بیند. `load_capabilities` طرح‌وارهٔ نام‌های انتخابی را از درخواست بعدی تا پایان نوبت نمایان می‌کند. مسیرها و نشانی‌ها در فهرست مدل نیستند، اما در کانفیگ و لاگ نشست ثبت می‌شوند؛ در کانفیگ رمز یا توکن نگذارید.
- فراخوانی ثبت‌شده حتی با `--yes` از مسیر تأیید عبور می‌کند؛ `disable` آن را رد می‌کند. پرسش تأیید در CLI و TUI مسیر فایل یا نام و نشانی ابزار MCP را نشان می‌دهد. MCP آرگومان‌ها را به همان نشانی می‌فرستد؛ پیش از تأیید مقصد و داده‌ها را بررسی کنید. پاسخ، دادهٔ نامطمئن است.
- `function`: ماژول محلی با `export default (args, { cwd, signal }) => text`؛ پاسخ می‌تواند Promise باشد. کد در همان فرایند YASH و با دسترسی‌های آن اجرا می‌شود؛ فقط کد مورد اعتماد و مسیر مطلق وارد کنید. لغو تابع تعاونی است.
- `mcp`: ثبت صریح یک ابزار به ازای هر نام، با HTTP Streamable. فقط HTTPS یا HTTP روی IP لوپ‌بک، بدون تغییر مسیر؛ بدون stdio یا کشف خودکار. جزئیات در بخش «MCP servers» پایین.

#### MCP servers

- **Protocol.** YASH offers `2025-11-25` and accepts a server that answers `2025-11-25`, `2025-06-18`, or `2025-03-26`; the negotiated version is sent on later requests. Any 2xx reply to the initialized notification is accepted. Replies may be `application/json` or `text/event-stream`; for a stream, the first message with the matching request ID is used and everything else is ignored. An `mcp` entry opens one session per call; an `mcp_server` entry reuses one session per entry for the whole turn. Sessions are closed with DELETE.
- **Arguments.** Each `mcp` entry takes exactly one of:
  - `"args": ["name", ...]`: every listed name is a required string argument (unchanged behavior).
  - `"schema": "server"`: the server's own `inputSchema` from `tools/list`, so arrays, objects, and optional arguments work. The list is read once per server URL and key name and cached for 5 minutes, failures included, following `nextCursor` for at most 10 pages. The schema must be `type: "object"`, at most 32 KB, nested at most 8 levels, with at most 64 properties; only the keywords `type`, `properties`, `required`, `items`, `enum`, `description`, `default`, `minimum`, `maximum`, `minLength`, `maxLength`, `minItems`, `maxItems`, `format`, `anyOf`, `oneOf`, and `additionalProperties` are kept. Descriptions are escaped and cut to 300 characters. The tool description shown to the model is always the one from your config. A registration whose schema cannot be loaded or fails a check is left out of that turn, with one notice naming it and the reason. The server validates the arguments; YASH only checks that they are one JSON object within `max_file_bytes`.
- **Authentication.** Optional `"api_key_env": "NAME"` names a key, resolved at call time from the environment, then the encrypted key store (`yash keys set NAME`). It is sent as `Authorization: Bearer <key>` only to that URL, on every request of the session. The key is never written to the config, and it is redacted from tool results, errors, and the session log. A missing key fails with a message naming it, and nothing is sent. HTTP 401 or 403 reports the status only.
- Every MCP call still needs approval, exactly as before.

- **`mcp_server` (one entry per server).** `{ "kind": "mcp_server", "url", "tools": [...], "description", "api_key_env"? }`. `tools` is required: 1-64 unique tool names. Each becomes a callable tool named `<id>_<tool>` (at most 64 characters, no clash with another registration) using the server's sanitized schema, exactly like `"schema": "server"`. A listed tool the server does not offer is left out with a notice; server tools not in `tools` are never exposed. URL, key, and approval rules are the same as `mcp`; the approval prompt shows `MCP <tool> at <url>`.

TinyFish example (web search and page fetch; https://agent.tinyfish.ai/api-keys). First store the key with `yash keys set TINYFISH_API_KEY`, then add one entry to the trusted config. It exposes `ext_tinyfish_search` and `ext_tinyfish_fetch_content`:

```json
"registrations": {
  "ext_tinyfish": { "kind": "mcp_server", "url": "https://agent.tinyfish.ai/mcp", "tools": ["search", "fetch_content"], "api_key_env": "TINYFISH_API_KEY", "description": "TinyFish web search and page fetch. Prefer these over web_search and web_fetch." }
}
```

The older form, one `mcp` entry per tool, still works:

```json
"registrations": {
  "ext_tinyfish_search": { "kind": "mcp", "url": "https://agent.tinyfish.ai/mcp", "tool": "search", "schema": "server", "api_key_env": "TINYFISH_API_KEY", "description": "TinyFish web search. Prefer this over web_search." },
  "ext_tinyfish_fetch": { "kind": "mcp", "url": "https://agent.tinyfish.ai/mcp", "tool": "fetch_content", "schema": "server", "api_key_env": "TINYFISH_API_KEY", "description": "TinyFish page fetch (one or more URLs). Prefer this over web_fetch." }
}
```

- Never register tools that spend money (for example TinyFish `top_up_wallet`), and do not register tools that start long background runs unless you need them.
- If you register `run_web_automation` and it returns any error, the run may still be executing. Check with `get_run` or `list_runs` before retrying; never retry blindly.
- `skill`: مسیر مطلق فایل UTF-8. پس از تأیید، متن به‌عنوان مرجع نامطمئن خوانده می‌شود؛ نه اجرا می‌شود و نه به پیام سیستم ارتقا می‌یابد. برای استفاده از [چک‌لیست بازبینی کد YASH](../skills/review/SKILL.md)، در `registrations` نام `ext_review` را با `kind: "skill"`، توضیح و مسیر مطلق همین فایل ثبت کنید.

## دیتابیس

SQLite در حالت WAL، جدول‌های اصلی:

```sql
sessions(id TEXT PRIMARY KEY, created_at TEXT, model TEXT, cwd TEXT)
session_names(session_id TEXT PRIMARY KEY, cwd TEXT, name TEXT, UNIQUE(cwd, name))
preferences(key TEXT PRIMARY KEY, value TEXT NOT NULL)
events(session_id TEXT, seq INTEGER, ts TEXT, type TEXT, payload TEXT,
       PRIMARY KEY(session_id, seq))
```

`events` فقط append می‌شود. `seq` در هر نشست از صفر و پیوسته است، `ts` زمان ISO-8601 UTC و `payload` متن JSON است. نوع ناشناخته پذیرفته نمی‌شود.

Research mode exposes only `file_system` (`read_file`, `list_dir`, `find`, `code_lookup`, `write_file`), `run_shell`, `run_node`, `web_search`, `web_fetch`, and `ask_user`. `write_file` accepts only `.md`/`.markdown` paths, including the resolved target; other file edits, extensions, memory tools, `git_diff`, and `run_checks` are unavailable. `run_shell` and `run_node` require approval on every call, even with `approval: allow` or a prior session grant. Once approved, scripts can write any file; the Markdown-only restriction does not sandbox scripts. Do not change application code or non-Markdown files. Autopilot planning retains only read-only file tools and `ask_user` and its separate read-only prompt.

`web_search` needs approval once for both backends. It searches Brave with `YASH_BRAVE_API_KEY` from the environment or `yash keys set YASH_BRAVE_API_KEY`, never from config. `web_search_url` defaults to `https://api.search.brave.com/res/v1/web/search`; the key is not forwarded on redirects. Missing key, network errors, timeout, HTTP errors (including 4xx/5xx), or malformed Brave responses trigger `web_search_fallback: "duckduckgo"` by default. The fallback sends the query without the Brave key to `duckduckgo_url` (default `https://html.duckduckgo.com/html/`). Set `web_search_fallback: ""` in trusted config to disable it. The DuckDuckGo HTML scrape is fragile: bot blocking or page changes may break it. Web results are untrusted data; cite URLs. Search queries leave the machine and may reach two third parties. User cancellation makes no fallback request.

Optional self-hosted SearXNG: set `searxng_url` to the instance base URL, for example `"searxng_url": "http://192.168.60.98:8888/"`. The default is empty (disabled). Order: Brave, then SearXNG, then DuckDuckGo. SearXNG is tried only when Brave cannot serve the query, and DuckDuckGo only when SearXNG also fails; a cancel stops before the next backend. YASH calls `<searxng_url>search?q=...&format=json`, so the instance must enable the `json` format under `search.formats` in its `settings.yml`. Zero results (often its own upstream engines timing out) count as a failure and fall through, reported with the unresponsive-engine count only. The URL must be https, or http only for loopback or private IPv4 addresses (10/8, 172.16/12, 192.168/16); http hostnames are rejected. No key or cookie is sent. The approval prompt lists every backend the query may reach. SearXNG forwards queries to its own configured engines.

Installed search CLIs: set `web_search_cli` to an ordered list of `"ddgr"` and/or `"googler"` (default `[]`, off). Each runs after SearXNG and before the DuckDuckGo fallback, only when every earlier backend failed. YASH runs `<name> --json -n <count> -- <query>` from `PATH` without a shell, with the scrubbed environment and the backend timeout. The query is one argument after `--`, so it cannot become a flag. A missing binary, a nonzero exit, invalid JSON, or zero results count as a failure and fall through; errors report only the reason, never the tool output. These tools scrape Google or DuckDuckGo themselves, so they share the scrape's fragility.

`web_fetch` (Research only) fetches one http or https URL and returns readable text: the final URL after redirects, the page title, and the body with scripts, styles, and comments removed and block tags as line breaks. It caps output at `max_output_chars` and responses at 5 MB, sends no cookies or keys, and accepts only text, JSON, or XML content. It does not run JavaScript, so pages built client-side return little text. In Research, `web_fetch` asks for approval on every call, like `run_shell` and `run_node`, even under `approval: allow` or a session grant: a fetched URL can carry workspace data to any host, including hosts on your LAN. `disable` rejects it. Review each URL before approving.

### رویدادها

| نوع | فیلدهای `payload` |
|---|---|
| `system/message` | `content` |
| `user/message` | `content`؛ `synthetic: true` برای تذکر خود هارنس |
| `turn/start` | `config` (کانفیگ مؤثر همان نوبت)، `mode` (`Build`، `Plan`، `Research` یا `Conversation`) |
| `request/header` | `step`، `model`، `api`، `tools`، `message_count`، `request_chars` |
| `assistant/message` | `content`، `tool_calls`، `finish_reason`، `usage`، `attempts`، `ttft_ms`، `duration_ms`، `native` |
| `assistant/attempt` | همان فیلدها؛ پاسخ دورریخته که هرگز وارد تاریخچه نمی‌شود |
| `tool/call` | `call_id`، `name`، `arguments` (متن خام JSON) |
| `tool/result` | `call_id`، `name`، `content`، `is_error`، `meta`، `duration_ms` |
| `turn/end` | `reason`، `detail`، `steps`، `duration_ms` |

`usage` یا `{prompt_tokens, completion_tokens}` است یا `null`. `native` بلوک‌های خام provider است (فقط Anthropic).

فیلدهای `tool/result.meta`:

| فیلد | معنا |
|---|---|
| `approval` | `allowed`، `rejected` یا `unavailable` |
| `total_chars`، `kept_chars` | طول خروجی و مقداری که مدل دید |
| `exit_code`، `timed_out`، `stream_capped`، `stream_chars` | `run_shell` و `run_node`؛ `stream_chars` نویسه‌های دریافت‌شده تا توقف است، حتی آن‌هایی که نگه داشته نشدند |
| `unknown` | پس از crash: `true` یعنی ابزار شروع شده بود و اثرش نامعلوم است |
| `interrupted`، `cancelled` | نتیجه را ترمیم یا لغو ساخته است، نه اجرا |

## متریک‌ها

همه با SQL از `events` محاسبه می‌شوند.

| متریک | تعریف |
|---|---|
| `turns` | تعداد `turn/start` |
| `steps` | تعداد `request/header` |
| `tool_calls` | تعداد `tool/call` |
| `tool_errors` | `tool/result` با `is_error` |
| `approvals_denied` | `tool/result` با `approval` برابر `rejected` یا `unavailable` |
| `unknown_effects` | `tool/result` با `meta.unknown` |
| `discarded_replies` | تعداد `assistant/attempt` |
| `prompt_tokens`، `completion_tokens` | مجموع `usage` همهٔ پاسخ‌ها، شامل دورریخته‌ها |
| `cache_read_tokens`، `cache_write_tokens` | prompt-cache tokens read and written (subsets of `prompt_tokens`), summed over all replies including discarded ones. `null` when no reply reported them, so `yash metrics` and the TUI TOKENS section show these rows only for providers that report caching |
| `usage_missing` | پاسخ‌هایی که provider توکنشان را گزارش نکرد |
| `retries` | مجموع `attempts - 1` |
| `max_request_chars` | بزرگ‌ترین `request_chars` |
| `model_ms`، `tool_ms`، `turn_ms` | مجموع مدت پاسخ‌های مدل، ابزارها و نوبت‌ها؛ `tool_ms` زمان انتظار تأیید را هم دارد |
| `avg_ttft_ms` | میانگین زمان تا اولین خروجی مدل |
| `end_reasons` | شمارش هر `reason` |
| `tools` | برای هر ابزار: `calls`، `errors`، `ms` |

## Git، تنظیمات مدل و بازپخش Autopilot

- ستون کناری Git در شروع، تغییر اندازه و polling فقط refها، objectها و ایندکس cache‌شده را می‌خواند: شاخه، بالادست و مجموع خطوط **staged**. هرگز `status` یا diff درخت کاری اجرا نمی‌شود. `/git` (فقط حالت Build و با تأیید فعال) پس از تأیید تازه یک نمای درخت کاری می‌دهد و ممکن است filterهای پیکربندی‌شده اجرا شوند.
- انتخاب تأییدشدهٔ provider، مدل و effort به‌ازای مسیر کاری در `~/.yash/model-choices.json` ذخیره می‌شود، نه در پوشهٔ کاری، و فقط با یکسان بودن شناسهٔ provider، نوع API و endpoint استفاده می‌شود. داده‌های قدیمی SQLite پوشه نادیده گرفته می‌شوند.
- Autopilot: طرح خوانده و اعتبارسنجی و کامل نمایش داده می‌شود و همان نسخه اجرا می‌شود. در CLI گزینهٔ `--plan-sha256` هش SHA-256 بایت‌های دقیق `PLAN.json` را بررسی می‌کند؛ `--yes` تنها به نسخهٔ خوانده‌شده در لحظهٔ اجرا اعتماد می‌کند و بازبینی قبلی را تأیید نمی‌کند.
- بازپخش: رویداد `autopilot/end` به‌ترتیب نمایش داده می‌شود. شکست بررسی نهایی «NOT verified» می‌ماند و اجرای بدون رویداد پایان هرگز تأییدشده نشان داده نمی‌شود.

### Sidebar plan progress

- On terminals of at least 80 columns (`WIDE_COLS`), the full-screen chat shows a PLAN section at the bottom of the right sidebar with the tasks in root `PLAN.json`, one row per task: `<indicator> <n> <goal>`. Goals are shown escaped and cut to the sidebar width.
- Header: `PLAN <done>/<total>`, then ` verified` if the last run ended with reason `done`, or ` stopped` if it ended with any other reason.
- Indicators (ASCII, safe on legacy conhost): `[x]` done (check passed); `[>]` started in a run that has not ended; `[!]` started but the run ended before the task was done, or saved as `doing` in `PLAN.json`; `[ ]` pending. `[x]` also covers tasks saved as `done`.
- Source: `autopilot/plan` records `sha256` of the exact `PLAN.json` bytes when the plan comes from the file; ideas generated by the planner have no hash and show nothing here. The section uses `autopilot/task` and `autopilot/end` events from the newest run (by `ts`, then `seq`) with the same hash and workspace path, up to the next `autopilot/start` in that session. A run also matches by `autopilot/end` `plan_sha256`, the bytes its status writes left. After any other edit to `PLAN.json`, only the saved task `status` shows until the plan runs again. Only Autopilot changes status; the model never reports it.
- **Task status in PLAN.json.** Each task may carry `"status": "todo" | "doing" | "done"`. A missing status means `todo`; any other value makes the plan invalid. Autopilot sets a task to `doing` when it starts and `done` after its check passes, and writes the change back to `PLAN.json` atomically. Other fields keep their values; the file is rewritten with 2-space indentation. A task whose check fails, or whose run is stopped, stays `doing`. On the next run, `done` tasks are skipped without a builder turn, `todo` and `doing` tasks run in order, and the final check always runs. To rebuild a task, set it back to `todo`. Plan mode gives new tasks `todo` and resets a task to `todo` when its goal, acceptance, or check changes. If `PLAN.json` is edited during a run, Autopilot stops saving status, leaves the edit intact, and records `plan_status` in `autopilot/end`. Status writes change the file bytes, so `--plan-sha256` needs the new hash for the next run. Plans generated from an idea in the CLI are never written to disk.
- Persistence: status comes from the workspace SQLite database (indexed by event type), so it persists across sessions and restarts. A crashed run without `autopilot/end` keeps `[>]` until the same plan runs again.
- Refresh: `PLAN.json` is read at startup, on resize, and after each turn or Autopilot run, with at most one read at a time; status is re-queried on each plan, task, and end event during a run.
- The section is hidden on terminals narrower than 80 columns and when `PLAN.json` is missing, unreadable, or invalid. No chat message is shown. When rows run short, it keeps the header and at least one task and shows a window around the active task.

### Layers

- **Core** (no UI): `loop.ts` (turns, sessions), `tools.ts`, `autopilot.ts`, `provider.ts` with the `openai.ts`/`anthropic.ts` wires, `db.ts`, `config.ts`, `secrets.ts`, `memory.ts`, `web-search.ts`, `chat-commands.ts`. They never import a front end and report through callbacks (`onDelta`, `onEvent`, `approve`, `askUser`).
- **`src/session.ts`**: UI-free logic shared by both front ends: provider construction and lazy key resolution, the approval policy and session grants, Git status sampling, and PLAN task state. It returns plain data and never writes to the terminal.
- **`src/screen.ts`**: pure layout (frames, wrapping, themes, the PLAN sidebar window). It imports only `text.ts`.
- **`src/chart.ts`**: pure text renderer for tables, bar charts, and line charts, and for the TUI's Markdown table conversion. It returns `string[]` or `string`, does no I/O, and imports only `text.ts`. The `visualize` tool (`tools.ts`) and `tui.ts` call it; `tui.ts` converts reply tables before handing lines to `screen.ts`.
- **Front ends**: `src/cli.ts` (argument parsing, line mode, `--json`) and `src/tui.ts` (full-screen chat, started by `cli.ts` when both ends are a TTY). They collect input, call the core and `session.ts`, and render. Only `cli.ts` imports `tui.ts`, and only `tui.ts` imports `screen.ts`; `tests/session.test.ts` enforces these rules.
