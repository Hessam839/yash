# مرجع YASH

این سند قرارداد بیرونی هارنس است: فرمان‌ها، کانفیگ، ابزارها، شمای لاگ و متریک‌ها.

## خط فرمان

```text
yash                                   گفتگو در پوشهٔ جاری (= yash chat)
yash "متن"                             یک کار (= yash run "متن")
yash sessions | log [نشست] | metrics [نشست] | config
     [--session شناسه] [--json] [--yes] [--script فایل]
     [--config فایل] [--db مسیر] [--cwd پوشه] [--max-steps عدد] [--help]
```

`yash` با `npm link` نصب می‌شود. بدون نصب، `node src/cli.ts` همان فرمان است. اگر متن یک کار دقیقاً نام یک فرمان باشد (مثل `sessions`)، `yash run "sessions"` لازم است. `log` و `metrics` بدون شناسه آخرین نشست همین پوشه را نشان می‌دهند.

| فرمان | کار |
|---|---|
| `run "متن"` | یک نوبت اجرا می‌کند و خارج می‌شود |
| `chat` | گفتگوی تعاملی؛ خروج با `/exit`. در ترمینال واقعی تمام‌صفحه است: پنل چپ متریک زنده، تأیید درون گفتگو، Ctrl+C لغو نوبت یا خروج در حالت بیکار، Ctrl+D خروج. اسکرول گفتگو: چرخ ماوس و فلش‌ها (۳ خط)، PgUp/PgDn (یک صفحه)، Home/End (اول و آخر). وقتی بالا رفته‌اید خروجی تازه نما را جابه‌جا نمی‌کند؛ End یا رسیدن به پایین دوباره دنبال خروجی می‌رود. با pipe، بدون TTY یا با `--json` خطی است |
| `sessions` | فهرست نشست‌ها |
| `log <نشست>` | رویدادهای یک نشست |
| `metrics <نشست>` | متریک‌های یک نشست |
| `config` | کانفیگ مؤثر را چاپ می‌کند؛ دیتابیس نمی‌سازد |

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

در حالت عادی متن مدل روی stdout استریم می‌شود و خط‌های ابزار و خلاصهٔ نوبت روی stderr می‌آیند. با `--json`، فرمان `run` فقط یک خط چاپ می‌کند:

```json
{"session_id": "s-1a2b3c4d", "reason": "done", "detail": "", "steps": 2, "text": "..."}
```

### تأیید ابزار

- `"approval": "ask"` (پیش‌فرض): برای `write_file` و `run_shell` بپرس؛ بدون ورودی ترمینال رد کن.
- `"approval": "disable"`: هر دو ابزار را بدون پرسش رد کن.
- `"approval": "allow"`: هر دو ابزار را بدون پرسش تأیید کن. فقط در محیطی که به مدل و ورودی آن اعتماد دارید از این حالت استفاده کنید.

