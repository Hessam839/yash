# YASH project memory

- On Windows, `run_shell` uses `cmd.exe`, but `find` can resolve to Git for Windows' Unix `find` through `PATH`. In live research, Windows-style `find` flags triggered a drive scan and timeout. Use PowerShell or Node.js for line counts. See `docs/research/yash-findings.md`.
- Anchor TUI sidebar with absolute cursor positioning; legacy Windows conhost can count Unicode joiners and combining marks as cells, so chat padding alone shifts the divider.
- Persist confirmed TUI theme in workspace SQLite preferences, not session events or config; previews never write, and unknown saved themes fall back to Classic.
- Run Node tests with a temporary USERPROFILE/HOME when global YASH memory exists; injected notes change request fixtures and context-budget assertions.
- Windows build (scripts/build-windows.ts) needs LICENSE beside node.exe; the local Node install has none. Copy node.exe to a temp dir and fetch LICENSE from nodejs/node at the matching tag.
- Inno Setup ISCC.exe is at %LOCALAPPDATA%\Programs\Inno Setup 6\ISCC.exe, not on PATH. Build: node scripts/build-windows.ts "<ISCC>" "<node-runtime-dir>".
- dist/ is gitignored; built installers are never committed.
- Run tests with npm test (or test:node), not bare node --test: the npm scripts preload tests/isolate-home.ts so global YASH memory does not leak into fixtures.
