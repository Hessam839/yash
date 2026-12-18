# YASH — راهنمای عامل‌ها

YASH یک هارنس تک‌عامل خط فرمان است: `مدل ← ابزار ← نتیجه`، با لاگ رویداد در SQLite. این فایل قرارداد آزمون برای عامل بیرونی (مثل Hermes) است.

## اجرا بدون مدل و بدون شبکه

```bash
node src/cli.ts run "create a hello file" --script examples/demo.script.json --yes --json --cwd <پوشهٔ خالی>
```

- `--script <file>`: به‌جای مدل، پاسخ‌ها از یک آرایهٔ JSON خوانده می‌شوند. حلقه، ابزارها و دیتابیس واقعی‌اند.
- هر عضو آرایه یک پاسخ مدل است: `{"content"?: string, "tool_calls"?: [{"name", "arguments"}], "finish_reason"?: string, "usage"?: {"prompt_tokens", "completion_tokens"}, "error"?: string}`.
- `arguments` اگر رشته باشد همان‌طور فرستاده می‌شود (برای آزمون JSON خراب).
- `--json`: روی stdout فقط یک خط JSON: `{"session_id","reason","detail","steps","text"}`. بدون `--json` متن مدل روی stdout استریم می‌شود و بقیه روی stderr.
- `--yes`: حالت `approval` را روی `allow` می‌گذارد و نوشتن و ویرایش فایل و اجرای `run_shell` و `run_node` خودکار تأیید می‌شوند. تأیید حافظه و قابلیت‌های ثبت‌شده برقرار می‌ماند. در حالت `ask`، تأیید بدون ترمینال در دسترس نیست (`approval unavailable`).
- در fixtureهای جدید، عملیات فایل را با `file_system` و فیلد `operation` فراخوانی کنید. برای قابلیت‌های مؤخر، `load_capabilities` را در یک پاسخ و ابزار مورد نظر را در پاسخ بعدی بگذارید. [مرجع ابزارها](docs/reference.md#ابزارها).
- `ask_user` برای انتخاب شماره‌دار کاربر است، نه مجوز اجرای ابزار. گزینهٔ `2` در منوی تأیید فقط همان ابزار و آرگومان‌های دقیق را تا تعویض نشست، تنظیم حالت تأیید یا خروج مجاز می‌کند.

## کد خروج

| کد  | معنا                                                 |
| --- | ---------------------------------------------------- |
| 0   | `reason` برابر `done`                                |
| 2   | نوبت تمام شد ولی نه با `done`                        |
| 1   | خطای ورودی یا پیکربندی؛ stdout خالی، پیام روی stderr |

## مقدارهای `reason`

`done`، `blocked`، `no_status`، `max_steps`، `stuck`، `length`، `provider_error`، `attachment_error`، `memory_error`، `cancelled`، `interrupted` (فقط توسط بازیابی پس از crash نوشته می‌شود).

## بازبینی

```bash
node src/cli.ts sessions --json --cwd <پوشه>
node src/cli.ts log <session_id> --json --cwd <پوشه>       # آرایهٔ {session_id, seq, ts, type, payload}
node src/cli.ts metrics <session_id> --json --cwd <پوشه>
node src/cli.ts config                                      # کانفیگ مؤثر؛ دیتابیس نمی‌سازد
```

- دیتابیس: `<cwd>/.yash/yash.db` (یا `--db`). جدول `events` فقط append می‌شود و `seq` از صفر پیوسته است.
- `--session` فقط با همان `--cwd` که نشست با آن ساخته شده ادامه می‌یابد؛ در غیر این صورت exit 1. دیتابیس داخل پوشهٔ کاری است، پس مسیر ذخیره‌شده دادهٔ نامطمئن است و هر رشتهٔ خوانده‌شده از آن escape می‌شود.
- نوع رویدادها: `system/message`، `user/message`، `turn/start`، `request/header`، `assistant/message`، `assistant/attempt` (پاسخ دورریخته؛ هرگز وارد تاریخچه نمی‌شود)، `tool/call`، `tool/result`، `turn/end`.
- متریک جدول جدا ندارد؛ از `events` محاسبه می‌شود. `usage_missing` یعنی provider توکن را گزارش نکرده است؛ توکن هرگز تخمین زده نمی‌شود.

## کانفیگ

همهٔ تنظیم‌ها در یک فایل JSON هستند. `node src/cli.ts config` کانفیگ مؤثر را چاپ می‌کند (همهٔ کلیدها با مقدار فعلی).

- محل پیش‌فرض: `yash.config.json` **کنار هارنس** (پوشه‌ای که `src/` در آن است)، نه در پوشهٔ کاری. `--config <file>` آن را جایگزین می‌کند.
- فایل کانفیگِ درون پوشهٔ کاری خودکار خوانده نمی‌شود: پوشهٔ کاری محتوای نامطمئن است و `base_url` تعیین می‌کند کلید API کجا فرستاده شود.
- اولویت: flag (`--max-steps`)، بعد فایل، بعد پیش‌فرض. فقط کلیدهایی را بنویس که عوض می‌کنی.
- کلید ناشناخته یا نوع غلط = خطا و کد خروج ۱؛ هیچ فرمانی اجرا نمی‌شود.
- کلید API در فایل نیست و نمی‌تواند باشد؛ فقط متغیر محیطی `YASH_API_KEY`.
- کانفیگ مؤثر در `turn/start.config` هر نوبت ثبت می‌شود.

| کلید                    | پیش‌فرض    | معنا                                                                             |
| ----------------------- | ---------- | -------------------------------------------------------------------------------- |
| `api`                   | `"openai"` | پروتکل: `openai` یا `anthropic`                                                  |
| `base_url`              | `""`       | ریشهٔ API شامل `/v1`                                                             |
| `model`                 | `""`       | نام مدل                                                                          |
| `max_tokens`            | 16000      | سقف توکن خروجی هر پاسخ؛ فقط در پروتکل `anthropic` فرستاده می‌شود                 |
| `max_steps`             | 150        | سقف درخواست به مدل در هر نوبت                                                    |
| `repeat_limit`          | 3          | تکرار یکسانِ فراخوانی و نتیجه: N بار = یک تذکر، 2N بار = توقف                    |
| `max_output_chars`      | 20000      | سقف خروجی ابزار که مدل می‌بیند                                                   |
| `max_stream_chars`      | 1000000    | سقف مجموع خروجی stdout و stderr؛ با رسیدن به سقف فرمان قطع می‌شود (`UNMEASURED`) |
| `max_file_bytes`        | 1000000    | سقف بایت برای عملیات فایل، کد `run_node`، متن skill و هر پاسخ MCP                |
| `max_command_chars`     | 2000       | فرمان بلندتر رد می‌شود                                                           |
| `shell_timeout_ms`      | 300000     | مهلت `run_shell` و `run_node`                                                    |
| `max_attempts`          | 3          | تلاش provider برای هر درخواست                                                    |
| `request_timeout_ms`    | 300000     | مهلت هر درخواست به مدل                                                           |
| `provider_name`         | `""`       | نام نمایشی provider؛ مقدار خالی یعنی نام پروتکل                                  |
| `approval`              | `"ask"`    | سیاست آغازین: `ask`، `smart`، `allow` یا `disable`                               |
| `registrations`         | `{}`       | ثبت توابع محلی، ابزارهای MCP و skillها در کانفیگ مورد اعتماد                     |
| `model_context_windows` | `{}`       | نگاشت شناسهٔ مدل به اندازهٔ پنجرهٔ context در صورت گزارش نشدن توسط provider      |

تنظیم‌های عددی صحیح و در بازهٔ ۱ تا ۲۱۴۷۴۸۳۶۴۷ هستند؛ اندازهٔ پنجرهٔ هر مدل حداقل ۲ است.

## مدل واقعی

```json
{ "api": "anthropic", "base_url": "https://host/v1", "model": "..." }
```

```bash
export YASH_API_KEY=...
node src/cli.ts chat          # تعاملی؛ خروج با /exit (برای انسان: yash، بعد از npm link)
```

- `openai`: `POST {base}/chat/completions` (Chat Completions) با `Authorization: Bearer`. Responses API پشتیبانی نمی‌شود.
- `anthropic`: `POST {base}/messages` (Messages API) با `x-api-key` و `anthropic-version: 2026-10-21`.
- هر دو با `stream: true` و tool calling. پروتکل هر درخواست در `request/header.api` ثبت می‌شود.
- دلیل پایان هر دو پروتکل به `stop`، `tool_calls` یا `length` نگاشت می‌شود. هر مقدار دیگر (`refusal`، `content_filter`، `pause_turn`، `incomplete`) نوبت را با `provider_error` می‌بندد و خود مقدار در `detail` می‌آید.
- بلوک‌های thinking در Anthropic به کاربر نمایش داده نمی‌شوند؛ در `assistant/message.native` ثبت و درون همان نوبت بدون تغییر به مدل برگردانده می‌شوند.

`list_dir` پوشهٔ `.yash` را در ریشهٔ workspace نشان نمی‌دهد؛ ابزارهای فایل دسترسی مستقیم به آن را رد می‌کنند.

## قواعد توسعه

- Node ≥ 24. فایل‌های `.ts` مستقیم اجرا می‌شوند؛ build وجود ندارد. `enum`، `namespace` و parameter property ممنوع (`erasableSyntaxOnly`). importها با پسوند `.ts`.
- وابستگی runtime اضافه نکن.
- تست: `npm test` برای Node، `npm run test:bun` برای Bun و `npm run typecheck` برای TypeScript. اسکریپت‌های تست home را جدا می‌کنند تا حافظهٔ سراسری وارد fixtureها نشود.
- پروتکل تازه = یک فایل تازه که `Wire` را از `src/provider.ts` پیاده می‌کند، به‌علاوهٔ یک خط در `WIRES` در `src/cli.ts`. retry، timeout و SSE مشترک‌اند.
- هر متن قابل‌دیدن برای کاربر، انگلیسی و در `src/text.ts` است. رابط خط فرمان فارسی ندارد: ترمینال‌های Windows متن راست‌به‌چپ را برعکس یا با جعبهٔ خالی نشان می‌دهند (`spikes/001-tui-bidi/README.md`). دادهٔ فارسی (ورودی کاربر، پاسخ مدل، نام فایل) بدون تغییر ذخیره و عبور داده می‌شود.
- تاریخ: ذخیره ISO-8601 UTC؛ نمایش `YYYY-MM-DD HH:MM:SSZ`.
- تنظیم تازه = یک کلید در `DEFAULTS` در `src/config.ts`. ثابت عددی در فایل‌های دیگر نگذار.
- تست‌هایی که CLI را اجرا می‌کنند همیشه `--config` می‌دهند تا کانفیگ واقعیِ کنار هارنس نتیجه را عوض نکند.
- عددهای با برچسب `UNMEASURED` حدس‌اند. بدون اندازه‌گیری آن‌ها را به سند یا پژوهش به‌عنوان «مقدار درست» نبر.
- commit خودکار ممنوع.
