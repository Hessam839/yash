# YASH 2.0 — deferred major-version items

Status: proposal, not started. Non-breaking work moved to [v1.5-plan.md](v1.5-plan.md); this file keeps only changes that break compatibility or change defaults.

## Keep

- Append-only `events` table as the single source of truth.
- Explicit `STATUS:` line: 10/10 live runs complied ([findings](yash-findings.md) §3).
- No npm runtime dependencies; two provider wires.
- No compaction: 31-step runs peaked at about 5.2k prompt tokens; decision D-07 stands.

## Major-only changes

| # | Change | Why major | Evidence |
|---|---|---|---|
| 1 | OS sandbox on by default for `run_shell` / `run_node` (bubblewrap, `sandbox-exec`, restricted token or AppContainer) | Commands that work today may fail | `src/tools.ts:78`, `:113`, `:511`; Autopilot runs with user rights |
| 2 | `config_version: 3`: `mcp_server` replaces per-tool `mcp`, with auto-migration | Config format change | 1.5 `mcp_server` proves the shape first |
| 3 | MCP OAuth for servers without API keys | New trust flow and token storage | TinyFish and others default to browser OAuth |
| 4 | Optional separate reviewer model for verification | New config profile semantics | `src/loop.ts:39` |

Precondition for 1: the 1.5 Windows sandbox spike.

## Not doing

Subagents or multiple agents, a plugin system, a web UI, vector memory, LSP.

## Unknowns

- Windows sandboxing without native code (1.5 spike).
- Context-estimate accuracy near the context limit (findings §6).
- V1 behavior on Linux and macOS (1.5 CI).
