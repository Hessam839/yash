# Windows: restricted `run_shell` without native code (1.5 spike)

Status: spike finished, no code shipped. Machine: Windows 10 22H2 (build 19045.6456), user in the local Administrators group running a UAC-filtered medium-integrity token, Windows PowerShell 5.1, Node v26.7.0 in `D:\Program Files\nodejs`. All probes ran in `%TEMP%\yrs` and were deleted afterwards; the AppContainer profile was removed.

## Question

Can YASH start `run_shell` (and `run_node`) children with fewer rights than the user, so that an approved command cannot write outside the workspace, using only what ships with Windows and Node (no native addon, no compiled helper in the installer)?

## Answer

**Partial.** Two working routes exist without shipping native code. (1) A low-integrity child: copying `cmd.exe` and labelling the copy with `icacls /setintegritylevel low` makes it, and every child it starts (node, git, curl), run at Low integrity; writes outside low-labelled folders are denied, but reads and network are not restricted. (2) An AppContainer child, started through C# compiled at run time by `powershell.exe` (`Add-Type` P/Invoke, about 0.4 s to compile): reads, writes and network are all denied except what is granted to the container SID, so it is a real boundary, but common tools (Node in a non-default folder, npm caches, Git config) break until each is granted. `runas /trustlevel` gives no useful restriction. Neither working route is a drop-in default for 1.x.

## Evidence

| # | What | Command (shortened) | Observed |
|---|---|---|---|
| 1 | Baseline token | `whoami /groups` | `Medium Mandatory Level`; Administrators present (UAC-filtered). |
| 2 | `runas` Basic User | `runas /trustlevel:0x20000 "cmd /c whoami /groups > …"` | Administrators and the local-admin group become *deny only*; label stays **Medium**. |
| 3 | `runas` write probe | same, `echo pwn > %USERPROFILE%\probe.txt` | **Written.** Same user SID, so every user-owned file stays writable. `runas` also runs detached: no stdout pipe, no exit code (`%ERRORLEVEL%` 0 is runas, not the child). |
| 4 | Low-labelled exe | `copy cmd.exe lowcmd.exe` + `icacls lowcmd.exe /setintegritylevel low`, then `lowcmd.exe /c whoami /groups` | `Low Mandatory Level`. No elevation, no prompt. |
| 5 | Low: writes | write to `%USERPROFILE%` and to `%TEMP%` | Both **Access is denied**. |
| 6 | Low: labelled workspace | `icacls ws /setintegritylevel (OI)(CI)low`, then write `ws\a.txt`, `mkdir ws\sub`, `ws\sub\b.txt` | All succeed; new items inherit the Low label. |
| 7 | Low: reads and tools | `type medium.txt`, `node -e …`, `curl https://example.com`, `git init`, `npm init -y`, `npm cache verify` | Medium file **readable** (no read-up rule by default); Node runs; network **HTTP 200**; `git init` and `npm init` OK in the workspace; `npm cache verify` **fails** (cache is in medium `%LOCALAPPDATA%`). Writing into this repository (not labelled) was denied. |
| 8 | AppContainer via `Add-Type` | C#: `CreateAppContainerProfile`, `InitializeProcThreadAttributeList`, `UpdateProcThreadAttribute(0x20009, SECURITY_CAPABILITIES)`, `CreateProcess(EXTENDED_STARTUPINFO_PRESENT)`; workspace granted with `icacls ws /grant *<container SID>:(OI)(CI)M` | Compile 435 ms. Child label `Low`. Write in granted folder **OK**; write to `%TEMP%` **denied**; reading an ungranted medium file **denied**; `curl` returns `000` (no `internetClient` capability, so **no network**); `node` **not found** (`D:\Program Files\nodejs\node.exe` has no `ALL APPLICATION PACKAGES` ACE, while `System32\cmd.exe` has `(RX)`). |
| 9 | Job objects | not tried | Out of scope for isolation: a job limits process count, memory and lifetime (kill-on-close for process trees), not file or network access. Still worth adding for `run_shell` timeouts, independent of a sandbox. |

## Limits

- **Low integrity is a write fence only.** Reads anywhere the user can read (SSH keys, browser profiles, `%USERPROFILE%\.yash\secrets.json` ciphertext) and outbound network stay open, so exfiltration is not prevented.
- **Low labelling changes the workspace on disk.** The `(OI)(CI)low` label persists after YASH exits and lets any other Low process (browser renderers, other sandboxes) write into the workspace. It needs NTFS; FAT/exFAT and some network shares cannot hold labels (the G: workspace volume was not checked).
- **Tool breakage.** Under Low, anything writing to medium locations fails: npm/yarn/pip caches, `%TEMP%`, Git global config, editors. A Low `TEMP` (for example `%LOCALAPPDATA%Low`) fixes some, not all.
- **AppContainer breaks more.** Every runtime outside `System32` (Node, Git for Windows, Python) needs an ACL grant for the container SID or `ALL APPLICATION PACKAGES`, which for `Program Files` needs administrator rights. Network needs explicit capabilities (`internetClient`, `privateNetworkClientServer`), and loopback to local services is blocked by default.
- **`Add-Type` is still native code, compiled per run.** It avoids shipping a binary but depends on Windows PowerShell 5.1 and .NET Framework being present, costs ~0.4 s plus a PowerShell start per launch, may be blocked by Constrained Language Mode, AppLocker or WDAC, and is often flagged by endpoint security as a P/Invoke-from-script pattern.
- **Piping.** The AppContainer helper would have to own the child's stdin/stdout/stderr and timeout, replacing Node's `spawn` streaming in `run_shell`; the spike only redirected to a file.
- One machine, one Windows build, one admin account; standard users, Windows 11, and enterprise policies are untested.

## Recommendation

For [v2-plan.md](v2-plan.md) item 1 (OS sandbox on by default):

1. Do not use `runas /trustlevel`; it gives no isolation.
2. If v2 needs a Windows sandbox, use **AppContainer** (route 2), not Low integrity: it is the only route here that also fences reads and network. Ship it as a small signed helper executable in the installer rather than `Add-Type` per call, to avoid the PowerShell dependency, start-up cost and security-product friction. Grant the workspace, a private `TEMP`, and the configured runtimes to a per-workspace container SID, and offer opt-in network capabilities.
3. Keep it opt-in first (a `sandbox` config key), measure breakage with the [benchmark](../../scripts/research/bench.ts) tasks, then decide whether default-on is acceptable for 2.0.
4. Independently of sandboxing, wrap `run_shell` children in a Job Object with kill-on-close so timeouts end the whole process tree.