در chat، `/approve` حالت کنونی را نشان می‌دهد. `/approve ask`، `/approve allow` و `/approve disable` با ورودی ترمینال، حالت را تا خروج تغییر می‌دهند. فایل کانفیگ تغییر نمی‌کند.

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
  {"tool_calls": [{"name": "write_file", "arguments": {"path": "a.txt", "content": "درود"}}]},
  {"content": "نوشته شد.\nSTATUS: DONE", "usage": {"prompt_tokens": 30, "completion_tokens": 9}}
]
```

فیلدهای اختیاری هر عضو: `content`، `tool_calls`، `finish_reason`، `usage`، `error`. اگر `arguments` رشته باشد همان‌طور فرستاده می‌شود؛ این برای آزمون JSON خراب است.

## کانفیگ

- محل پیش‌فرض: `yash.config.json` کنار هارنس (پوشهٔ والد `src/`). `--config <file>` آن را جایگزین می‌کند.
- فایل کانفیگِ درون پوشهٔ کاری خودکار خوانده نمی‌شود.
- اولویت: flag، بعد فایل، بعد پیش‌فرض. فقط کلیدهایی را بنویسید که عوض می‌کنید.
- کلید ناشناخته، نوع غلط، یا عدد غیرصحیح یا کمتر از ۱ اجرا را با کد ۱ متوقف می‌کند.
- کلید API در فایل پذیرفته نمی‌شود؛ فقط متغیر محیطی `YASH_API_KEY`.

| کلید | پیش‌فرض | معنا |
|---|---|---|
| `api` | `"openai"` | پروتکل: `openai` یا `anthropic` |
| `base_url` | `""` | ریشهٔ API شامل `/v1` |
| `model` | `""` | نام مدل |
| `max_tokens` | 16000 | سقف توکن خروجی هر پاسخ؛ فقط در پروتکل `anthropic` فرستاده می‌شود |
| `max_steps` | 25 | سقف درخواست به مدل در هر نوبت |
| `repeat_limit` | 3 | تکرار یکسان فراخوانی و نتیجه: N بار یک تذکر، 2N بار توقف |
| `max_output_chars` | 20000 | سقف خروجی ابزار که مدل می‌بیند |
| `max_file_bytes` | 1000000 | `read_file` فایل بزرگ‌تر را رد می‌کند |
| `max_command_chars` | 2000 | فرمان بلندتر رد می‌شود |
| `shell_timeout_ms` | 60000 | مهلت `run_shell` |
| `max_attempts` | 3 | تلاش provider برای هر درخواست |
| `request_timeout_ms` | 300000 | مهلت هر درخواست به مدل |

همهٔ پیش‌فرض‌های عددی به‌جز `max_file_bytes` و `max_command_chars` حدس‌اند (`UNMEASURED`) تا فاز ۲ آن‌ها را اندازه بگیرد.

## ابزارها

| ابزار | ورودی | تأیید | رفتار |
|---|---|---|---|
| `read_file` | `path` | نه | متن UTF-8؛ فایل بزرگ‌تر از `max_file_bytes` رد می‌شود |
| `list_dir` | `path` | نه | نام‌ها به ترتیب؛ پوشه‌ها با `/` پایانی |
| `write_file` | `path`، `content` | بله | ساخت یا بازنویسی کامل؛ `.git`، `.yash` و `yash.config.json` رد می‌شوند |
| `run_shell` | `command` | بله | `cmd.exe` در Windows و `/bin/sh` در بقیه؛ کد خروج و خروجی ترکیبی |

مسیرها نسبت به پوشهٔ کاری‌اند و خروج از آن رد می‌شود. خروجی بلندتر از `max_output_chars` بریده می‌شود و نشانگر `[+N chars not shown]` می‌گیرد.

## دیتابیس

SQLite در حالت WAL، دو جدول:

```sql
sessions(id TEXT PRIMARY KEY, created_at TEXT, model TEXT, cwd TEXT)
events(session_id TEXT, seq INTEGER, ts TEXT, type TEXT, payload TEXT,
       PRIMARY KEY(session_id, seq))
```

`events` فقط append می‌شود. `seq` در هر نشست از صفر و پیوسته است، `ts` زمان ISO-8601 UTC و `payload` متن JSON است. نوع ناشناخته پذیرفته نمی‌شود.

### رویدادها

| نوع | فیلدهای `payload` |
|---|---|
| `system/message` | `content` |
| `user/message` | `content`؛ `synthetic: true` برای تذکر خود هارنس |
| `turn/start` | `config` (کانفیگ مؤثر همان نوبت) |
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
| `exit_code`، `timed_out`، `stream_chars` | فقط `run_shell`؛ `stream_chars` کل نویسه‌های تولیدشده است، حتی آن‌هایی که نگه داشته نشدند |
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
| `usage_missing` | پاسخ‌هایی که provider توکنشان را گزارش نکرد |
| `retries` | مجموع `attempts - 1` |
| `max_request_chars` | بزرگ‌ترین `request_chars` |
| `model_ms`، `tool_ms`، `turn_ms` | مجموع مدت پاسخ‌های مدل، ابزارها و نوبت‌ها؛ `tool_ms` زمان انتظار تأیید را هم دارد |
| `avg_ttft_ms` | میانگین زمان تا اولین خروجی مدل |
| `end_reasons` | شمارش هر `reason` |
| `tools` | برای هر ابزار: `calls`، `errors`، `ms` |
