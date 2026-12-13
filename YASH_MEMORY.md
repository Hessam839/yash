# YASH project memory

- On Windows, `run_shell` uses `cmd.exe`, but `find` can resolve to Git for Windows' Unix `find` through `PATH`. In live research, Windows-style `find` flags triggered a drive scan and timeout. Use PowerShell or Node.js for line counts. See `docs/research/yash-findings.md`.
- Anchor TUI sidebar with absolute cursor positioning; legacy Windows conhost can count Unicode joiners and combining marks as cells, so chat padding alone shifts the divider.
- Persist confirmed TUI theme in workspace SQLite preferences, not session events or config; previews never write, and unknown saved themes fall back to Classic.
- Run Node tests with a temporary USERPROFILE/HOME when global YASH memory exists; injected notes change request fixtures and context-budget assertions.
