import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

if (process.platform !== "win32") throw new Error("Windows release builds require win32");
const [isccArg, nodeDirArg] = process.argv.slice(2);
if (!isccArg || !nodeDirArg) throw new Error("Usage: node scripts/build-windows.ts <ISCC.exe> <node-runtime-dir>");
const root = resolve(import.meta.dirname, "..");
const iscc = resolve(isccArg);
const nodeDir = resolve(nodeDirArg);
const nodeExe = join(nodeDir, "node.exe");
const nodeLicense = join(nodeDir, "LICENSE");
await stat(nodeExe);
await stat(nodeLicense);
const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
if (typeof pkg.version !== "string") throw new Error("package.json has no version");
const hermesHome = process.env.HERMES_HOME;
const scratch = hermesHome ? join(hermesHome, "cache", "scratch") : tmpdir();
await mkdir(scratch, { recursive: true });
const temp = await mkdtemp(join(scratch, "yash-windows-"));
try {
  const payload = join(temp, "payload");
  const compiled = join(temp, "compiled");
  const source = join(payload, "src");
  await mkdir(source, { recursive: true });
  const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
  const compile = spawnSync(process.execPath, [tsc, "--noEmit", "false", "--allowImportingTsExtensions", "false", "--rewriteRelativeImportExtensions", "true", "--outDir", compiled], { cwd: root, encoding: "utf8" });
  if (compile.status !== 0) throw new Error(`TypeScript compilation failed:\n${compile.stdout}\n${compile.stderr}`);
  await cp(join(compiled, "src"), source, { recursive: true });
  await cp(nodeExe, join(payload, "node.exe"));
  await cp(nodeLicense, join(payload, "NODE-LICENSE.txt"));
  for (const file of ["README.md", "CHANGELOG.md"]) await cp(join(root, file), join(payload, file));
  for (const skill of ["code_mode", "review"]) await cp(join(root, "skills", skill, "SKILL.md"), join(payload, "skills", skill, "SKILL.md"));
  for (const file of ["demo.script.json"]) await cp(join(root, "examples", file), join(payload, "examples", file));
  for (const file of ["architecture.md", "dev-metrics.md", "development.md", "reference.md"]) await cp(join(root, "docs", file), join(payload, "docs", file));
  await cp(join(root, "docs", "research", "yash-findings.md"), join(payload, "docs", "research", "yash-findings.md"));
  // Full starter config from DEFAULTS, so every key is visible and stays in sync; the installer never overwrites an existing one.
  const { DEFAULTS } = await import("../src/config.ts");
  await writeFile(join(payload, "yash.config.json"), JSON.stringify(DEFAULTS, null, 2) + String.fromCharCode(10), "utf8");
  await writeFile(join(payload, "package.json"), JSON.stringify({ type: "module", version: pkg.version }, null, 2) + String.fromCharCode(10), "utf8");
  await writeFile(join(payload, "yash.cmd"), '@"%~dp0node.exe" "%~dp0src\\cli.js" %*\r\n', "utf8");
  const outDir = join(root, "dist");
  await mkdir(outDir, { recursive: true });
  const output = join(outDir, `YASH-${pkg.version}-windows-x64-setup.exe`);
  const args = [`/DAppVersion=${pkg.version}`, `/DPayloadDir=${payload}`, `/O${outDir}`, join(root, "installer", "yash.iss")];
  const result = spawnSync(iscc, args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`Inno Setup compilation failed (status ${result.status}):\n${result.stdout}\n${result.stderr}`);
  await stat(output);
} finally {
  await rm(temp, { recursive: true, force: true });
}
