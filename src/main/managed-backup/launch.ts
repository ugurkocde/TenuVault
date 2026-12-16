import { execFileSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import type { App } from "electron"
import { isGuid } from "../../shared/security"
import { serveWorker } from "./worker"

export function workerTenant(argv: readonly string[]) {
  const tenant = argv[2]
  if (argv.length !== 3 || argv[1] !== "--managed-worker" || !isGuid(tenant) || tenant !== tenant.toLowerCase()) {
    throw new Error("Invalid service arguments")
  }
  return tenant
}

export async function launchWorker(app: App, publicKeys: readonly string[]) {
  if (process.platform !== "win32" || !app.isPackaged) throw new Error("Windows installation required")
  // Reserve stdout for the native host before initializing Electron services.
  console.log = console.info = console.warn = console.error = () => undefined
  const tenant = workerTenant(process.argv)
  // The packaged helper inherits this process token and checks its user SID, not group membership.
  const root = execFileSync(join(process.resourcesPath, "managed", "TenuVault.Service.exe"), ["identity", tenant],
    { encoding: "utf8", windowsHide: true, timeout: 5000 }).trim()
  if (!isAbsolute(root)) throw new Error("Service identity required")
  app.disableHardwareAcceleration()
  const profile = join(root, "Profile")
  const logs = join(root, "Logs")
  mkdirSync(profile, { recursive: true })
  mkdirSync(logs, { recursive: true })
  app.setPath("userData", profile)
  app.setPath("sessionData", profile)
  app.setAppLogsPath(logs)
  await app.whenReady()
  await serveWorker(tenant, root, app.getVersion(), publicKeys, process.stdin, process.stdout)
}
