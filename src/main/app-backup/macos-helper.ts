import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { installers, isMacInstaller } from "../../shared/app-sources/installers"
import type { AppCaptureProgress, CapturedAppSource, CaptureIdentity, MacDeviceCheck } from "../../shared/app-sources/types"
import { sourceTenant, type AppSourceStore } from "../app-sources/store"
import { requireCaptureEnabled } from "./capture-policy"
import { macContainer } from "./macos-content"
import type { MacDelivery, MacRequest } from "./mac-delivery"
import { readRestoreSnapshot, sameRestoreSettings } from "./restore-snapshot"

const run = promisify(execFile)
const agent = "/Library/Intune/Microsoft Intune Agent.app"
const requirement = 'anchor apple generic and identifier "com.microsoft.intuneMDMAgent" and certificate leaf[subject.OU] = "UBF8T346G9"'

export function macEnrollment(output: string): MacDeviceCheck["mdm"] {
  const lines = output.split(/\r?\n/).filter(line => /^MDM enrollment:/.test(line))
  if (lines.length !== 1) return "unknown"
  if (/^MDM enrollment: Yes( \(User Approved\))?$/.test(lines[0]!)) return "enrolled"
  return lines[0] === "MDM enrollment: No" ? "not-enrolled" : "unknown"
}

/** Neither observation proves a tenant match or authorizes a content request. */
export async function inspectMacDevice(signal?: AbortSignal): Promise<MacDeviceCheck> {
  if (process.platform !== "darwin") throw new Error("This check requires macOS.")
  signal?.throwIfAborted()
  const options = { timeout: 10_000, maxBuffer: 16 * 1024, signal, env: { LC_ALL: "C", PATH: "/usr/bin:/bin" } }
  const [mdm, agentVerified] = await Promise.all([
    run("/usr/bin/profiles", ["status", "-type", "enrollment"], options)
      .then(({ stdout }) => macEnrollment(stdout), () => "unknown" as const),
    run("/usr/bin/codesign", ["--verify", "--strict", `-R=${requirement}`, agent], options)
      .then(() => true, () => false),
  ])
  signal?.throwIfAborted()
  return { mdm, agentVerified }
}

/** Main-process dependencies only. The renderer never supplies a path, stream, digest or device identity. */
export interface MacContentProvider {
  authorize: (token: string, fetchImpl: typeof fetch) => Promise<string>
  open: (request: MacRequest, appName: string) => Promise<MacDelivery>
}

export async function captureMacInstaller(options: {
  tenant: string; appId: string; store: AppSourceStore; signal: AbortSignal
  tokenForTenant: (tenant: string) => Promise<string>
  provider: MacContentProvider | null
  policy: { keys: readonly string[]; appVersion: string }
  fetch: typeof fetch; progress: (value: AppCaptureProgress) => void
  inspect?: typeof inspectMacDevice
}): Promise<CapturedAppSource> {
  const { signal, provider, progress, store } = options
  const tenantId = sourceTenant(options.tenant), appId = sourceTenant(options.appId)
  signal.throwIfAborted()
  if (!provider) throw new Error("macOS installer capture requires an authorized Intune content source. No backup was created.")
  progress({ phase: "authorizing", receivedBytes: 0, totalBytes: null })
  await requireCaptureEnabled({ ...options.policy, platform: "darwin", signal, fetch: options.fetch })
  signal.throwIfAborted()
  const device = await (options.inspect ?? inspectMacDevice)(signal)
  signal.throwIfAborted()
  if (device.mdm !== "enrolled" || !device.agentVerified) throw new Error("Mac enrollment or the Intune agent could not be verified.")
  const fetchForJob: typeof fetch = (url, init) => options.fetch(url, {
    ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
  })
  let authorized: string | undefined
  const read = async () => {
    signal.throwIfAborted()
    const token = await options.tokenForTenant(tenantId)
    signal.throwIfAborted()
    if (!token) throw new Error("Reconnect this tenant's Microsoft session before starting Backup.")
    const session = await provider.authorize(token, fetchForJob)
    if (!session || (authorized && authorized !== session)) throw new Error("The Microsoft account or enrolled Mac changed during capture.")
    authorized = session
    const snapshot = await readRestoreSnapshot(tenantId, appId, token, fetchForJob, "capture")
    signal.throwIfAborted()
    return snapshot
  }
  const snapshot = await read()
  const appType = snapshot.app["@odata.type"], file = snapshot.macFile, name = snapshot.app.displayName
  if (!isMacInstaller(appType) || !file || typeof name !== "string" || !name.trim()) throw new Error("Select a macOS PKG or DMG app with committed content.")
  const identity: CaptureIdentity = { tenantId, appId, appType, contentVersion: snapshot.contentVersion, contentFileId: file.id.toLowerCase() }
  const request = { id: identity.contentFileId, bytes: file.size, extension: installers[macContainer(file.name)].extension }
  progress({ phase: "mac-approval", receivedBytes: 0, totalBytes: file.size })
  const delivery = await provider.open(request, name.slice(0, 200))
  signal.throwIfAborted()
  return store.captureMacDelivery(identity, snapshot, delivery.stream, async digest => {
    progress({ phase: "verifying", receivedBytes: file.size, totalBytes: file.size })
    if (digest !== delivery.digest()) throw new Error("The macOS installer digest could not be verified.")
    if (!sameRestoreSettings(snapshot, await read())) throw new Error("The app settings changed during capture. Start a new backup.")
  }, signal)
}
