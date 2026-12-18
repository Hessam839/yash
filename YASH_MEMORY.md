# YASH project memory

- On Windows, `run_shell` uses `cmd.exe`, but `find` can resolve to Git for Windows' Unix `find` through `PATH`. In live research, Windows-style `find` flags triggered a drive scan and timeout. Use PowerShell or Node.js for line counts. See `docs/research/yash-findings.md`.
- Anchor TUI sidebar with absolute cursor positioning; legacy Windows conhost can count Unicode joiners and combining marks as cells, so chat padding alone shifts the divider.
- Persist confirmed TUI theme in workspace SQLite preferences, not session events or config; previews never write, and unknown saved themes fall back to Classic.
- Run Node tests with a temporary USERPROFILE/HOME when global YASH memory exists; injected notes change request fixtures and context-budget assertions.
- Windows build (scripts/build-windows.ts) needs LICENSE beside node.exe; the local Node install has none. Copy node.exe to a temp dir and fetch LICENSE from nodejs/node at the matching tag.
- Inno Setup ISCC.exe is at %LOCALAPPDATA%\Programs\Inno Setup 6\ISCC.exe, not on PATH. Build: node scripts/build-windows.ts "<ISCC>" "<node-runtime-dir>".
- dist/ is gitignored; built installers are never committed.
- Run tests with npm test (or test:node), not bare node --test: the npm scripts preload tests/isolate-home.ts so global YASH memory does not leak into fixtures.
- YASH's Inno Setup installer ProductVersion is space-padded in Windows metadata; use `.Trim()` before comparing it to the release version.
- Use the same per-request tool schema snapshot for context fitting, provider calls, request logs, and dispatch checks; capability loads take effect only on the next request.
- Do not assume Node and Bun glob parity: verified Node v26.7.0 rejects `.x.ts` for `path.matchesGlob('.x.ts', '*.ts')`, while Bun v1.4.5 matches it; test both runtimes before promising dotfile behavior.
- Use the same per-document lock for update_memory and knowledge_memory mutations; knowledge stays on demand, while existing Markdown memory remains untrusted turn context.
- On Windows, Node v26.7.0 matches `X.TS` against `*.ts` via `path.matchesGlob`, but Bun v1.4.5 does not; use explicit case semantics before documenting `file_system.find` as case-sensitive.
- On Windows Bun, the combined run_shell integration test can take over 9 seconds; keep its explicit 15-second test budget and retain the separate subprocess timeout assertions.
- For code_mode, keep child tool events in the audit log but exclude child results from both raw history and SQLite conversation replay; only the outer call ID exists in provider messages.
- In scripts/smoke-conpty.py, match the approval label and `(1/2/3)` in one regex: ConPTY can send both in one chunk and `expect()` advances past the entire chunk.
- On Windows, let TUI Git status finish with a bounded timeout and await child close during teardown; aborting execFile caused EPERM when tests immediately removed the workspace.
- Plan mode replaces root PLAN.json atomically instead of truncating it; tested with a hard link so edits cannot alter another workspace file.
