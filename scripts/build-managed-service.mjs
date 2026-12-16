import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync } from "node:fs"
import { resolve, join } from "node:path"
import { buildSync } from "esbuild"

const root = resolve(import.meta.dirname, "..")
const dir = process.argv[2] ? resolve(process.argv[2]) : join(root, "out/helper/managed")
const source = join(root, "native/managed-backup")
mkdirSync(dir, { recursive: true })
if (process.platform === "win32") {
  const compiler = join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe")
  execFileSync(compiler, ["/nologo", "/target:exe", "/platform:anycpu", "/optimize+", "/r:System.Management.dll", "/r:System.ServiceProcess.dll", "/r:System.Security.dll", "/out:" + join(dir, "TenuVault.Service.exe"), join(source, "Service.cs")], { stdio: "inherit" })
}
cpSync(join(source, "Install-TenuVaultService.ps1"), join(dir, "Install-TenuVaultService.ps1"))
buildSync({
  entryPoints: [join(root, "src/main/managed-backup/worker.ts")],
  platform: "node", target: "node24", format: "cjs", bundle: true, minifySyntax: true, outfile: join(dir, "worker.cjs"),
  define: {
    __TENUVAULT_LICENSE_KEYS_JSON__: JSON.stringify(process.env.TV_SERVICE_PUBLIC_KEYS ?? "[]"),
    __TV_LAB_EXPANDED_ENTRA__: "false", __TV_LAB_PRIVILEGED_RESTORE__: "false", __TV_LAB_BUILD__: "false",
  },
})
