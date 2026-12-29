import { lstat } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { ACCESS_ERRORS, can, assignableSid, entraSid, entraObjectId, WORKLOADS, workloadsForFolder, workloadsForSelection,
  type EffectiveAccess, type Permission, type Principal, type Workload } from "../../shared/managed-access"
import { compatibleService, type ManagedStatus } from "../../shared/managed-backup"
import type { ServiceSelection } from "../../shared/services/modules"
import { isLargeBackup } from "../../shared/backup-storage"
import { isGuid } from "../../shared/security"
import { isBackupName } from "../../shared/intune/backup-names"
import { GroupAccessLost } from "./client"
import { rules, type Rule } from "./rules"

const unavailable = "Cannot verify Windows service access. Check the service and try again."
const backupDenied = "A Backup Operator assignment is required for every workload in this backup."
const run = promisify(execFile)
export async function serviceMode(executable: string, tenant: string) {
  // Mirror Get-ServiceDirectory in the installer, including pre-migration hosts.
  const root = process.env.ProgramW6432 || process.env.ProgramFiles
  if (root && isAbsolute(root)) {
    const absent = async (prefix: string) => {
      try { await lstat(join(root, prefix + tenant)); return false }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" }
    }
    if (await absent("Managed TenuVaultBackup-") && await absent("TenuVaultBackup-")) return "none"
  }
  const { stdout } = await run(executable, ["mode", tenant], { windowsHide: true, timeout: 5000, maxBuffer: 256 })
  const mode = stdout.trim()
  if (mode === "none" || mode === "operators" || mode === "roles") return mode
  throw new Error(unavailable)
}

export async function resolvePrincipal(executable: string, input: unknown): Promise<Principal> {
  try {
    if (typeof input !== "string" || input.length > 512 || !input.trim()) throw new Error()
    const value = isGuid(input.trim()) ? entraSid(input.trim()) : input.trim()
    const { stdout } = await run(executable, ["resolve", value], { windowsHide: true, timeout: 5000, maxBuffer: 8192 })
    const result = JSON.parse(stdout)
    if (result.kind === "entra" && result.sid === value && entraObjectId(value)) return { sid: value, name: entraObjectId(value)!, kind: "entra" }
    if (assignableSid(result.sid) && typeof result.name === "string" && ["user", "group"].includes(result.kind)) return result
  } catch { /* Do not return subprocess arguments or diagnostics. */ }
  throw new Error(ACCESS_ERRORS.principal)
}

