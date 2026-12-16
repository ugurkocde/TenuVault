import { startup } from "./startup"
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
  let tenant: string
  try { tenant = workerTenant(process.argv) }
  catch (error) { startup.early("invalid arguments"); throw error }
  startup.early("identity check")
  let root: string
  try {
    // The packaged helper inherits this process token and checks its user SID, not group membership.
    root = execFileSync(join(process.resourcesPath, "managed", "TenuVault.Service.exe"), ["identity", tenant],
      { encoding: "utf8", windowsHide: true, timeout: 20000 }).trim()
    if (!isAbsolute(root)) throw new Error("Service identity required")
  } catch (error) {
    const failure = error as { status?: number; code?: string }
    startup.early(failure.status === 4 ? "identity refused" : failure.code === "ETIMEDOUT" ? "identity timeout" : "identity failed")
    throw error
  }
  try {
    const logs = join(root, "Logs")
    startup.verified(logs)
    app.disableHardwareAcceleration()
    for (const flag of ["disable-gpu", "disable-gpu-compositing", "noerrdialogs"]) app.commandLine.appendSwitch(flag)
    const profile = join(root, "Profile")
    const dumps = join(profile, "CrashDumps")
    mkdirSync(dumps, { recursive: true })
    app.setPath("userData", profile)
    app.setPath("sessionData", profile)
    app.setPath("crashDumps", dumps)
    app.setAppLogsPath(logs)
    startup.mark("paths set")
    startup.mark("waiting for whenReady")
    await app.whenReady()
    startup.mark("whenReady")
    await serveWorker(tenant, root, app.getVersion(), publicKeys, process.stdin, process.stdout, startup.mark)
  } catch (error) {
    startup.failed(error)
    throw error
  }
}
