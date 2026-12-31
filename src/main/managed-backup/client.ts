import { acknowledgeEvent, quarantineRejected } from "~/lib/audit/outbox"
import type { AuditLogEntry } from "~/lib/audit/types"
import { auditFacts } from "../api/audit-coverage"
import { ACCESS_ERRORS, type HistoryRequest, type AccessSnapshot, type ActivityPage, type HistoryPage } from "../../shared/managed-access"
import type { RecoveryPage } from "./copies"
import { execFile, spawn } from "node:child_process"
import type { KeyValueStore } from "../storage/secure-store"
import { compatibleService, MANAGED_PROTOCOL, MAX_DESKTOP_AUDIT_BYTES, SERVICE_BUSY, type ManagedAction, type ManagedStatus } from "../../shared/managed-backup"
import { isGuid } from "../../shared/security"

export interface ManagedResponse {
  status: ManagedStatus
  file?: string
  index?: RecoveryPage
  access?: AccessSnapshot
  activity?: ActivityPage
  page?: HistoryPage
}

export async function managedRequest(executable: string, tenant: string, request: ManagedAction, token: string | null) {
  if (!isGuid(tenant)) throw new Error("Connect this tenant first.")
  // Only the signed helper authenticates the pipe server and obtains the caller's Windows identity.
  const body = JSON.stringify({ request, token, protocolVersion: MANAGED_PROTOCOL })
  if (Buffer.byteLength(body) > 65536) throw new Error("Shared settings are too large")
  const line = await new Promise<string>((resolve, reject) => {
    const child = execFile(executable, ["client", tenant.toLowerCase()], { windowsHide: true, timeout: 65000, maxBuffer: 1048576 }, (error, output) => {
      if (error || !output.trim()) reject(serviceFailure(error?.code))
      else resolve(output)
    })
    child.stdin?.on("error", () => undefined)
    child.stdin?.end(body + "\n")
  })
  const result = JSON.parse(line) as ManagedResponse & { error?: string; code?: keyof typeof ACCESS_ERRORS }
  if (result.error) throw Object.assign(new Error(result.error), { code: result.code })
  if (!result.status || typeof result.status.revision !== "number") throw new Error("Invalid service response")
  if (result.status.protocolVersion === 1 && compatibleService(result.status)) result.status.mode = "operators"
  return result
}

function desktopAuditPayload(entry: AuditLogEntry) {
  if (Buffer.byteLength(JSON.stringify(entry)) <= MAX_DESKTOP_AUDIT_BYTES) return entry
  if (!entry.job?.items) return
  // Keep the same ordered prefix on every immutable PUT, leaving the outbox intact.
  const items: typeof entry.job.items = []
  const trimmed = { ...entry, job: { ...entry.job, items, detailsIncomplete: true } }
  let bytes = Buffer.byteLength(JSON.stringify(trimmed))
  if (bytes > MAX_DESKTOP_AUDIT_BYTES) {
    const root = { ...entry, job: { ...entry.job, items: undefined, detailsIncomplete: true } }
    return Buffer.byteLength(JSON.stringify(root)) <= MAX_DESKTOP_AUDIT_BYTES ? root : undefined
  }
  for (const item of entry.job.items) {
    bytes += Buffer.byteLength(JSON.stringify(item)) + (items.length ? 1 : 0)
    if (bytes > MAX_DESKTOP_AUDIT_BYTES) break
    items.push(item)
  }
  return trimmed
}

export async function submitDesktopAudit(account: string, entry: AuditLogEntry, send: (payload: AuditLogEntry) => Promise<unknown>, gap: () => void) {
  const payload = desktopAuditPayload(entry)
  try {
    if (!payload) throw new Error(ACCESS_ERRORS.invalid)
    await send(payload)
  } catch (error) {
    // Clock skew can clear on retry. A malformed entry or an oversized frame cannot.
    if (!payload || (error as { code?: string })?.code === "invalid" && Date.parse(entry.timestamp) <= Date.now())
      quarantineRejected(account, entry, gap)
    throw error
  }
  acknowledgeEvent(account, entry.id)
}

export class ServiceDisconnected extends Error {}
export class GroupAccessLost extends ServiceDisconnected {}
class ServiceUnavailable extends Error {}

export function serviceFailure(code: unknown) {
  if (code === 3) return new ServiceDisconnected("This tenant's Windows service is not installed.")
  if (code === 4) return new GroupAccessLost("Access denied. Check Windows operator group membership.")
  if (code === 5) return new ServiceUnavailable(SERVICE_BUSY)
  const message = "Cannot reach the Windows service. Check the service status and try again."
  return code === 1 ? new ServiceUnavailable(message) : new Error(message)
}

export const managedKey = (tenant: string) => "managed.connected." + tenant.toLowerCase()

