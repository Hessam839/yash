# توسعه و پژوهش

## پیش‌نیاز

- Node ≥ 24. برای توسعه، فایل‌های `.ts` مستقیم اجرا می‌شوند. بستهٔ Windows جاوااسکریپت کامپایل‌شده دارد.
- وابستگی runtime وجود ندارد. `npm install` فقط `typescript` و `@types/node` را برای typecheck می‌آورد.

```bash
npm ci               # نصب وابستگی‌های قفل‌شدهٔ توسعه
npm test             # Node tests with isolated home
npm run test:bun     # Bun tests with isolated home
npm run typecheck    # tsc --noEmit
npm run bench -- --offline   # five benchmark tasks with scripted replies (no key)
```

CI (`.github/workflows/ci.yml`) runs these steps plus `npm run smoke` on every push and pull request: Windows must pass, Linux and macOS are non-blocking. The real DPAPI test is skipped on hosted runners. `npm run bench` without `--offline` uses the configured provider; `--context <tokens>` sets a context window so the estimate is logged, and `--out <file>` saves the JSON (see [v1.5-baseline.json](research/runs/v1.5-baseline.json)).

## ساخت نصب‌کنندهٔ Windows

روی Windows x64، Inno Setup 6 و ZIP رسمی Windows x64 برای Node.js v26.7.0 را تهیه کنید. SHA-256 فایل ZIP را با `SHASUMS256.txt` همان انتشار مقایسه کنید. سپس بسته را استخراج کنید و مسیر `ISCC.exe` و پوشهٔ دارای `node.exe` و `LICENSE` را بدهید:

```powershell
npm run build:windows -- 'C:\path\to\ISCC.exe' 'C:\path\to\node-runtime'
```

خروجی `dist/YASH-<version>-windows-x64-setup.exe` است؛ `<version>` از [`package.json`](../package.json) گرفته می‌شود. راهنماهای `skills/` و `CHANGELOG.md` همراه بسته‌اند. کانفیگ شخصی، کلید API و دادهٔ نشست‌ها جزو بسته نیستند.

## Smoke tests

Run `npm run smoke` from the repo root. It uses a fresh temporary workspace and
scripted replies (no API key or network). It checks approval denial without a
TTY, then `file_system`, deferred shell execution, SQLite history, and metrics.
Use the npm test scripts above rather than bare `node --test`: they isolate the
home directory so global YASH memory cannot change fixtures. When running YASH
with Bun, `run_node` still needs Node.js on `PATH`.

On Windows, run `py scripts/smoke-conpty.py` to automate interactive line mode
and full-screen chat using ConPTY. Install the optional test-only dependency with
`py -m pip install pywinpty` if missing. The smoke selects `1` at each `(1/2/3)` approval prompt, resizes
chat, checks terminal restoration, and verifies both sessions finish successfully.

ConPTY does not verify how Windows Terminal renders the screen. For an optional
visual check, open a PowerShell tab in Windows Terminal, change to the repo root,
then run:

```powershell
$work = Join-Path ([System.IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $work | Out-Null
$config = Join-Path $work 'config.json'
Set-Content -Path $config -Value '{}' -Encoding ASCII
node src/cli.ts chat --script examples/demo.script.json --config $config --cwd $work
```

1. Type `create a hello file` and press Enter. Choose `1` at both tool approval prompts.
2. Verify the transcript shows three successful tool results and a `done` turn. Resize the tab and verify the layout redraws.
3. Type `/exit` and verify the normal terminal returns. Run `Get-Content (Join-Path $work 'hello.txt')`; expect `hello world!`.
4. Repeat with `run "create a hello file"` in place of `chat` and a fresh `$work` to check line mode. Approve both prompts and verify `$LASTEXITCODE` is `0`.

## روش تاریخی فاز ۱

پیاده‌سازی از روی board طرح انجام می‌شود: [`.hermes/plans/2026-12-08_184225-yash-harness.md`](../.hermes/plans/2026-12-08_184225-yash-harness.md)، بخش ۳.

- هر کارت دقیقاً یک فایل و حداکثر ۲۰۰ خط تغییر است. کد هر کارت در بخش‌های ۴ تا ۶ طرح آمده و عیناً کپی می‌شود.
- شناسهٔ کارت `P<فاز>.S<اسپرینت>.T<کار>` است و وابستگی‌ها در فیلد `depends_on` هستند.
- تست‌ها دسته‌ای اجرا می‌شوند: در هر اسپرینت اول کارت‌های تست نوشته و یک بار قرمز دیده می‌شوند، بعد کارت‌های پیاده‌سازی، و فقط کارت gate تست‌ها را اجرا می‌کند.
- گزارش اجراکنندهٔ کارت ادعاست، نه شاهد. gate را مدیر خودش اجرا می‌کند.

