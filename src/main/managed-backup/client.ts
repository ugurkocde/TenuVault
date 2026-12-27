import type { ServiceUse } from "../../shared/audit-coverage"
import type { RecoveryPage } from "./copies"
import { execFile } from "node:child_process"
import type { KeyValueStore } from "../storage/secure-store"
import { compatibleService, SERVICE_BUSY, type ManagedAction, type ManagedStatus } from "../../shared/managed-backup"
import { isGuid } from "../../shared/security"

export async function managedRequest(executable: string, tenant: string, request: ManagedAction, token: string | null) {
  if (!isGuid(tenant)) throw new Error("Connect this tenant first.")
  // Only the signed helper authenticates the pipe server and obtains the caller's Windows identity.
  const body = JSON.stringify({ request, token })
  if (Buffer.byteLength(body) > 65536) throw new Error("Shared settings are too large")
  const line = await new Promise<string>((resolve, reject) => {
    const child = execFile(executable, ["client", tenant.toLowerCase()], { windowsHide: true, timeout: 65000, maxBuffer: 262144 }, (error, output) => {
      if (error || !output.trim()) reject(serviceFailure(error?.code))
      else resolve(output)
    })
    child.stdin?.on("error", () => undefined)
    child.stdin?.end(body + "\n")
  })
  const result = JSON.parse(line) as { status: ManagedStatus; file?: string; index?: RecoveryPage; error?: string }
  if (result.error) throw new Error(result.error)
  if (!result.status || typeof result.status.revision !== "number") throw new Error("Invalid service response")
  return result
}

export class ServiceDisconnected extends Error {}
class ServiceUnavailable extends Error {}

export function serviceFailure(code: unknown) {
  if (code === 3) return new ServiceDisconnected("This tenant's Windows service is not installed.")
  if (code === 4) return new ServiceDisconnected("Access denied. Check Windows operator group membership.")
  if (code === 5) return new ServiceUnavailable(SERVICE_BUSY)
  const message = "Cannot reach the Windows service. Check the service status and try again."
  return code === 1 ? new ServiceUnavailable(message) : new Error(message)
}

export const managedKey = (tenant: string) => "managed.connected." + tenant.toLowerCase()

export class ManagedConnections {
  constructor(private store: KeyValueStore, private executable: string, private desktopVersion: string,
    private send = managedRequest) {}

  private setup?: { tenant: string; clientId: string; importId: string }

  preview(tenant: string, clientId: string, importId: string) {
    this.setup = { tenant: tenant.toLowerCase(), clientId: clientId.toLowerCase(), importId }
  }

  // Include the flag in the same store transaction as the completed sign-in.
  enrollment(tenant: string, clientId: string, importId: unknown): Record<string, string> {
    if (!this.setup || this.setup.importId !== importId || this.setup.tenant !== tenant.toLowerCase()
      || this.setup.clientId !== clientId.toLowerCase()) return {}
    return { [managedKey(tenant)]: "yes" }
  }

  usedService(tenant: string) {
    return this.store.get(managedKey(tenant)) === "yes" || this.store.get("managed.used." + tenant.toLowerCase()) === "yes"
  }

  serviceUse(tenant: string): ServiceUse | undefined {
    const id = tenant.toLowerCase()
    const saved = this.store.get("audit.serviceUse." + id)
    if (!saved && !this.usedService(id)) return
    const now = new Date().toISOString()
    const connected = this.store.get(managedKey(id)) === "yes"
    const use: ServiceUse = saved ? JSON.parse(saved) : { first: now, last: now, connected }
    if (!saved) this.store.set("audit.serviceUse." + id, JSON.stringify(use))
    return { ...use, connected }
  }

  retireService(tenant: string) {
    const use = this.serviceUse(tenant)
    if (!use || use.connected) throw new Error("Service is still connected")
    this.store.set("audit.serviceUse." + tenant.toLowerCase(), JSON.stringify({ ...use, retired: true }))
  }

  private observe(tenant: string, status: ManagedStatus) {
    const now = new Date().toISOString()
    const previous = this.serviceUse(tenant)
    const use: ServiceUse = { ...previous, first: previous?.first ?? now, last: now, connected: true,
      retired: false, latest: status.auditLatest ?? previous?.latest }
    if (typeof status.auditPending === "number" && Number.isSafeInteger(status.auditPending) && status.auditPending >= 0) {
      use.confirmed = now
      use.count = status.auditPending
    }
    this.store.set("audit.serviceUse." + tenant.toLowerCase(), JSON.stringify(use))
  }

  private auditReads = new Map<string, Promise<ManagedStatus | null>>()

  async auditStatus(tenant: string, token: string | null) {
    const id = tenant.toLowerCase()
    if (!this.serviceUse(id)) return undefined
    if (this.store.get(managedKey(id)) !== "yes") return null
    let read = this.auditReads.get(id)
    if (!read) {
      read = this.connectedStatus(id, token).then(status => status ?? null, () => null)
        .finally(() => this.auditReads.delete(id))
      this.auditReads.set(id, read)
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([read, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 3000) })])
    } finally { clearTimeout(timer) }
  }

  disconnect(tenant: string) {
    if (this.store.get(managedKey(tenant)) === "yes") {
      this.serviceUse(tenant)
      this.store.set("managed.used." + tenant.toLowerCase(), "yes")
    }
    if (this.setup?.tenant === tenant.toLowerCase()) this.setup = undefined
    this.store.delete(managedKey(tenant))
  }

  async request(tenant: string, action: ManagedAction, token: string | null) {
    try {
      if (action.action !== "read") await this.request(tenant, { action: "read" }, null)
      const send = () => this.send(this.executable, tenant, action, token)
      const result = await send().catch(async error => {
        // The helper may have timed out waiting for another operator to release the pipe.
        if (action.action !== "read" || !(error instanceof ServiceUnavailable)) throw error
        await new Promise(resolve => setTimeout(resolve, 350))
        return send()
      })
      const status = result.status
      if (!compatibleService(status)) throw new Error("Incompatible Windows service. Run Install-TenuVaultService.ps1 with -Update.")
      status.desktopVersion = this.desktopVersion
      try { this.observe(tenant, status) } catch { /* Do not block a service operation on local recording. */ }
      return result
    } catch (error) {
      if (error instanceof ServiceDisconnected) this.disconnect(tenant)
      throw error
    }
  }

  async connectedStatus(tenant: string, token: string | null) {
    if (this.store.get(managedKey(tenant)) !== "yes") return
    try { return (await this.request(tenant, { action: "read" }, token)).status }
    catch (error) { if (!(error instanceof ServiceDisconnected)) throw error }
  }
}
