---
name: windows-tui-smoke
description: Verify YASH line and TUI modes in a real Windows ConPTY and debug Windows terminal regressions.
---

# Windows TUI smoke

1. Run `py scripts/smoke-conpty.py` (needs `pywinpty`). It drives `examples/demo.script.json` in line and TUI mode, resizes, exits, and asserts events. Also run `npm run smoke` and `npm run smoke:bun`.
2. ConPTY may send several prompts in one chunk and `expect()` advances past the whole chunk: match related text (approval label and `(1/2/3)`) in one regex.
3. ConPTY rewrites screen-switch escapes; assert the restored cursor, not the original sequence.
4. Legacy conhost can count Unicode joiners and combining marks as cells. Anchor the sidebar with absolute cursor positioning, not padding.
5. Teardown: let TUI Git status finish under a bounded timeout and await child close. Aborting `execFile` causes EPERM when tests remove the workspace.
6. User-visible text stays English in `src/text.ts`; Persian data passes through unchanged (`spikes/001-tui-bidi/README.md`).
