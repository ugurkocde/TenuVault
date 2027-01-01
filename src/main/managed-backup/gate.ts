import { progressScope } from "../../portal/lib/policies/restore-progress"
import { storedWorkloads } from "./restore-access"
import { safetyWorkloads } from "./safety"
import { executionMetadata, type ExecutionMetadata } from "../api/execution-metadata"
import { lstat } from "node:fs/promises"
import { join } from "node:path"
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
import { requiresRestore, rules, type Rule } from "./rules"

const unavailable = "Cannot verify Windows service access. Check the service and try again."
const backupDenied = "A Backup Operator assignment is required for every workload in this backup."
const run = promisify(execFile)
export async function serviceMode(executable: string, tenant: string, inspect: (path: string) => Promise<unknown> = lstat) {
  try {
    const { stdout } = await run(executable, ["mode", tenant], { windowsHide: true, timeout: 5000, maxBuffer: 256, env: {} })
    const mode = stdout.trim()
    if (mode === "none" || mode === "operators" || mode === "roles") return mode
  } catch {
    // The installer only accepts a protected Program Files installation.
    const installed = /^([a-z]:\\Program Files)\\/i.exec(executable)?.[1]
    const root = installed ?? join("C:\\", "Program Files")
    const absent = async (prefix: string) => {
      try { await inspect(join(root, prefix + tenant)); return false }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" }
    }
    if (await absent("Managed TenuVaultBackup-") && await absent("TenuVaultBackup-")) return "none"
  }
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
  account?: (id: string) => string | undefined
  selection: (id: string) => ServiceSelection
  jobTenant: (jobId: string) => string | undefined
  changed?: (tenant: string) => void
  audit?: (id: string, rule: Rule | undefined, scopes: readonly Workload[], refused: boolean) => void
}
const scoped = new Set<Permission>(["history.read", "raw.export", "restore", "backup.run", "schedule.edit"])
const freshRules = new Set<Rule>(["restore", "restore+config.edit", "raw.export", "recovery.key", "access.manage"])
const pathFolder = (path: unknown) => {
  if (typeof path !== "string" || /[%\\?#]/.test(path)) return ""
  const [backup, folder, file, extra] = path.split("/")
  return isBackupName(backup) && file?.endsWith(".json") && extra === undefined ? folder ?? "" : ""
}
export function requestWorkloads(body: Body): readonly Workload[] {
  const folders: string[] = []
  if (Array.isArray(body.groupResolutions) && body.groupResolutions.some(choice => choice?.action !== "skip")) folders.push("Groups")
  if (body.driftReview && typeof body.driftReview === "object") folders.push(pathFolder((body.driftReview as Body).path))
  for (const key of ["folder", "largeFolder", "policyType"]) if (key in body) folders.push(typeof body[key] === "string" ? body[key] : "")
  for (const key of ["path", "backupPath"]) if (key in body) folders.push(pathFolder(body[key]))
  for (const key of ["folders", "paths", "items", "selectedPolicies"]) {
    if (!(key in body)) continue
    const list = body[key]
    if (!Array.isArray(list) || !list.length) return WORKLOADS
    for (const row of list) {
      if (key === "paths" || key === "selectedPolicies" && typeof row === "string") folders.push(pathFolder(row))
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

export function intuneRoute(path: string, body: Body) {
  return ["/api/recovery-drill", "/api/oib", "/api/settings-catalog-check", "/api/promotion", "/api/sync", "/api/baseline-upgrades",
    "/api/custom-baselines", "/api/cis-remediation", "/api/standards"].includes(path) ||
    path === "/api/frameworks" && (/^(cis-|workspace-cis-|create$|load-ncsc$|assess-jobs$)/.test(String(body.action)) ||
      ["cis-benchmarks", "oib"].includes(String(body.frameworkId)) && /^(workspace-|assess(?:-start|-status)?$)/.test(String(body.action)))
}

function readableScopes(status: ManagedStatus | undefined, account: unknown) {
  return status?.account && status.account === account ? status.rights?.["history.read"] ?? [] : WORKLOADS
}

export function apiRule(path: string, body: Body) {
  const action = path === "/api/mcp/read-backup" ? body.operation : path === "/api/mcp/action-tools" ? body.mcpOp :
    path === "/api/restore-backup" ? body.approvalAction : body.action
  if (path === "/api/oib" && action === "settings-explorer-search" && body.configured !== true) return "personal"
  if (action !== undefined) {
    if (typeof action !== "string" || !/^[\w-]+$/.test(action)) return
    return rules.get(path + "/" + action)
  }
  return rules.get(path)
}

function historyView(status: ManagedStatus) {
  return JSON.stringify([status.account, ...WORKLOADS.map(workload =>
    !can(status.rights, "history.read", [workload]) ? "omit" :
      can(status.rights, "restore", [workload]) || can(status.rights, "raw.export", [workload]) ? "full" : "redacted")])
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
    if (!fresh && previous && previous.until > Date.now()) return previous.access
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

  // Automatic watcher sync is optional. A skipped push is not a refused user operation.
  async canEditConfig(id: string, fresh = true) {
    try {
      const status = await this.status(id, fresh)
      return !status || can(status.rights, "config.edit")
    } catch (error) {
      if (error instanceof Error && error.message === ACCESS_ERRORS.denied) return false
      throw error
    }
  }

  async authorizeRun(id: string, selection: ServiceSelection) {
    const safety = safetyWorkloads(id)
    const status = await this.status(id, true)
    if (safety && status) {
      this.authorize(status, id, "restore", safety, false)
      const services = selection.services.filter(module => safety.includes(module === "intune" ? "intune" : "entra"))
      if (!services.length) throw new Error("Enable the workload required for the pre-change backup.")
      return { ...selection, services }
    }
    if (status) {
      this.authorize(status, id, "backup.run", workloadsForSelection(selection), false)
      return selection
    }
  }

  async scheduledDocumentView(id: string, folders?: string[]) {
    const status = await this.status(id, true)
    if (!status) return
    this.authorize(status, id, "history.read", requestWorkloads({ folders }), false)
    return historyView(status)
  }

  async historyScopes(id: string, account: unknown) {
    return readableScopes(await this.status(id), account)
  }

  async check(id: string, rule: Rule | undefined, scopes?: readonly Workload[], refresh = false, start = false) {
    if (!this.options.enabled || rule === "personal" || rule === "delegated") return
    const status = await this.status(id, refresh || !!rule && freshRules.has(rule))
    if (status) this.authorize(status, id, rule, scopes, start)
  }

  private authorize(status: ManagedStatus, id: string, rule: Rule | undefined, scopes: readonly Workload[] | undefined, start: boolean) {
    if (rule === "personal" || rule === "delegated") return
    const workloads = scopes ?? (rule === "backup.run" ? workloadsForSelection(this.options.selection(id)) : WORKLOADS)
    const allowed = rule === "restore+config.edit"
      ? can(status.rights, "restore", workloads) && can(status.rights, "config.edit")
      : !!rule && can(status.rights, rule, scoped.has(rule) ? workloads : undefined)
    if (!allowed || start && rule !== "status" && rule !== "history.list") this.options.audit?.(id, rule, workloads, !allowed)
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
        channel === "auth:savedDirectoryRestores" ? ["entra"] as const :
        channel.startsWith("appSources:") ? ["intune"] as const :
        shared ? status?.workloads ?? WORKLOADS : channel === "documentation:preview" ? requestWorkloads(first as Body) :
        channel === "documentation:configure" ? requestWorkloads(second as Body) : undefined
      await this.check(id, rule === "schedule.edit" && can(status?.rights, "config.edit") ? "config.edit" : rule, scopes,
        channel === "settings:azure" || channel.includes("export") || channel === "backups:runManaged" || channel === "backups:managed" && (second as Body)?.action === "index",
        !(channel === "settings:azure" && (second as Body)?.action === "status"))
    }
  }

  private bindView(metadata: ExecutionMetadata, id: string, status: ManagedStatus, primary: boolean,
    rule: Rule | undefined, scopes: readonly Workload[] | undefined) {
    const view = historyView(status)
    metadata.governed = true
    if (primary) metadata.historyView = view
    metadata.historyViews ??= new Map()
    metadata.historyViews.set(id.toLowerCase(), view)
    const previous = metadata.recheckAccess
    metadata.recheckAccess = async (fresh = true) => {
      await previous?.(fresh)
      const current = await this.status(id, fresh)
      if (!current || historyView(current) !== view) throw new Error(ACCESS_ERRORS.denied)
      this.authorize(current, id, rule, scopes, false)
    }
  }

  /** A timer has no API host. Admit the current Windows profile before it
   * reads saved evidence and keep the same view until publication. */
  async background<T>(id: string, rule: "history.read" | "config.edit", run: () => Promise<T>): Promise<T> {
    const status = await this.status(id, true)
    if (!status) return run()
    const context: ExecutionMetadata = {}
    const scopes = rule === "history.read" ? readableScopes(status, this.options.account?.(id)) : undefined
    this.authorize(status, id, rule, scopes, false)
    this.bindView(context, id, status, true, rule, scopes)
    return executionMetadata.run(context, run)
  }

  bindAccess(path: string, input: Body, metadata: ExecutionMetadata) {
    const rule = apiRule(path, input)
    metadata.intuneOnly = intuneRoute(path, input)
    metadata.authorizeParticipants = async ids => {
      for (const id of ids) await this.check(id, rule, metadata.intuneOnly ? ["intune"] : undefined)
    }
    if (!metadata.historyView) return
    metadata.requiresOriginal = requiresRestore(rule) || rule === "raw.export"
    metadata.brokerCredential = metadata.requiresOriginal || rule === "history.read" || rule === "history.list" || rule === "audit.read"
  }

  // A poll skips unavailable tenants and stale inherited views. Undefined still means direct access.
  private async pollStatus(id: string, fresh = false) {
    const status = await this.status(id, fresh).catch(() => null)
    const inherited = executionMetadata.getStore()?.historyViews?.get(id)
    return inherited && (!status || historyView(status) !== inherited) ? null : status
  }

  private async bindJobs(path: string, body: Body, metadata: ExecutionMetadata) {
    metadata.jobTenants = new Set()
    for (const tenant of this.options.tenants()) {
      if (!isGuid(tenant)) continue
      const id = tenant.toLowerCase()
      const status = await this.pollStatus(id)
      if (status === null) continue
      if (status) {
        const scope = path === "/api/drift-scan" ? readableScopes(status, this.options.account?.(id)) :
          intuneRoute(path, body) ? ["intune"] as const : WORKLOADS
        if (!can(status.rights, "history.read", scope)) continue
        this.bindView(metadata, id, status, false, "history.read", scope)
      }
      metadata.jobTenants.add(id)
    }
  }

  async guard(request: Request, trigger?: "mcp", metadata?: ExecutionMetadata) {
    if (!this.options.enabled) return null
    try {
      const path = new URL(request.url).pathname.replace(/\/$/, "")
      const body: Body = await request.clone().json().catch(() => null) ?? {}
      const rule = apiRule(path, body)
      if (rule === "personal") return null
      const jobs = path === "/api/drift-scan" && body.action === "jobs" ||
        path === "/api/frameworks" && (body.action === "assess-jobs" || body.action === "native-jobs")
      if (jobs) {
        if (!metadata || rule !== "history.read") throw new Error(ACCESS_ERRORS.denied)
        await this.bindJobs(path, body, metadata)
        return null
      }
      if (path === "/api/restore-backup/progress") {
        // A single result can describe both the source and several destinations. Hide the
        // entire entry unless the original restore is still allowed for every participant.
        const scope = typeof body.progressId === "string" ? progressScope(body.progressId) : undefined
        if (!metadata) throw new Error(ACCESS_ERRORS.denied)
        metadata.progressScope = null
        if (!scope || rule !== "restore") return null
        for (const id of scope.tenants) {
          const status = await this.pollStatus(id, true)
          if (status === null || status && !can(status.rights, rule, scope.workloads)) return null
        }
        metadata.progressScope = scope
        return null
      }
      const ids = namedTenants(body)
      const job = path === "/api/backup/status" ? this.options.jobTenant(String(body.jobId)) : undefined
      if (job) ids.add(job)
      if (!isGuid(body.tenantId) && !job) {
        for (const id of this.options.tenants()) if (isGuid(id)) ids.add(id.toLowerCase())
      }
      if (metadata && isGuid(body.tenantId) && (path === "/api/restore-backup" && !body.approvalAction ||
        path === "/api/recovery-drill" && body.action === "run")) {
        const source = body.tenantId.toLowerCase()
        const targets = Array.isArray(body.targetTenants) ? body.targetTenants.map(target => target?.tenantId).filter(isGuid) : []
        metadata.progressScope = { tenants: [...new Set([source, ...targets.map(id => id.toLowerCase())])],
          workloads: path === "/api/recovery-drill" ? requestWorkloads({ paths: body.paths }) :
            body.restoreType === "selective" ? requestWorkloads(body) : WORKLOADS }
      }
      for (const id of ids) {
        const safety = path === "/api/backup/start" ? safetyWorkloads(id) : undefined
        const feature = ["/api/drift-scan", "/api/reports", "/api/hygiene"].includes(path)
        const account = feature ? this.options.account?.(id) : body.storageAccountName
        const filtered = feature || ["/api/list-backup-contents", "/api/backup-changes", "/api/detect-drifts",
          "/api/restore-validate", "/api/mcp/read-backup"].includes(path)
        const permission = safety && rule === "backup.run" ? "restore" : rule
        const refresh = /export|download|-(pdf|csv|json)$/.test(path + "/" + String(body.action ?? ""))
        const status = await this.status(id, refresh || !!permission && freshRules.has(permission))
        const inherited = executionMetadata.getStore()?.historyViews?.get(id)
        if (inherited && (!status || historyView(status) !== inherited)) throw new Error(ACCESS_ERRORS.denied)
        if (!status) continue
        const history = filtered ? readableScopes(status, account) : WORKLOADS
        const restore = status.rights?.restore ?? []
        let stored: readonly Workload[] | undefined
        if (requiresRestore(permission)) {
          if (metadata && id === String(body.tenantId).toLowerCase()) metadata.restoreWorkloads = restore
          try { stored = storedWorkloads(id, path, body, restore) }
          catch (error) {
            this.options.audit?.(id, permission, WORKLOADS, true)
            throw error
          }
        }
        const scope = stored ?? (path === "/api/backup/start" ? safety :
          path === "/api/identity-recovery" || path === "/api/restore-safety" ? ["entra"] as const :
          path === "/api/revert-policy" ? requestWorkloads({ backupPath: body.backupPath }) :
          intuneRoute(path, body) ? ["intune"] as const :
          path === "/api/restore-backup" && body.restoreType !== "selective" ? WORKLOADS :
          trigger === "mcp" && body.folder && ["/api/list-backup-contents", "/api/backup-changes"].includes(path) ? requestWorkloads({ folder: body.folder }) :
          path === "/api/mcp/read-backup" && !body.folder && ["search", "diff", "previous"].includes(String(body.operation)) ? history :
          path === "/api/list-backup-contents" && isBackupName(body.backupId) && isLargeBackup(body.backupId) && body.largeFolder ?
            requestWorkloads({ folder: body.largeFolder }) :
          path === "/api/list-backup-contents" && body.itemPath !== undefined ? requestWorkloads({ path: body.itemPath }) :
          path === "/api/restore-validate" && status.account && status.account === account ? restore :
          ["/api/history-snapshots", "/api/restore-preview", "/api/restore-configuration", "/api/restore-backup", "/api/restore-directory",
            "/api/large-backup-page", "/api/mcp/read-backup", "/api/mcp/action-tools"].includes(path)
            ? requestWorkloads(body) : history)
        this.authorize(status, id, isGuid(body.tenantId) || job ? permission : undefined, scope,
          !safety && !executionMetadata.getStore())
        if (metadata) this.bindView(metadata, id, status, id === String(body.tenantId).toLowerCase(), permission, scope)
      }
      return null
    } catch (error) {
      return Response.json({ error: error instanceof Error && [backupDenied, unavailable].includes(error.message) ?
        error.message : ACCESS_ERRORS.denied }, { status: 403 })
    }
  }
}
