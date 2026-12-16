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

`yash` از نصب‌کنندهٔ [Windows x64](https://github.com/Hessam839/yash/releases) یا با `npm link` از سورس در دسترس است. بدون نصب، `node src/cli.ts` همان فرمان است. اگر متن یک کار دقیقاً نام یک فرمان باشد (مثل `sessions`)، `yash run "sessions"` لازم است. `log` و `metrics` بدون شناسه آخرین نشست همین پوشه را نشان می‌دهند.

| فرمان | کار |
|---|---|
| `run "متن"` | یک نوبت اجرا می‌کند و خارج می‌شود |
| `chat` | گفتگوی تعاملی؛ خروج با `/exit`. در ترمینال واقعی تمام‌صفحه است: پنل راست متریک زنده، تأیید درون گفتگو، Ctrl+C لغو نوبت یا خروج در حالت بیکار، Ctrl+D خروج. اسکرول گفتگو: چرخ ماوس و فلش‌های بالا/پایین (۳ خط)، PgUp/PgDn (یک صفحه)، Home/End (اول و آخر). وقتی بالا رفته‌اید خروجی تازه نما را جابه‌جا نمی‌کند؛ End یا رسیدن به پایین دوباره دنبال خروجی می‌رود. با pipe، بدون TTY یا با `--json` خطی است |
| `sessions` | فهرست نشست‌ها |
| `log <نشست>` | رویدادهای یک نشست |
| `metrics <نشست>` | متریک‌های یک نشست |
| `config` | کانفیگ مؤثر را چاپ می‌کند؛ دیتابیس نمی‌سازد |

فرمان‌های محلی گفتگو (در حالت خطی و تمام‌صفحه): `/name <name>` نام نشست را تعیین یا عوض می‌کند؛ `/save` ذخیرهٔ خودکار در SQLite را تأیید می‌کند؛ `/sessions` نشست‌های همین پوشه را فهرست می‌کند؛ `/load <id-or-name>` نشست را با تاریخچه باز می‌کند؛ `/new` نشست تازه می‌سازد. این فرمان‌ها به مدل فرستاده نمی‌شوند.

### فرمان‌های گفتگوی تمام‌صفحه

- `/help` فهرست فرمان‌های چت و کاربردشان را نشان می‌دهد؛ `/help <command>` راهنمای یک فرمان (با یا بدون `/`) را می‌دهد. `/help config` مسیر فایل کانفیگ مؤثر، تقدم تنظیمات، مسیر دیتابیس، مدل و حالت تأیید مؤثر را نشان می‌دهد؛ کلید API را نمایش نمی‌دهد. این فرمان‌ها فقط وضعیت را می‌خوانند و هیچ‌یک فایل کانفیگ را تغییر نمی‌دهد؛ ویرایش دستی کانفیگ دست‌نخورده می‌ماند.
- `/context` برآورد توکن به تفکیک منبع، ابزارهای نمایان‌شده و شمار پیام‌های حذف یا خلاصه‌شده در آخرین درخواست نشست را نشان می‌دهد. این برآورد با شمارش واقعی provider یکی نیست.
- `/status` پوشهٔ کاری، نشست جاری، مدل و حالت تأیید، وضعیت آخرین نوبت و مسیر دیتابیس را نشان می‌دهد.
- `/log` خلاصهٔ آخرین نوبت نشست جاری را نشان می‌دهد؛ `/log <session-id>` نشست مشخص را خلاصه می‌کند، مشروط بر اینکه در همین پوشهٔ کاری باشد. نشست ناموجود یا متعلق به پوشه‌ای دیگر یافت نمی‌شود.
- فرمان ناشناخته پیام راهنما می‌دهد و به مدل فرستاده نمی‌شود. برای فرستادن متنی که با `/` شروع می‌شود به مدل، آن را با `//` آغاز کنید؛ یک `/` ابتدایی حذف می‌شود (برای نمونه `//hello` به صورت `/hello` فرستاده می‌شود).
- فرمان‌های `/help`، `/status`، `/log` و `/context` محلی‌اند: به provider یا شبکه نیاز ندارند و بدون اعتبارنامه هم کار می‌کنند. این تضمین دربارهٔ اجرای نوبت مدل نیست.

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
- کلید API در فایل پذیرفته نمی‌شود. کانفیگ ساده از `YASH_API_KEY` استفاده می‌کند. در کانفیگ `config_version: 2`، `providers` نمایه‌ها و `default_provider` شناسهٔ آغازین را تعیین می‌کند؛ `api_key_env` نام متغیر محیطی هر نمایه است، نه مقدار کلید. نمونه: [`examples/providers.json`](../examples/providers.json). `/model` در TUI امکان انتخاب provider، مدل و میزان reasoning را می‌دهد.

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

همهٔ پیش‌فرض‌های عددی به‌جز `max_file_bytes` و `max_command_chars` حدس‌اند (`UNMEASURED`) تا فاز ۲ آن‌ها را اندازه بگیرد.

**تغییر نسبت به طرح اولیه:** `shell_timeout_ms` از `60000` به `300000` میلی‌ثانیه (۵ دقیقه برای هر فرمان `run_shell`) و `max_steps` از `25` به `150` درخواست مدل در هر نوبت افزایش یافت. این‌ها پیش‌فرض‌اند، نه سقف‌های بهینهٔ اندازه‌گیری‌شده. `max_steps` با کانفیگ یا `--max-steps` و `shell_timeout_ms` با کانفیگ قابل تغییر است. `request_timeout_ms` تنظیم مستقلی برای درخواست مدل است.

## ابزارها

| ابزار | ورودی | تأیید | رفتار |
|---|---|---|---|
| `load_capabilities` | `capabilities` (آرایهٔ نام ابزارها) | نه | نمایان کردن طرح‌وارهٔ قابلیت‌هایی مانند `edit_file`، `run_shell`، `run_node`، `update_memory` و `knowledge_memory` از درخواست بعدی مدل تا پایان همان نوبت؛ بدون اعطای مجوز اجرا |
| `list_capabilities` | `{}` | نه | فقط با وجود قابلیت ثبت‌شده؛ فهرست نام، نوع و توضیح، بدون بارگذاری یا اجرا |
| `ask_user` | `question`، `options` | نه | یک سؤال تک‌خطی تا ۲۰۰ نویسه و ۲ تا ۹ گزینهٔ متمایز تک‌خطی، هرکدام تا ۸۰ نویسه؛ خروجی JSON با `choice` (شماره از ۱) و `option` (متن گزینه)، یا خطا اگر پاسخی نرسد |
| `file_system` | `operation`، `path` و فیلدهای عملیات | فقط برای نوشتن و ویرایش | عملیات `read_file`، `list_dir`، `find`، `code_lookup`، `write_file`، `edit_file` و `apply_patch` |
| `run_shell` | `command` | بله | `cmd.exe` در Windows و `/bin/sh` در بقیه؛ کد خروج و خروجی ترکیبی |
| `code_mode` | `code` (رشتهٔ JSON) | برای هر گام طبق ابزار | اجرای ترتیبی حداکثر هشت فراخوانی با خروجی گزینشی |
| `run_node` | `code` | مانند `run_shell` | اجرای JavaScript از نوع CommonJS در Node.js، در پوشهٔ کاری و بدون shell؛ کد خروج و خروجی ترکیبی |
| `git_diff` | `scope`: `staged` یا `unstaged`؛ `view`: `summary` یا `hunks`؛ `path` فقط برای `hunks` | مانند `run_shell` | خلاصهٔ تغییرات فایل‌های تحت کنترل Git یا diff یک فایل؛ نیازمند Git در PATH |
| `run_checks` | `operation`: `run` با `command` یا `output` با `offset` اختیاری | فقط `run`، مانند `run_shell` | کد خروج، مدت و گزیدهٔ خروجی؛ خواندن صفحه‌ای خروجی ذخیره‌شده بدون اجرای دوباره |
| `update_memory` | `scope`، `note` | هر بار، حتی با `--yes` | افزودن یک یادداشت تک‌خطی به `YASH_MEMORY.md` (`project`) یا `~/.yash/memory.md` (`global`)؛ سقف هر فایل ۴۰۹۶ بایت UTF-8 |
| `knowledge_memory` | `operation`، `scope`، `kind`، `value` برای `search` و `write` | `write` و `clear` هر بار، حتی با `--yes` | خواندن، جست‌وجوی لفظی بدون حساسیت به بزرگی حروف، جایگزینی کل سند یا خالی کردن آن |

برای `knowledge_memory` ابتدا `load_capabilities` را با `{"capabilities":["knowledge_memory"]}` فراخوانی کنید. نمونهٔ جست‌وجو: `{"operation":"search","scope":"global","kind":"knowledge","value":"build"}`. برای `read` و `clear`، `value` را نفرستید.

دانش در `YASH_KNOWLEDGE.md` (`project`) یا `~/.yash/knowledge.md` (`global`) ذخیره می‌شود؛ سقف هر سند ۱۶۳۸۴ بایت UTF-8 است و فقط درخواستی خوانده می‌شود. حافظه همان فایل‌های `update_memory` است و به‌عنوان متن نامطمئن به نوبت‌های بعدی اضافه می‌شود. عامل‌های یک workspace اسناد پروژه را به اشتراک می‌گذارند؛ اسناد سراسری برای workspaceهای همان حساب سیستم‌عامل مشترک‌اند. همگام‌سازی شبکه وجود ندارد. رمز و توکن ذخیره نکنید. اگر پس از توقف ناگهانی قفل `<document>.lock` باقی ماند، تنها پس از اطمینان از توقف همهٔ نویسنده‌ها، پوشهٔ خالی قفل را حذف کنید.

در fixtureهای قدیمی، نام‌های مستقل `read_file`، `list_dir`، `write_file` و `edit_file` را با `file_system` و فیلد `operation` جایگزین کنید. برای `edit_file`، `apply_patch`، `run_shell`، `run_node`، `git_diff`، `run_checks`، `update_memory`، `knowledge_memory` و ابزارهای ثبت‌شده، فراخوانی `load_capabilities` را در یک پاسخ مدلِ جداگانه و پیش از فراخوانی ابزار بگذارید.

برای `run_node` ابتدا `load_capabilities` را با `{"capabilities":["run_node"]}` فراخوانی کنید. سقف اندازهٔ `code` برابر `max_file_bytes` است؛ مهلت و سقف خروجی همان تنظیمات `run_shell` هستند. این ابزار sandbox نیست: کد با دسترسی‌های کاربر اجرا می‌شود. در اجرای YASH با Bun، باید Node.js در `PATH` نصب باشد.

در `file_system`، عملیات `write_file` به `content` و `edit_file` به `old_text` و `new_text` نیاز دارد. `edit_file` با `load_capabilities` از درخواست بعدی به همین ابزار اضافه می‌شود؛ ابزار جداگانه نیست. `old_text` باید غیرخالی و یکتا باشد؛ `new_text` خالی یعنی حذف. نوشتن و ویرایش در `.git`، `.yash` و `yash.config.json` ممنوع است. `list_dir` نام‌ها را مرتب می‌کند و برای پوشه‌ها `/` می‌گذارد. `find` از پوشهٔ `path` به‌صورت بازگشتی فایل‌ها و پوشه‌ها را با `pattern` (الگوی نام، مانند `*.ts`) پیدا می‌کند و مسیرهای نسبی از ریشهٔ workspace را برمی‌گرداند. پیوندهای نمادین و پوشهٔ `.yash` در ریشه نادیده گرفته می‌شوند. حساسیت به بزرگی حروف و تطبیق نام‌های نقطه‌دار تابع قواعد runtime است.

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
- `mcp`: ثبت صریح یک ابزار به ازای هر نام، با HTTP Streamable و پاسخ JSON (`2025-03-26`)؛ بدون SSE، stdio، احراز هویت یا کشف خودکار. فقط HTTPS یا HTTP روی IP لوپ‌بک، بدون تغییر مسیر. `args` فقط نام فیلدهای رشته‌ای الزامی است.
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
| `usage_missing` | پاسخ‌هایی که provider توکنشان را گزارش نکرد |
| `retries` | مجموع `attempts - 1` |
| `max_request_chars` | بزرگ‌ترین `request_chars` |
| `model_ms`، `tool_ms`، `turn_ms` | مجموع مدت پاسخ‌های مدل، ابزارها و نوبت‌ها؛ `tool_ms` زمان انتظار تأیید را هم دارد |
| `avg_ttft_ms` | میانگین زمان تا اولین خروجی مدل |
| `end_reasons` | شمارش هر `reason` |
| `tools` | برای هر ابزار: `calls`، `errors`، `ms` |