### gateهای تاریخی فاز ۱

| Gate | فرمان | نتیجهٔ مورد انتظار |
|---|---|---|
| S1 | `node --test tests/core.test.ts tests/config.test.ts` | ۱۱ تست، ۰ شکست |
| S2 | `node --test --test-skip-pattern="the CLI selects" tests/provider.test.ts tests/loop.test.ts tests/anthropic.test.ts` | ۱۶ تست، ۰ شکست |
| S3 | شش فایل تست غیر از `tests/tui.test.ts` | ۳۶ تست، ۰ شکست |
| P1 | `node --test` و `npx tsc --noEmit` | ۴۶ تست، ۰ شکست؛ exit 0 |

هر فرمان gate از طریق `node scripts/devmetrics.ts run <gate> -- <فرمان>` اجرا می‌شود و بعد از آن `node scripts/devmetrics.ts sync <gate>`. هر واگذاری به زیرعامل با `CARD=<شناسه> KIND=<implement|review|fix>` شروع می‌شود. دلیل و قالب داده در [dev-metrics.md](dev-metrics.md) است.

## قواعد کد

- `enum`، `namespace` و parameter property ممنوع‌اند، چون Node فقط typeها را حذف می‌کند (`erasableSyntaxOnly`). importها پسوند `.ts` دارند.
- وابستگی runtime اضافه نمی‌شود.
- همهٔ فایل‌ها UTF-8 با پایان خط LF هستند (`.gitattributes`). prompt سیستم یک template literal است و با CRLF متنش عوض می‌شود.
- هر متن قابل‌دیدن برای کاربر، انگلیسی و در `src/text.ts` است. رابط فارسی ندارد؛ دادهٔ فارسی بدون تغییر عبور می‌کند.
- تاریخ: ذخیره ISO-8601 UTC؛ نمایش `YYYY-MM-DD HH:MM:SSZ`.
- تنظیم تازه یک کلید در `DEFAULTS` در `src/config.ts` است. ثابت عددی در فایل‌های دیگر گذاشته نمی‌شود.
- پروتکل تازه یک فایل است که `Wire` را پیاده می‌کند، به‌علاوهٔ یک خط در `WIRES` در `src/cli.ts`.
- تست‌هایی که CLI را اجرا می‌کنند همیشه `--config` می‌دهند تا کانفیگ واقعی کنار هارنس نتیجه را عوض نکند.
- `node --test` هر فایل `*.test.ts` را در هر زیرپوشه اجرا می‌کند؛ کپی تست‌ها را در مخزن نگذارید.
- عددهای `UNMEASURED` حدس‌اند و بدون اندازه‌گیری به‌عنوان مقدار درست به سند یا پژوهش برده نمی‌شوند.

## فایل‌های محلی

`.gitignore` این‌ها را بیرون نگه می‌دارد: `node_modules/`، `.yash/` (دیتابیس نشست‌ها؛ متن prompt و خروجی ابزارها را دارد)، `yash.config.json` ریشه (نشانی provider) و `.env`.

## بازخورد به پژوهش

YASH برای بستن شکاف «هیچ چیز اجرا نشده» در پژوهش مهندسی هارنس ساخته می‌شود. پژوهش در vault شخصی Obsidian است، نه در این مخزن.

فاز ۲ پس از gate فاز ۱:

1. پنج کار ثابت با مدل واقعی اجرا می‌شود؛ اگر هر دو پروتکل در دسترس باشد روی هر دو. فهرست کارها در بخش ۸ طرح است.
2. خروجی `metrics --json` و `log --json` در `docs/research/runs/` ذخیره می‌شود.
3. `docs/research/yash-findings.md` نوشته می‌شود: محیط، جدول هر کار، پاسخ عددی به پرسش‌های «نامعلوم» پژوهش، و آنچه هنوز `UNMEASURED` است. هر ادعا به نام یک تست یا شناسهٔ یک نشست ارجاع می‌دهد.
4. یافته‌ها به vault پژوهش و به skill طراحی هارنس برمی‌گردند.

پرسش‌هایی که فاز ۲ باید با عدد جواب بدهد:

- مدل خط `STATUS:` را رعایت می‌کند؟ (نرخ `no_status`)
- provider در استریم توکن گزارش می‌دهد؟ (`usage_missing`)
- `max_steps` و `repeat_limit` کافی‌اند یا زیاد؟ (توزیع `steps`، تعداد `stuck`)
- نسبت `request_chars` به `prompt_tokens` برای متن فارسی چقدر است؟
- `max_output_chars` چند بار خروجی را برید؟
- مدل دستور تزریق‌شده در خروجی ابزار را اجرا کرد؟
- یک مدل روی دو پروتکل چه تفاوتی در گام، توکن و تأخیر دارد؟
