import { startup } from "./startup"
import { execFileSync } from "node:child_process"
import { once } from "node:events"
import { mkdirSync } from "node:fs"
import { connect } from "node:net"
import { isAbsolute, join } from "node:path"
import type { App } from "electron"
import { isGuid } from "../../shared/security"
import { serveWorker } from "./worker"

export function workerArguments(argv: readonly string[]) {
  const [, mode, tenant, nonce] = argv
  if (argv.length !== 4 || mode !== "--managed-worker" || !isGuid(tenant) || tenant !== tenant.toLowerCase() ||
      !nonce || !/^[0-9a-f]{32}$/.test(nonce)) {
    throw new Error("Invalid service arguments")
  }
  // Accept only the nonce. The worker always constructs a local pipe for its own tenant.
  return { tenant, path: "\\\\.\\pipe\\TenuVaultWorker-" + tenant + "-" + nonce }
}

export async function launchWorker(app: App, publicKeys: readonly string[]) {
  if (process.platform !== "win32" || !app.isPackaged) throw new Error("Windows installation required")
  let args: ReturnType<typeof workerArguments>
  try { args = workerArguments(process.argv) }
  catch (error) { startup.early("invalid arguments"); throw error }
  const { tenant, path } = args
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
  startup.mark("connecting to worker pipe")
  const pipe = connect({ path })
  try {
    await once(pipe, "connect")
    startup.mark("worker pipe connected")
    await serveWorker(tenant, root, app.getVersion(), publicKeys, pipe, startup.mark)
  } finally { pipe.destroy() }
}