export class ManagedConnections {
  constructor(private store: KeyValueStore, private executable: string, private desktopVersion: string,
    private send = managedRequest, private lastCopy?: (id: string, instance?: string) => string | null) {}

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

  private auditReads = new Map<string, Promise<ManagedStatus | null>>()

  async auditStatus(tenant: string, token: string | null) {
    const id = tenant.toLowerCase()
    if (!this.usedService(id)) return undefined
    const facts = auditFacts(this.store)
    if (!facts.service(id) && this.store.get(managedKey(id)) === "yes") facts.observe(id, {}, undefined, true)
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

  disconnect(tenant: string, denied = false) {
    if (this.store.get(managedKey(tenant)) === "yes") {
      auditFacts(this.store).disconnect(tenant.toLowerCase(), denied)
      this.store.set("managed.used." + tenant.toLowerCase(), "yes")
    }
    if (this.setup?.tenant === tenant.toLowerCase()) this.setup = undefined
    this.store.delete(managedKey(tenant))
  }

  connect(tenant: string, status: ManagedStatus) {
    if (this.store.get(managedKey(tenant)) === "yes") return
    this.store.set(managedKey(tenant), "yes")
    this.observe(tenant, status, false)
  }

  private observe(tenant: string, status: ManagedStatus, existing: boolean) {
    try {
      if (existing && this.store.get(managedKey(tenant)) !== "yes") return
      const id = tenant.toLowerCase()
      const facts = auditFacts(this.store)
      const prior = facts.service(id)
      facts.observe(id, status, this.lastCopy?.(id, prior?.instance), existing)
      if (status.auditFailure || status.auditGaps?.length) {
        const open = facts.gaps(id).filter(row => row.source === "windows-service" && !row.accepted)
        const latest = open.findLast(row => row.range && row.count !== null)
        status.auditFailure = latest?.range ? { ...latest.range, count: latest.count!, source: "windows-service" } : undefined
        status.auditGaps = status.auditGaps?.filter(gap => open.some(row => row.id === gap.id))
      }
    } catch { /* Do not block a service operation on local recording. */ }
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
      if (status.protocolVersion === 1) status.mode = "operators"
      status.desktopVersion = this.desktopVersion
      this.observe(tenant, status, true)
      return result
    } catch (error) {
      if (error instanceof ServiceDisconnected) this.disconnect(tenant, error instanceof GroupAccessLost)
      throw error
    }
  }

  async connectedStatus(tenant: string, token: string | null) {
    if (this.store.get(managedKey(tenant)) !== "yes") return
    try { return (await this.request(tenant, { action: "read" }, token)).status }
    catch (error) { if (!(error instanceof ServiceDisconnected)) throw error }
  }
}

// One outstanding frame per tenant. A broken exchange kills the session, so no
// subsequent request can consume a delayed response from an earlier request.
export function historySession(executable: string, tenant: string) {
  let child: ReturnType<typeof spawn> | undefined
  let idle: NodeJS.Timeout | undefined
  let tail = Promise.resolve()
  const exchange = (query: HistoryRequest) => new Promise<HistoryPage>((resolve, reject) => {
    clearTimeout(idle)
    const body = JSON.stringify({ request: { action: "broker", query } })
    if (!isGuid(tenant) || Buffer.byteLength(body) > 65536) return reject(new Error(ACCESS_ERRORS.invalid))
    if (!child) {
      const session = spawn(executable, ["session", tenant], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] })
      child = session
      session.stdin.on("error", () => undefined)
      session.once("close", () => { if (child === session) child = undefined })
    }
    const session = child
    let bytes = ""
    const timer = setTimeout(() => fail(), 65000)
    function clean() {
      clearTimeout(timer)
      session.stdout!.off("data", receive)
      session.off("close", fail)
      session.off("error", fail)
    }
    function fail(code?: unknown) {
      clean()
      child = undefined
      session.kill()
      if (code === 5) resolve({ retry: "busy" })
      else reject(serviceFailure(code))
    }
    function receive(chunk: string) {
      bytes += chunk
      if (bytes.length > 1048576) return fail()
      if (!bytes.endsWith("\n")) return
      try {
        const response = JSON.parse(bytes)
        clean()
        idle = setTimeout(() => { if (child === session) child = undefined; session.stdin!.end() }, 30000)
        idle.unref()
        if (!response.page || response.status?.mode !== "roles" || !compatibleService(response.status)) {
          reject(new Error(response.error || ACCESS_ERRORS.unavailable))
        } else resolve(response.page)
      } catch { fail() }
    }
    session.once("error", fail)
    session.once("close", fail)
    session.stdout!.setEncoding("utf8").on("data", receive)
    session.stdin!.write(body + "\n")
  })
  return (query: HistoryRequest, signal?: AbortSignal) => {
    const response = tail.then(() => { signal?.throwIfAborted(); return exchange(query) })
    tail = response.then(() => undefined, () => undefined)
    return response
  }
}
