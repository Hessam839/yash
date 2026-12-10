# YASH — Yet Another Simple Harness

A simple single-agent command-line harness (TypeScript + SQLite) for testing the results of harness-engineering research.

YASH یک هارنس تک‌عامل خط فرمان است: حلقهٔ «مدل، ابزار، نتیجه» با خروجی استریم، لاگ کامل رویدادها در SQLite و متریک دقیق. هدفش اجرای عملی یافته‌های پژوهش مهندسی هارنس و برگرداندن عددهای اندازه‌گیری‌شده به همان پژوهش است.

## وضعیت

**فاز ۱ پیاده‌سازی شده است** (Windows 10، Node v26.7.0): ۴۶ از ۴۶ تست سبز، `tsc --noEmit` بدون خطا، و دودآزمایی گفتگوی تمام‌صفحه در Windows Terminal انجام شده است.

- کد در `src/`، تست‌ها در `tests/`، قرارداد آزمون برای عامل دیگر در [`AGENTS.md`](AGENTS.md).
- طرح اجرایی در [`.hermes/plans/2026-12-08_184225-yash-harness.md`](.hermes/plans/2026-12-08_184225-yash-harness.md): کد هر فایل، board با 34 کارت، و یافته‌های بازبینی امنیتی (بخش ۱۰).

هر دو پروتکل provider در فاز ۲ با مدل واقعی اجرا شده‌اند (۵ کار روی هر کدام): نتیجه و عددها در [`docs/research/yash-findings.md`](docs/research/yash-findings.md).

## طراحی در یک نگاه

- **یک فرایند، بدون وابستگی runtime.** Node ≥ 24 فایل `.ts` را مستقیم اجرا می‌کند و SQLite داخلی دارد؛ build وجود ندارد.
- **لاگ تنها منبع حقیقت است.** هر رویداد یک ردیف در جدول append-only است. تاریخچهٔ گفتگو، ادامهٔ نشست و متریک‌ها همه از همان جدول ساخته می‌شوند.
- **دو پروتکل provider:** OpenAI Chat Completions و Anthropic Messages، هر دو با استریم و tool calling.
- **چهار ابزار:** `read_file`، `list_dir`، `write_file`، `run_shell`. دو ابزار آخر تأیید می‌خواهند.
- **قابل آزمون توسط عامل دیگر:** با `--script` پاسخ‌های مدل از فایل JSON خوانده می‌شود و بقیهٔ هارنس واقعی اجرا می‌شود؛ خروجی `--json` و کد خروج قرارداد ثابت دارند.
- **زبان رابط:** فقط انگلیسی. ترمینال‌های Windows متن فارسی را برعکس یا با جعبهٔ خالی نشان می‌دهند ([`spikes/001-tui-bidi`](spikes/001-tui-bidi/README.md)). دادهٔ فارسی (درخواست کاربر، پاسخ مدل، نام فایل) بدون تغییر ذخیره و استریم می‌شود. تاریخ‌ها ISO-8601 UTC.
- **همهٔ تنظیم‌ها در یک فایل کانفیگ** و ثبت‌شده در لاگ هر نوبت.

## ساختار مخزن

```text
.
├── README.md
├── IDEA.md                 ایدهٔ اولیه
├── package.json            اسکریپت‌های test / typecheck / yash
├── tsconfig.json           فقط typecheck؛ خروجی ساخته نمی‌شود
├── docs/
│   ├── architecture.md     اجزا، جریان یک نوبت، قاعده‌های طراحی، مرز امنیتی
│   ├── reference.md        CLI، کانفیگ، ابزارها، رویدادها، متریک‌ها
│   ├── development.md      روش کار، gateها، قواعد کد، بازخورد به پژوهش
│   └── dev-metrics.md      متریک فرایند توسعه: توکن، زمان، دوباره‌کاری
├── src/                    کد هارنس (فاز ۱؛ فعلاً خالی)
├── tests/                  تست‌ها (فاز ۱؛ فعلاً خالی)
├── examples/               اسکریپت نمونه برای اجرای بدون مدل (فعلاً خالی)
├── scripts/                devmetrics.ts: کپی متریک توسعه از Hermes
├── devmetrics/             دادهٔ متریک توسعه (فقط عدد و زمان، بدون متن)
└── .hermes/plans/          طرح اجرایی و board
```

## استفاده

یک بار نصب (فرمان `yash` روی سیستم ثبت می‌شود؛ build ندارد):

```bash
cd "G:/AI Project/YetAnothersimpleHarness"
npm install      # فقط برای typecheck و تست
npm link         # فرمان yash
```

یک فایل `yash.config.json` کنار هارنس (همین پوشه) بسازید و کلید را در متغیر محیطی `YASH_API_KEY` بگذارید:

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
