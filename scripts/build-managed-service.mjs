import { managedHandshake } from "../src/shared/managed-backup.ts"
import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { resolve, join } from "node:path"

const root = resolve(import.meta.dirname, "..")
const dir = process.argv[2] ? resolve(process.argv[2]) : join(root, "out/helper/managed")
const source = join(root, "native/managed-backup")
mkdirSync(dir, { recursive: true })
if (process.platform === "win32") {
  const compiler = join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe")
  const version = process.argv[3] ?? JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version
  const buildInfo = join(dir, "BuildInfo.cs")
  writeFileSync(buildInfo, `static class BuildInfo { public const string Handshake = ${JSON.stringify(managedHandshake(version))}; }`)
  try {
    execFileSync(compiler, ["/nologo", "/target:exe", "/platform:anycpu", "/optimize+", "/r:System.Web.Extensions.dll", "/r:System.Management.dll", "/r:System.ServiceProcess.dll", "/r:System.Security.dll", "/out:" + join(dir, "TenuVault.Service.exe"), join(source, "Service.cs"), buildInfo], { stdio: "inherit" })
  } finally { rmSync(buildInfo, { force: true }) }
}
cpSync(join(source, "Install-TenuVaultService.ps1"), join(dir, "Install-TenuVaultService.ps1"))
