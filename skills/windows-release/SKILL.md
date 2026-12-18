---
name: windows-release
description: Build and verify the YASH Windows installer (Inno Setup) without committing artifacts.
---

# Windows release

1. Confirm `package.json` `version` and `CHANGELOG.md` match the intended release. Run `npm test`, `npm run test:bun`, and `npm run typecheck` first.
2. Prepare a Node runtime directory with `node.exe` and `LICENSE` side by side. The local Node install has no `LICENSE`: copy `node.exe` to a temp dir and fetch `LICENSE` from `nodejs/node` at the tag matching `node.exe --version`.
3. `ISCC.exe` is not on PATH. Default: `%LOCALAPPDATA%\Programs\Inno Setup 6\ISCC.exe`.
4. Build: `node scripts/build-windows.ts "<ISCC.exe>" "<node-runtime-dir>"`. Output: `dist/YASH-<version>-windows-x64-setup.exe`.
5. Verify with `scripts/smoke-installer-path.ps1`. ProductVersion in Windows metadata is space-padded: `.Trim()` before comparing to the release version.
6. `dist/` is gitignored. Never commit installers. No automatic commits.
7. New files the installer must ship (skills, docs, examples) need an entry in the copy lists in `scripts/build-windows.ts`.
