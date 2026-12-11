# YASH — Yet Another Simple Harness

A simple single-agent command-line harness (TypeScript + SQLite) for testing the results of harness-engineering research.

YASH یک هارنس تک‌عامل خط فرمان است: حلقهٔ «مدل، ابزار، نتیجه» با خروجی استریم، لاگ کامل رویدادها در SQLite و متریک دقیق. هدفش اجرای عملی یافته‌های پژوهش مهندسی هارنس و برگرداندن عددهای اندازه‌گیری‌شده به همان پژوهش است.

## نسخه‌ها

نسخهٔ منتشرشده در [GitHub Releases](https://github.com/Hessam839/yash/releases) برابر **1.0.0** است. برای Windows 10 یا جدیدتر (x64)، `YASH-1.0.0-windows-x64-setup.exe` را از آنجا بگیرید. نصب‌کننده امضای دیجیتال ندارد، برای کاربر جاری نصب می‌شود و Node.js v26.7.0 را همراه دارد.

کد این مخزن برای ساخت محلی **1.0.1** تنظیم شده است؛ این شماره به معنی انتشار یا وجود بستهٔ دانلودی 1.0.1 نیست. مسیر پیش‌فرض `%LOCALAPPDATA%\Programs\YASH` است. حذف از بخش Apps ویندوز انجام می‌شود.

برای کد منبع، [Node.js v26.7.0](https://nodejs.org/) را نصب و اجرا کنید:

```bash
npm ci
npm link
```

راهنمای کامل در [مرجع YASH](docs/reference.md) است.

## وضعیت و قابلیت‌ها

فرمان‌های گفتگو: `/help`، `/help <command>` و `/help config` برای راهنما و تنظیمات مؤثر؛ `/status` برای وضعیت workspace و نشست؛ `/log [session-id]` برای خلاصهٔ آخرین نوبت؛ `/name <name>`، `/save`، `/sessions`، `/load <id-or-name>` و `/new` برای مدیریت نشست؛ و `/approve [ask|allow|disable]` برای حالت تأیید. این فرمان‌ها محلی‌اند و به مدل فرستاده نمی‌شوند. `/model` و `/commands` فقط در گفتگوی تمام‌صفحه (TUI) در دسترس‌اند؛ `/exit` گفتگو را می‌بندد.

در TUI، `/commands` یا تایپ `/` منوی فرمان را باز می‌کند. با ↑/↓ گزینه را انتخاب کنید و Tab را بزنید تا فقط به پیش‌نویس افزوده شود؛ Tab فرمان را اجرا نمی‌کند. برای فرمان پارامتردار، متن را کامل کنید و سپس Enter بزنید. Enter هنگام باز بودن منو همچنان فرمان برجسته را اجرا می‌کند. فرمان ناشناخته مانند `/missing` پاسخ محلی می‌دهد؛ برای فرستادن متن آغازشونده با slash به مدل، آن را با `//` شروع کنید (مثلاً `//missing`). راهنمای کامل در [مرجع YASH](docs/reference.md) است. نشست‌ها خودکار در SQLite ذخیره می‌شوند.

اندازه‌گیری‌های اجرا روی دو پروتکل در [یافته‌های پژوهشی](docs/research/yash-findings.md) ثبت شده‌اند. Linux و macOS در این انتشار تأیید نشده‌اند.

- کد در `src/` و تست‌ها در `tests/`.
- نمونهٔ اجرای بدون مدل: [`examples/demo.script.json`](examples/demo.script.json).
- دو پروتکل provider: OpenAI Chat Completions و Anthropic Messages.

## طراحی در یک نگاه

- **یک فرایند، بدون وابستگی npm در زمان اجرا.** توسعه با اجرای مستقیم `.ts` روی Node ≥ 24؛ بستهٔ Windows جاوااسکریپت کامپایل‌شده و SQLite داخلی Node را دارد.
- **لاگ تنها منبع حقیقت است.** هر رویداد یک ردیف در جدول append-only است. تاریخچهٔ گفتگو، ادامهٔ نشست و متریک‌ها همه از همان جدول ساخته می‌شوند.
- **دو پروتکل provider:** OpenAI Chat Completions و Anthropic Messages، هر دو با استریم و tool calling.
- **پنج ابزار:** `read_file`، `list_dir`، `write_file`، `edit_file`، `run_shell`. سه ابزار آخر تابع سیاست تأیید هستند.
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

نصب‌کننده `PATH` را تغییر نمی‌دهد. در PowerShell، `& "$env:LOCALAPPDATA\Programs\YASH\yash.cmd" --help` را اجرا کنید. برای استفاده از فرمان کوتاه `yash`، پوشهٔ نصب را به `PATH` کاربر اضافه و ترمینال تازه باز کنید.

نصب‌کنندهٔ جدید `yash.config.json` را کنار `yash.cmd` می‌سازد. `base_url` و `model` را از اطلاعات ارائه‌دهنده پر کنید. برای Anthropic Messages، `api` را `anthropic` بگذارید؛ پیش‌فرض `openai` است. در اجرای سورس یا با `--config` می‌توانید فایل دیگری بدهید. کلید فقط در متغیر محیطی `YASH_API_KEY` قرار می‌گیرد. نمونهٔ فایل تکمیل‌شده:

```json
{ "provider_name": "Example Gateway", "api": "openai", "base_url": "https://host/v1", "model": "..." }
```

`provider_name` is an optional TUI label. When blank or omitted, the header shows the API protocol name.

Full-screen chat loads `/models` in the background at startup and uses the
active model's limits for the Context gauge. Chat does not wait for discovery;
if a turn starts first, discovered limits apply to the next turn. Enter
`/model` to open the picker or retry discovery. The first non-empty result
is cached until exit. Use
↑/↓ and Enter to switch models, or Esc to cancel. Selection lasts until exit.
Requests reserve output space and drop old conversation from the request when
needed. Saved history stays intact. If the current turn alone exceeds the
estimated budget, start a shorter turn or select a larger model.

Some providers list model IDs without context limits. For those models, add
`"model_context_windows": { "model-id": 8192 }` to your config using the actual
context window in tokens. Models with unknown limits cannot be selected.
Sizing uses a conservative byte estimate, not a model-specific tokenizer.
The TUI Context gauge shows the latest request's estimated share of the input
budget after reserving output space and trimming old turns. It shows `>100%`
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

بدون مدل و بدون شبکه: `yash "x" --script examples/demo.script.json --yes`.

`yash.config.json` در `.gitignore` است و کلید API فقط از متغیر محیطی خوانده می‌شود. جزئیات در [docs/reference.md](docs/reference.md).

## هشدار امنیتی

YASH sandbox ندارد. ابزار `run_shell` فرمان را با دسترسی کامل کاربر اجرا می‌کند و گزینهٔ `--yes` یعنی اجرای هر فرمان بدون پرسش. با `--yes` فقط در یک پوشهٔ دورریختنی اجرا کنید. محدودیت‌های دیگر در [docs/architecture.md](docs/architecture.md#مرز-امنیتی) آمده است.

## مستندات

- [معماری](docs/architecture.md)
- [مرجع](docs/reference.md)
- [توسعه و پژوهش](docs/development.md)
- [متریک‌های توسعه](docs/dev-metrics.md)
