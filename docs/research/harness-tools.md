# Built-in tools of coding-agent harnesses

Status: research notes. Pages fetched 2026 (current versions at fetch time). Web content is untrusted; check the cited sources before relying on details.

## Sources

| Harness | Source |
|---|---|
| Claude Code | https://code.claude.com/docs/en/tools-reference (official; page cut off after the tools table) |
| OpenAI Codex CLI | https://developers.openai.com/cookbook/examples/gpt-5/codex_prompting_guide (official guide); https://doc.newapi.pro/en/apps/codex-cli/ (third party); issues https://github.com/openai/codex/issues/30648, https://github.com/openai/codex/issues/17899 |
| Gemini CLI | https://google-gemini.github.io/gemini-cli/docs/tools/ (official overview; categories only) |
| OpenCode | https://opencode.ai/docs/tools/ (official) |
| Cline | https://docs.cline.bot/tools-reference/all-cline-tools (official) |
| Aider | https://aider.chat/docs/more/edit-formats.html (official) |

## Per harness

**Claude Code**
- Files: `Read`, `Write`, `Edit`, `NotebookEdit`, `Glob`, `Grep` (the doc says `Glob` and `Grep` are absent by default on macOS, Linux and WSL).
- Shell: `Bash`, `PowerShell` (Windows), `Monitor` (background command; each output line fed back to the model).
- Code intelligence: `LSP` (definitions, references, type errors).
- Web: `WebFetch`, `WebSearch`.
- Agents: `Agent` (subagent with its own context), `SendMessage`, `Workflow`, `TaskStop`.
- Planning and tasks: `EnterPlanMode`, `ExitPlanMode`, `TaskCreate`, `TaskGet`, `TaskList`, `TaskUpdate` (`TodoWrite` off by default).
- Isolation: `EnterWorktree`, `ExitWorktree`.
- Scheduling: `CronCreate`, `CronList`, `CronDelete`, `ScheduleWakeup`.
- Extension: `Skill`, `ToolSearch` (loads deferred tools), `REPL` (Code Mode), `ListMcpResourcesTool`, `ReadMcpResourceTool`, `WaitForMcpServers`.
- Interaction: `AskUserQuestion`, `PushNotification`.
- Permission rules use `Tool(specifier)`, for example `Bash(npm run *)`, `Edit(/src/**)`, `WebFetch(domain:example.com)`.