type Body = Record<string, unknown>
interface Options {
  enabled: boolean
  localTenants?: () => Promise<string[]>
  tenants: () => readonly string[]
  mode: (id: string) => Promise<"roles" | "operators" | "none">
  read: (id: string) => Promise<ManagedStatus>
  selection: (id: string) => ServiceSelection
  jobTenant: (jobId: string) => string | undefined
  changed?: (tenant: string) => void
  audit?: (id: string, rule: Rule | undefined, scopes: readonly Workload[], refused: boolean) => void
}
const scoped = new Set<Permission>(["history.read", "raw.export", "restore", "backup.run", "schedule.edit"])
const freshRules = new Set<Rule>(["restore", "raw.export", "recovery.key", "access.manage"])
const pathFolder = (path: unknown) => {
  if (typeof path !== "string" || /[%\\?#]/.test(path)) return ""
  const [backup, folder, file, extra] = path.split("/")
  return isBackupName(backup) && file?.endsWith(".json") && extra === undefined ? folder ?? "" : ""
}
export function requestWorkloads(body: Body): readonly Workload[] {
  const folders: string[] = []
  for (const key of ["folder", "largeFolder", "policyType"]) if (key in body) folders.push(typeof body[key] === "string" ? body[key] : "")
  for (const key of ["path", "backupPath"]) if (key in body) folders.push(pathFolder(body[key]))
  for (const key of ["folders", "paths", "items", "selectedPolicies"]) {
    if (!(key in body)) continue
    const list = body[key]
    if (!Array.isArray(list) || !list.length) return WORKLOADS
    for (const row of list) {
      if (key === "paths") folders.push(pathFolder(row))
      else if (key === "folders") folders.push(typeof row === "string" ? row : "")
      else if (row && typeof row === "object" && ("path" in row || "folder" in row)) {
        if ("path" in row) folders.push(pathFolder(row.path))
        if ("folder" in row) folders.push(typeof row.folder === "string" ? row.folder : "")
      } else return WORKLOADS
    }
  }
  return folders.length ? [...new Set(folders.flatMap(workloadsForFolder))] : WORKLOADS
}

export function namedTenants(input: unknown) {
  const ids = new Set<string>()
  const seen = new WeakSet<object>()
  const stack = [input]
  while (stack.length) {
    const row = stack.pop()
    if (!row || typeof row !== "object" || seen.has(row) || ArrayBuffer.isView(row)) continue
    seen.add(row)
    for (const [key, value] of Object.entries(row)) {
      if (/tenant(Id)?s?$/i.test(key)) {
        for (const id of Array.isArray(value) ? value : [value]) if (isGuid(id)) ids.add(id.toLowerCase())
      }
      if (typeof value === "object") stack.push(value)
    }
  }
  return ids
}

export function apiRule(path: string, body: Body) {
  const action = path === "/api/mcp/read-backup" ? body.operation : path === "/api/mcp/action-tools" ? body.mcpOp :
    path === "/api/restore-backup" ? body.approvalAction : body.action
  if (action !== undefined) {
    if (typeof action !== "string" || !/^[\w-]+$/.test(action)) return
    return rules.get(path + "/" + action)
  }
  return rules.get(path)
}

export class AccessGate {
  private cache = new Map<string, { until: number; status?: ManagedStatus; access: EffectiveAccess }>()
  private pending = new Map<string, Promise<EffectiveAccess>>()
  constructor(private options: Options) {}

  async effective(id: string, fresh = false): Promise<EffectiveAccess> {
    if (!this.options.enabled) return { mode: "none", governed: false, available: true, rights: {} }
    if (!isGuid(id)) throw new Error(ACCESS_ERRORS.invalid)
    id = id.toLowerCase()
    const previous = this.cache.get(id)
    if (previous && previous.until > Date.now() && (!fresh || !previous.access.governed)) return previous.access
    const running = this.pending.get(id)
    if (running) {
      if (!fresh) return running
      await running
      return this.effective(id, true)
    }
    const next = this.lookup(id).finally(() => this.pending.delete(id))
    this.pending.set(id, next)
    return next
  }

  private async lookup(id: string) {
    const now = Date.now()
    let mode: EffectiveAccess["mode"] = "unknown"
    let status: ManagedStatus | undefined
    let access: EffectiveAccess
    try {
      mode = await this.options.mode(id)
      if (mode === "roles") {
        status = await this.options.read(id)
        if (status.mode !== mode || !compatibleService(status) || !can(status.rights, "status")) throw new Error()
      }
      access = { mode, governed: mode === "roles", available: true, rights: status?.rights ?? {},
        backupWorkloads: status ? workloadsForSelection(this.options.selection(id)) : undefined }
    } catch (error) {
      status = undefined
      access = { mode, governed: true, available: false, rights: {},
        message: error instanceof GroupAccessLost || error instanceof Error && error.message === ACCESS_ERRORS.denied ? ACCESS_ERRORS.denied :
          error instanceof Error && error.message.startsWith("Incompatible Windows service.") ? error.message : unavailable }
    }
    const old = this.cache.get(id)
    this.cache.set(id, { access, status, until: now + (access.available ? 10000 : 1500) })
    if (old && JSON.stringify(old.access) !== JSON.stringify(access)) this.options.changed?.(id)
    return access
  }

  async status(id: string, fresh = false) {
    const access = await this.effective(id, fresh)
    if (!access.available) throw new Error(access.message)
    const latest = this.cache.get(id.toLowerCase())
    if (latest && !latest.access.available) throw new Error(latest.access.message)
    if (access.governed && !latest?.status) throw new Error(unavailable)
    return latest?.status
  }

  async check(id: string, rule: Rule | undefined, scopes?: readonly Workload[], refresh = false) {
    if (!this.options.enabled || rule === "personal" || rule === "delegated") return
    const status = await this.status(id, refresh || !!rule && freshRules.has(rule))
    if (!status) return
    const workloads = scopes ?? (rule === "backup.run" ? workloadsForSelection(this.options.selection(id)) : WORKLOADS)
    const allowed = !!rule && can(status.rights, rule, scoped.has(rule) ? workloads : undefined)
    if (!allowed || rule !== "status" && rule !== "history.list") this.options.audit?.(id, rule, workloads, !allowed)
    if (!allowed) throw new Error(rule === "backup.run" ? backupDenied : ACCESS_ERRORS.denied)
  }

  async ipc(channel: string, args: unknown[]) {
    if (!this.options.enabled) return
    let rule = rules.get(channel)
    if (rule === "personal") return
    const [first, second] = args
    if (channel === "backups:managed" || channel === "backups:copies") {
      const action = (second as Body)?.action
      rule = typeof action === "string" ? rules.get((channel === "backups:managed" ? "managed/" : "copies/") + action) : undefined
      if (rule === "delegated") throw new Error(ACCESS_ERRORS.denied)
    }
    if (rule === "delegated") return
    const ids = namedTenants(args)
    const source = channel === "backups:cancel" ? this.options.jobTenant(String(first)) : first
    if (isGuid(source)) ids.add(source.toLowerCase())
    if (channel === "appSources:restore" && isGuid(args[3])) ids.add(args[3].toLowerCase())
    const global = ["backups:exportRecoveryKey", "backups:chooseFolder", "backups:importRecoveryKey", "backups:openFolder"].includes(channel)
    if (global) for (const id of await this.options.localTenants?.() ?? []) if (isGuid(id)) ids.add(id.toLowerCase())
    if (!ids.size || global) {
      for (const id of this.options.tenants()) if (isGuid(id)) ids.add(id.toLowerCase())
    }
    for (const id of ids) {
      const shared = channel === "backups:runManaged" || channel === "backups:managed"
      const status = shared ? await this.status(id) : undefined
      const requested = channel === "documentation:collect" ? second : undefined
      const scopes = Array.isArray(requested) && requested.length && requested.every(id => WORKLOADS.includes(id)) ? requested :
        channel.startsWith("appSources:") ? ["intune"] as const :
        shared ? status?.workloads ?? WORKLOADS : channel === "documentation:preview" ? requestWorkloads(first as Body) : undefined
      await this.check(id, rule === "schedule.edit" && can(status?.rights, "config.edit") ? "config.edit" : rule, scopes,
        channel.includes("export") || channel === "backups:runManaged" || channel === "backups:managed" && (second as Body)?.action === "index")
    }
  }

  async guard(request: Request, trigger?: "mcp") {
    if (!this.options.enabled) return null
    try {
      const path = new URL(request.url).pathname.replace(/\/$/, "")
      const body: Body = await request.clone().json().catch(() => null) ?? {}
      const rule = apiRule(path, body)
      const ids = namedTenants(body)
      const job = path === "/api/backup/status" ? this.options.jobTenant(String(body.jobId)) : undefined
      if (job) ids.add(job)
      const global = ["/api/restore-backup/progress", "/api/drift-scan/jobs", "/api/frameworks/assess-jobs",
        "/api/frameworks/native-jobs"].includes(body.action ? path + "/" + body.action : path)
      if (!isGuid(body.tenantId) && !job || global) {
        for (const id of this.options.tenants()) if (isGuid(id)) ids.add(id)
      }
      for (const id of ids) {
        const scope = path === "/api/backup/start" ? undefined :
          path === "/api/oib" || path === "/api/settings-catalog-check" ? ["intune"] as const :
          path === "/api/restore-backup" && body.restoreType !== "selective" ? WORKLOADS :
          trigger === "mcp" && ["/api/list-backup-contents", "/api/backup-changes"].includes(path) ? requestWorkloads({ folder: body.folder }) :
          path === "/api/list-backup-contents" && isBackupName(body.backupId) && isLargeBackup(body.backupId) ?
            requestWorkloads({ folder: body.largeFolder }) :
          ["/api/restore-preview", "/api/restore-configuration", "/api/restore-backup", "/api/restore-directory",
            "/api/revert-policy", "/api/large-backup-page", "/api/mcp/read-backup", "/api/mcp/action-tools"].includes(path)
            ? requestWorkloads(body) : WORKLOADS
        await this.check(id, isGuid(body.tenantId) || job || global ? rule : undefined, scope, /export|download|-(pdf|csv|json)$/.test(path + "/" + String(body.action ?? "")))
      }
      return null
    } catch (error) {
      return Response.json({ error: error instanceof Error && [backupDenied, unavailable].includes(error.message) ?
        error.message : ACCESS_ERRORS.denied }, { status: 403 })
    }
  }
}
