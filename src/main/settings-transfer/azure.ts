import { createHash, randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { AzureCoverage, AzureDesktopPolicy, AzureLocalStatus, AzureSettingsAction, AzureSettingsStatus } from "../../shared/azure-settings"
import { validRetentionTier } from "../../shared/backup-retention"
import { readJsonCapped } from "../../shared/capped-body"
import { includedTypes, normalizeScope } from "../../shared/intune/scope"
import { normalizeSchedule } from "../../shared/schedule-slots"
import { isGuid } from "../../shared/security"
import { MODULES } from "../../shared/services/modules"
import type { BackupScopes } from "../backup/scopes"
import type { ModuleSettings } from "../services/settings"
import type { SecureStore } from "../storage/secure-store"

interface Connection {
  account: string
  clientId: string
  homeAccountId: string
}
interface Options {
  store: Pick<SecureStore, "get" | "set" | "setMany" | "delete">
  modules: ModuleSettings
  scopes: BackupScopes
  connection(tenant: string): Connection | null
  policy(tenant: string): AzureDesktopPolicy
  canRefresh?(tenant: string): Promise<boolean>
  replaced?(tenant: string): void
  authorize(tenant: string): Promise<void>
  token(tenant: string, clientId: string): Promise<string>
  fetch: typeof fetch
  busy(tenant: string): boolean
  changed(tenant: string): void
  audit<T>(tenant: string, change: () => Promise<T>): Promise<T>
}
interface Document {
  version: 1
  tenant: string
  account: string
  revision: number
  updated: string
  owner: string
  coverage: AzureCoverage
  policy: AzureDesktopPolicy
}
interface Snapshot { document: Document; etag: string }
interface Enrollment extends Snapshot { identity: string; replaced?: boolean; publisher?: true }
type Problem = NonNullable<AzureSettingsStatus["problem"]>
class SyncError extends Error {
  constructor(readonly problem: Problem) { super(problem) }
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const key = (tenant: string, account: string) => `azureBackupChoices.${tenant}.${account}`
const validAccount = (account: string) => /^[a-z0-9]{3,24}$/.test(account)
const validTag = (etag: unknown): etag is string => typeof etag === "string" && /^"[^"\s,]{1,128}"$/.test(etag)
const maxBytes = 64 * 1024

// Keep the wire identifiers intact even when this build cannot interpret them. A
// renamed folder and one introduced by a newer build are indistinguishable here.
function identifiers<T extends string>(values: readonly T[]): T[] {
  if (!Array.isArray(values) || values.some(id => typeof id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(id)) ||
    new Set(values).size !== values.length) throw new SyncError("invalid")
  return [...values]
}

function wireCoverage(input: AzureCoverage): AzureCoverage {
  const services = identifiers(input.selection.services)
  const areas = Object.fromEntries(services.map(id => [id, identifiers(input.selection.areas![id]!)]))
  if (!services.length || MODULES.some(m => !m.switchable && !services.includes(m.id))) throw new SyncError("invalid")
  return { scope: { excluded: identifiers(input.scope.excluded) }, selection: { services, areas } }
}

function sameCoverage(a: AzureCoverage | undefined, b: AzureCoverage | undefined) {
  const sorted = (v: AzureCoverage) => ({
    excluded: [...v.scope.excluded].sort(), services: [...v.selection.services].sort(),
    areas: Object.fromEntries(Object.entries(v.selection.areas ?? {}).map(([id, ids]) => [id, [...ids].sort()])),
  })
  return a && b ? isDeepStrictEqual(sorted(a), sorted(b)) : a === b
}

function recognizedCoverage(input: AzureCoverage): AzureCoverage {
  const scope = normalizeScope(input.scope)
  const services = MODULES.filter(m => !m.switchable || input.selection.services.includes(m.id))
  const selection = {
    services: services.map(m => m.id),
    areas: Object.fromEntries(services.map(m => [m.id,
      m.areas.filter(a => a.optIn && input.selection.areas?.[m.id]?.includes(a.id)).map(a => a.id)])),
  }
  return { scope, selection }
}

function checkedCoverage(input: AzureCoverage): AzureCoverage {
  const { scope, selection } = recognizedCoverage(input)
  if (!sameCoverage(input, { scope, selection })) throw new SyncError("update")
  if (!includedTypes(scope, selection).length) throw new SyncError("invalid")
  return { scope, selection }
}

function checkedPolicy(input: AzureDesktopPolicy, tenant: string): AzureDesktopPolicy {
  const { retentionDays, retentionMonths, retentionYears } = input
  const schedule = input.schedule === null ? null : normalizeSchedule(input.schedule)
  if ((schedule && schedule.tenantId !== tenant) || !Number.isInteger(retentionDays) || retentionDays < 0 || retentionDays > 3650 ||
    !validRetentionTier("retentionMonths", retentionMonths) || !validRetentionTier("retentionYears", retentionYears)) throw new SyncError("invalid")
  return { schedule, retentionDays, retentionMonths, retentionYears }
}

function checkedDocument(value: unknown, tenant: string, account: string): Document {
  try {
    const { revision, updated, owner, coverage, policy } = value as Document
    const result: Document = { version: 1, tenant, account, revision, updated, owner, coverage: wireCoverage(coverage), policy: checkedPolicy(policy, tenant) }
    if (Number.isSafeInteger(revision) && revision > 0 && isGuid(owner) && new Date(updated).toISOString() === updated &&
      isDeepStrictEqual(JSON.parse(JSON.stringify(result)), value)) return result
  } catch { /* Do not show blob contents, including arbitrary error text. */ }
  throw new SyncError("invalid")
}

/** A sync can never opt in to an area or switch off a service without review. */
function needsReview(from: AzureCoverage, to: AzureCoverage) {
  if (!isDeepStrictEqual(from.selection, to.selection)) return true
  return to.scope.excluded.some(folder => !from.scope.excluded.includes(folder))
}

/** The account and actor come from the connected profile. IPC supplies only a tenant and a reviewed decision. */
export class AzureSettings {
  private readonly confirmed = new Set<string>()
  private readonly working = new Set<string>()
  private readonly problems = new Map<string, Problem>()
  constructor(private readonly options: Options) {}

  private saved(tenant: string, account: string): Enrollment | undefined {
    try {
      const text = this.options.store.get(key(tenant, account))
      if (text === null) return undefined
      const { identity, etag, document, replaced, publisher } = JSON.parse(text) as Enrollment
      if (publisher !== undefined && (publisher !== true || replaced || !this.own(tenant, account, document))) throw new SyncError("damaged")
      if (replaced !== undefined && replaced !== true) throw new SyncError("damaged")
      if (typeof identity === "string" && /^[a-f0-9]{64}$/.test(identity) && validTag(etag)) {
        return { identity, etag, document: checkedDocument(document, tenant, account), replaced, publisher }
      }
    } catch { /* Only an absent entry means opted out. */ }
    throw new SyncError("damaged")
  }

  private own(tenant: string, account: string, doc: Document) {
    return this.options.store.get(key(tenant, account) + ".profile") === doc.owner
  }

  /** Editors can outlive a background pull. Bind a save to the choices the admin actually saw. */
  scopeVersion(id: string): string | undefined {
    const tenant = id.toLowerCase()
    const connection = this.options.connection(tenant)
    if (!connection || !validAccount(connection.account) || !this.status(tenant, connection.account).enabled) return undefined
    return digest([tenant, connection, this.options.scopes.get(tenant).scope, this.options.modules.selection(tenant)])
  }

  /** A joined profile never starts a second desktop schedule or prunes the owner's Azure history. */
  follower(tenant: string, account: string | undefined) {
    if (!account || !validAccount(account)) return false
    const id = tenant.toLowerCase()
    const status = this.status(id, account)
    return status.enabled && !status.owner
  }

  localStatus(id: string): AzureLocalStatus {
    if (!isGuid(id)) throw new Error("Choose a tenant.")
    const tenant = id.toLowerCase()
    const account = this.options.connection(tenant)?.account
    if (!account || !validAccount(account)) return { account: "", enabled: false, owner: false }
    const { enabled, owner, problem } = this.status(tenant, account)
    return { account, enabled, owner, problem }
  }

  private disconnect(tenant: string, account: string) {
    const name = key(tenant.toLowerCase(), account)
    this.options.store.set(name + ".previous", "yes")
    this.options.store.delete(name)
    this.problems.delete(tenant.toLowerCase())
  }

  private status(tenant: string, account: string): AzureSettingsStatus {
    try {
      const saved = this.saved(tenant, account)
      const current = saved?.document
      if (saved?.replaced) return { account, enabled: true, owner: false, problem: "replaced" }
      return {
        account, enabled: !!current, owner: !!current && this.own(tenant, account, current),
        revision: current?.revision, updated: current?.updated, policy: current?.policy, problem: this.problems.get(tenant),
      }
    } catch {
      return { account, enabled: true, owner: false, problem: "damaged" }
    }
  }

  /** All due profiles share one deadline, including token acquisition and service checks.
   * A closed-app launch reads ownership only. Interactive sync handles edits and reviews. */
  async refreshDue(tenants: string[]) {
    this.confirmed.clear()
    const due = tenants.filter(id => this.localStatus(id).owner)
    if (!due.length) return []
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.allSettled(due.map(async id => {
          if (this.options.canRefresh && !await this.options.canRefresh(id)) return
          if (!controller.signal.aborted) await this.run(id, { action: "refresh" }, controller.signal)
        })),
        new Promise<void>(resolve => {
          timer = setTimeout(() => { controller.abort(); resolve() }, 5_000)
        }),
      ])
    } finally { clearTimeout(timer) }
    return due.filter(id => {
      const status = this.localStatus(id)
      return status.owner && !this.confirmed.has(key(id.toLowerCase(), status.account))
    })
  }

  holdClosedAppCleanup(id: string, account: string) {
    const tenant = id.toLowerCase()
    return validAccount(account) && this.status(tenant, account).enabled && !this.confirmed.has(key(tenant, account))
  }

  /** Background work does not acquire tokens or contact storage until this profile explicitly joins. */
  async tick(tenants: string[]) {
    for (const tenant of tenants) {
      if (!isGuid(tenant)) continue
      const id = tenant.toLowerCase()
      const account = this.options.connection(id)?.account
      if (!account || !validAccount(account) || this.working.has(id)) continue
      const status = this.status(id, account)
      if (!status.enabled || status.problem === "damaged" || status.problem === "replaced") continue
      if (this.options.canRefresh && !await this.options.canRefresh(id).catch(() => false)) continue
      await this.run(id, { action: "refresh" })
    }
  }

  async run(id: string, request: AzureSettingsAction, deadline?: AbortSignal): Promise<AzureSettingsStatus> {
    if (!isGuid(id)) throw new Error("Choose a tenant.")
    if (!request || !["status", "review", "refresh", "disconnect", "accept", "publish"].includes(request.action)) {
      throw new Error("Choose an Azure settings action.")
    }
    const tenant = id.toLowerCase()
    const connection = this.options.connection(tenant)
    if (!connection || !validAccount(connection.account)) return { account: "", enabled: false, owner: false, problem: "access" }
    const { account } = connection
    if (request.action === "status") return this.status(tenant, account)
    if (this.working.has(tenant)) return { ...this.status(tenant, account), problem: "busy" }
    this.working.add(tenant)
    try {
      if (request.action === "disconnect") {
        this.disconnect(tenant, account)
        return this.status(tenant, account)
      }
      return await this.exchange(tenant, connection, request, deadline)
    } catch (error) {
      const problem = error instanceof SyncError ? error.problem : "access"
      this.problems.set(tenant, problem)
      const status = this.status(tenant, account)
      return status.problem === "damaged" ? status : { ...status, problem }
    } finally { this.working.delete(tenant) }
  }

  private async exchange(tenant: string, connection: Connection, request: AzureSettingsAction, deadline?: AbortSignal): Promise<AzureSettingsStatus> {
    const { account, clientId, homeAccountId } = connection
    const { store, scopes, modules } = this.options
    const name = key(tenant, account)
    const saved = this.saved(tenant, account)
    const identity = digest([tenant, clientId, homeAccountId])
    if (request.action === "refresh" && !saved) return this.status(tenant, account)
    if (!isGuid(clientId) || !homeAccountId) throw new SyncError("access")
    if (saved && identity !== saved.identity) throw new SyncError("changed")
    let original = store.get(name)
    const check = () => {
      deadline?.throwIfAborted()
      if (store.get(name) !== original || !isDeepStrictEqual(connection, this.options.connection(tenant))) throw new SyncError("changed")
    }
    const token = await this.options.token(tenant, clientId)
    const url = `https://${account}.blob.core.windows.net/tenant-metadata`
    const path = `/${tenant}/backup-settings.json`
    const send = async (suffix: string, method: "GET" | "PUT", headers?: Record<string, string>, body?: string) => {
      deadline?.throwIfAborted()
      await this.options.authorize(tenant)
      check()
      return this.options.fetch(url + suffix, {
        method, redirect: "error", cache: "no-store", signal: deadline ?? AbortSignal.timeout(15_000), body,
        headers: { Authorization: "Bearer " + token, "x-ms-date": new Date().toUTCString(), "x-ms-version": "2021-12-02", ...headers },
      })
    }
    const read = async (): Promise<Snapshot | null> => {
      const response = await send(path, "GET")
      const etag = response.headers.get("etag")
      if (response.status === 404 && ["BlobNotFound", "ContainerNotFound"].includes(response.headers.get("x-ms-error-code") ?? "")) return null
      if (response.status !== 200 || !validTag(etag)) throw new SyncError("access")
      const data = await readJsonCapped(response, maxBytes)
      if (data.kind !== "json") throw new SyncError("invalid")
      const document = checkedDocument(data.value, tenant, account)
      let coverage: AzureCoverage | undefined
      try { coverage = checkedCoverage(document.coverage) }
      catch (error) {
        if (!(error instanceof SyncError) || error.problem !== "update") throw error
      }
      check()
      if (saved && !saved.replaced && saved.document.owner !== document.owner) {
        // A new publisher starts a new revision sequence. Stop cleanup even for
        // jobs already in progress, before exposing a review or waiting for idle.
        store.set(name, JSON.stringify({ identity, document, etag, replaced: true }))
        this.options.replaced?.(tenant)
        throw new SyncError("replaced")
      }
      if (!coverage) throw new SyncError("update")
      if (saved && !saved.replaced && (document.revision < saved.document.revision ||
        (document.revision === saved.document.revision && !isDeepStrictEqual(document, saved.document)))) throw new SyncError("rollback")
      return { etag, document }
    }
    const remote = await read()
    check()
    if (saved && !remote) throw new SyncError("missing")
    if (saved?.replaced && request.action !== "review" && request.action !== "accept") throw new SyncError("replaced")
    if (saved && remote && !saved.replaced && remote.document.revision === saved.document.revision && remote.etag !== saved.etag) {
      // Restoring the same blob changes its ETag. Keep the local baseline in step
      // without changing coverage or publishing anything during a closed-app run.
      saved.etag = remote.etag
      original = JSON.stringify(saved)
      store.set(name, original)
    }
    const owner = !remote || this.own(tenant, account, remote.document)
    if (deadline) {
      if (saved && remote && owner) this.confirmed.add(name)
      return this.status(tenant, account)
    }
    // An obsolete baseline cannot establish which side changed. Only a reviewed
    // acceptance may replace it, even when today's local and remote choices match.
    const obsolete = !!saved && !saved.replaced && !sameCoverage(saved.document.coverage, recognizedCoverage(saved.document.coverage))
    const local = checkedCoverage({ scope: scopes.get(tenant).scope, selection: modules.selection(tenant) })
    const personal = checkedPolicy(this.options.policy(tenant), tenant)
    const policy = owner ? personal : remote!.document.policy
    const review = digest([identity, account, local, personal, remote?.etag, saved?.etag])
    const preview = (problem?: Problem): AzureSettingsStatus => ({
      ...this.status(tenant, account), owner, problem, revision: remote?.document.revision, updated: remote?.document.updated,
      preview: { id: review, acceptOnly: saved?.replaced || obsolete, republish: !remote && !!store.get(name + ".previous"), local, remote: remote?.document.coverage, policy },
    })
    if (!owner && personal.schedule?.enabled) throw new SyncError("schedule")
    if (request.action === "review") return preview()
    const automatic = request.action === "refresh"
    if (!automatic && (!("review" in request) || request.review !== review)) throw new SyncError("changed")
    const same = sameCoverage(remote?.document.coverage, local)
    const editedHere = !sameCoverage(saved?.document.coverage, local)
    const editedThere = !sameCoverage(saved?.document.coverage, remote?.document.coverage)
    if (obsolete && request.action === "publish") throw new SyncError("review")
    if (automatic && (obsolete || (!same && editedThere && (editedHere || needsReview(local, remote!.document.coverage))))) {
      this.problems.set(tenant, "review")
      return preview("review")
    }
    const accept = request.action === "accept" || (automatic && !same && editedThere)
    const publish = request.action === "publish" || (automatic && !accept && (!same || !isDeepStrictEqual(policy, remote?.document.policy)))
    if ((!automatic && !accept && !publish) || (accept && !remote) || (publish && remote && !saved)) throw new SyncError("changed")
    if (!publish && !accept && saved?.etag === remote?.etag) {
      this.problems.delete(tenant)
      return this.status(tenant, account)
    }
    if (this.options.busy(tenant)) throw new SyncError("busy")
    const commit = async () => {
      check()
      let next = remote
      if (publish) {
        const profile = name + ".profile"
        if (!remote) store.set(profile, randomUUID())
        const document: Document = {
          version: 1, tenant, account, revision: (remote?.document.revision ?? 0) + 1,
          updated: new Date().toISOString(), owner: remote?.document.owner ?? store.get(profile)!,
          coverage: local, policy,
        }
        const body = JSON.stringify(document)
        if (Buffer.byteLength(body) > maxBytes || !Number.isSafeInteger(document.revision)) throw new SyncError("invalid")
        const write = () => send(path, "PUT", {
          "x-ms-blob-type": "BlockBlob", "Content-Type": "application/json",
          ...(remote ? { "If-Match": remote.etag } : { "If-None-Match": "*" }),
        }, body)
        let result = await write()
        if (!remote && result.status === 404 && result.headers.get("x-ms-error-code") === "ContainerNotFound") {
          const created = await send("?restype=container", "PUT")
          if (!created.ok && created.headers.get("x-ms-error-code") !== "ContainerAlreadyExists") throw new SyncError("access")
          result = await write()
        }
        if (result.status === 412 || result.status === 409) throw new SyncError("changed")
        if (result.status !== 201) throw new SyncError("access")
        next = await read()
        if (!next || next.etag !== result.headers.get("etag") || !isDeepStrictEqual(next.document, document)) throw new SyncError("changed")
      }
      check()
      if (!next) throw new SyncError("changed")
      if (this.options.busy(tenant)) throw new SyncError("busy")
      // Re-read the profile after network I/O. An edit during publication remains an unsent local change.
      if (!owner && this.options.policy(tenant).schedule?.enabled) throw new SyncError("schedule")
      if (accept && !isDeepStrictEqual(local, { scope: scopes.get(tenant).scope, selection: modules.selection(tenant) })) throw new SyncError("changed")
      store.setMany({
        ...(accept && !same ? {
          ...modules.selectionEntries(tenant, next.document.coverage.selection),
          ...scopes.scopeEntries(tenant, next.document.coverage.scope),
        } : {}),
        [name]: JSON.stringify({ ...next, identity, publisher: owner || undefined }),
      })
      this.problems.delete(tenant)
      if (accept && !same) this.options.changed(tenant)
      return this.status(tenant, account)
    }
    return publish || accept ? this.options.audit(tenant, commit) : commit()
  }
}