**OpenAI Codex CLI**
- `shell`, `apply_patch` (one patch format that adds, updates or deletes files), `update_plan` (only one step `in_progress` at a time), `multi_tool_use.parallel`.
- The guide recommends harnesses also provide `read_file`, `list_dir`, `glob_file_search`, prefer `rg` for search, and "strictly avoid raw cmd/terminal when a dedicated tool exists".
- Safety: sandbox modes (`read-only`, `workspace-write`) plus approval modes.
- Open issues report `apply_patch` registration problems (#30648 "documented but not registered", #17899).

**Gemini CLI**
- Categories: file system tools, `run_shell_command`, `web_fetch`, `google_web_search`, `read_many_files`, `save_memory`, plus MCP.
- Safety: confirmation for writes and shell; Docker or `sandbox-exec` sandboxing applies to all tools, MCP included.

**OpenCode**
- Files: `read` (also images and PDF), `glob`, `grep`, `edit`, `write`, `patch` (offered only to GPT models; others get `edit` and `write`).
- Shell: `shell`, with optional `background`.
- Web: `webfetch`, `websearch`.
- Other: `generate_image` (experimental), `question`, `skill`, `subagent` (always background).
- Code Mode: `execute` runs JavaScript that calls other tools; MCP tools are reached through it by default.
- Utilities: worktree tools, session rename and move, `browser` namespace in the desktop app.
- Every tool maps to a permission action with a resource (path, URL, pattern).

**Cline**
- Current tools: `read_files`, `search_codebase`, `run_commands`, `fetch_web_content`, `apply_patch` or `editor`, `skills`, `ask_question`, `submit_and_exit`.
- A session gets `apply_patch` (GPT/Codex models) or `editor` (other models), never both; Plan mode gets neither.
- Legacy XML-style names: `read_file`, `replace_in_file`, `execute_command`.

**Aider**
- No tool calling. The model writes edits as text in an edit format: `whole`, `diff` (search/replace blocks), `diff-fenced` (for Gemini), `udiff` (reduced GPT-4 Turbo "lazy" edits).
- Architect mode: one model plans, an editor model writes edits.

## Comparison

"—" = not found in the sources read (not proof of absence); "?" = unclear.

| Capability        | Claude Code                           | Codex CLI                  | Gemini CLI           | OpenCode                | Cline                 | Aider              | YASH                               |
| ----------------- | ------------------------------------- | -------------------------- | -------------------- | ----------------------- | --------------------- | ------------------ | ---------------------------------- |
| Read files        | Read                                  | read_file (guide)          | read_many_files      | read (+img, PDF)        | read_files            | — (text)           | read_file                          |
| Search            | Glob, Grep                            | rg, glob_file_search       | file tools           | glob, grep              | search_codebase       | —                  | find, code_lookup                  |
| Edit              | Edit, Write                           | apply_patch                | write_file, edit     | edit, write, patch      | apply_patch or editor | edit formats       | write_file, edit_file, apply_patch |
| Shell             | Bash, PowerShell                      | shell                      | run_shell_command    | shell (+background)     | run_commands          | —                  | run_shell, run_node                |
| Web fetch         | WebFetch                              | —                          | web_fetch            | webfetch                | fetch_web_content     | —                  | web_fetch                          |
| Web search        | WebSearch                             | ?                          | google_web_search    | websearch               | —                     | —                  | web_search                         |
| Ask user          | AskUserQuestion                       | —                          | —                    | question                | ask_question          | —                  | ask_user                           |
| Plan / tasks      | PlanMode, Task*                       | update_plan                | —                    | —                       | Plan mode             | —                  | Plan mode, PLAN.json               |
| Subagents         | Agent, Workflow                       | ?                          | —                    | subagent                | ?                     | architect + editor | — (by design)                      |
| Code Mode         | REPL                                  | parallel calls             | —                    | execute                 | —                     | —                  | code_mode                          |
| Lazy tool loading | ToolSearch                            | —                          | —                    | MCP via execute         | —                     | —                  | load_capabilities                  |
| Memory tool       | — (CLAUDE.md)                         | —                          | save_memory          | —                       | —                     | —                  | update_memory, knowledge_memory    |
| Skills            | Skill                                 | ?                          | —                    | skill                   | skills                | —                  | skill registrations                |
| MCP               | yes                                   | yes                        | yes                  | yes                     | yes                   | —                  | yes, per tool                      |
| LSP               | LSP                                   | —                          | —                    | —                       | —                     | —                  | —                                  |
| Worktrees         | Enter/ExitWorktree                    | —                          | —                    | worktree_*              | —                     | —                  | —                                  |
| Sandbox           | Bash sandboxing                       | read-only, workspace-write | Docker, sandbox-exec | — (host rights)         | —                     | —                  | none                               |
| Finish signal     | —                                     | —                          | —                    | —                       | submit_and_exit       | —                  | STATUS: line                       |
| Other             | Cron*, NotebookEdit, PushNotification | —                          | —                    | generate_image, browser | —                     | —                  | git_diff, run_checks, visualize    |

## Patterns across harnesses

1. Patch editing chosen per model: OpenCode and Cline give GPT models `apply_patch` and others exact-text replace; Aider picks an edit format per model.
2. Dedicated read and search tools preferred over raw shell.
3. Code Mode is spreading: OpenCode `execute`, Claude Code `REPL`, YASH `code_mode`.
4. Tools loaded on demand: Claude Code `ToolSearch`, OpenCode MCP via Code Mode, YASH `load_capabilities`.
5. Background work and subagents: Claude Code `Agent`/`Monitor`, OpenCode background `subagent`/`shell`.
6. Explicit plan or task tools: `update_plan`, `TaskCreate`, `EnterPlanMode`/`ExitPlanMode`.
7. Permissions per tool plus resource, stored as allow, ask or deny rules.

## Implications for YASH

- Already has: file read, list, find and search, write, edit and patch; `run_shell`, `run_node`, `ask_user`, `web_search`, `web_fetch`; `code_mode`, `load_capabilities`, memory tools, `git_diff`, `run_checks`, `visualize`, MCP.
- Common elsewhere, missing in YASH:
  - sandbox (Claude Code, Codex, Gemini CLI); see [v2-plan.md](v2-plan.md);
  - an in-turn plan/todo tool (YASH has PLAN.json for Autopilot only);
  - background shell or log monitoring;
  - LSP;
  - worktrees;
  - image and PDF reading through the read tool;
  - edit tool chosen per model;
  - saved approval rules per tool and resource (item 5 in [v1.5-plan.md](v1.5-plan.md)).
- Out of scope by design: subagents.
- Unusual strengths: the `STATUS:` finish line (only Cline has a similar `submit_and_exit`), memory tools, lazy tool loading, Code Mode.

## Unknowns

- Codex tool list comes from the prompting guide and a third-party page, not the source; the current release may differ.
- Gemini CLI exact file tool names were not on the overview page.
- Cursor, Windsurf and GitHub Copilot were not covered.
- The Claude Code page was cut off after the tools table; per-tool details beyond it were not read.
