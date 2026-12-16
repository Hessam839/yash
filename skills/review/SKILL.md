---
name: code-review
description: Review YASH changes for actionable regressions, security issues, and missing behavioral tests.
---

# YASH code review

1. Confirm which changes to review (working tree, commit range, or PR). Inspect the diff, new files in scope, and affected callers and tests. Review only; do not edit unless asked.
2. Look for wrong behavior, data loss, and broken trust boundaries before style issues. For YASH, check approval and cancellation paths, per-request capability visibility, secret handling in logs and tool output, and whether untrusted files, memory, or tool results can influence privileged actions. For CLI/TUI changes, check Windows behavior, keyboard interaction, and terminal cleanup where affected.
3. Check that tests assert observable behavior, not implementation details. Look for a regression check covering the triggering input and expected outcome, including a failure path when relevant. Mocked calls can verify interactions, not real provider or runtime compatibility. Use `npm test -- <test-file>` for focused checks so the isolated-home preload runs; use `npm run typecheck` for TypeScript changes. Report checks not run and why.
4. Report actionable findings first, highest severity first. Give `path:line`, the triggering condition, and its impact. Separate verified behavior from assumptions. Skip style nits without a concrete cost. If no actionable findings, say so and list any verification gaps.
