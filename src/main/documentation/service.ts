import { LiveDocumentation, type SavedFileHandler } from "./live"
import type { LiveExportProgress, LiveProgress } from "../../shared/documentation"
import { DocumentationError } from "./errors"
import { randomUUID } from "node:crypto"
import { z } from "zod"
import type { DocumentFormat, DocumentPreview, DocumentRequest, EvidenceRequest } from "../../shared/documentation"
import { allows, PlanRequired, type Plan } from "../../shared/plans"
import { isGuid } from "../../shared/security"
import { assertStorageAccountName } from "../../shared/storage-account"
import { localStorageAccountName } from "../../shared/constants"
import { mainAuditSink } from "../api/audit-sink"
import { operationAudit } from "../api/operation-audit"
import { canRead, type FeatureDeps, type TenantProfile } from "../features/deps"
import { isLocalAccount, withRouteTenant } from "../storage/blob-emulator"
import type { KeyValueStore } from "../storage/secure-store"
import { compareDocuments, documentPartial } from "./compare"
import { buildEvidence, packEvidence } from "./evidence"
import { digestOf, publishDocument } from "./files"
import { readDocument } from "./reader"
import { renderDocument } from "./render"
import { DocumentationScheduler } from "./scheduler"
import { openSources, sourceHistory, type SourceContext } from "./storage"
import { documentRequest, evidenceBatch, evidenceRequest, tenantSchema } from "./validation"

type Request = DocumentRequest | EvidenceRequest
type Format = DocumentFormat | "zip"
interface Context {
  scheduledView?: (tenant: string, folders?: string[]) => Promise<string | undefined>
  access?: (tenant: string, evidence: boolean, folders?: string[]) => Promise<void>
  deps: FeatureDeps
  appStore: KeyValueStore
  encrypted: boolean
  fetch: typeof fetch
  token: (profile: TenantProfile) => Promise<string>
  destination: (name: string, format: Format) => Promise<string | undefined>
  backupFolder?: () => string
  folder: () => Promise<string | undefined>
}
interface Binding {
  tenant: TenantProfile
  plan: Plan
  identity: string
}
interface Ticket {
  request: Request
  identity: string
  generatedAt: string
  hash: string
  pendingAtPreview: number | null
  partial: boolean
  expires: number
}

type Purpose = "document" | "compare" | "schedule" | "evidence"
const purpose = (request: Request): Purpose => "frameworks" in request ? "evidence" : request.compareTo ? "compare" : "document"
const paid = { compare: "documentationComparison", schedule: "scheduledDocumentation", evidence: "periodEvidence" } as const
const one = z.string().refine(isGuid)
const stale = () => new DocumentationError("The tenant, plan or source changed. Preview the report again.")

// Queue state describes the preview instant. A background delivery before Save
// must not invalidate an otherwise identical set of retained facts.
function previewQueue(request: Request) {
  if ("frameworks" in request) {
    try { return mainAuditSink()?.pendingForTenant(request.tenantId) ?? null }
    catch { /* Queue state remains unknown. */ }
  }
  return null
}

/** The renderer holds only a one-use capability and section counts. Resolve the
 * source again after the native dialog closes and compare to the user's preview. */
export class DocumentationService {
  private tickets = new Map<string, Ticket>()
  private jobs = new Map<string, { controller: AbortController, tenants: string[] }>()
  private readonly live: LiveDocumentation
  readonly scheduler: DocumentationScheduler

  constructor(private readonly io: Context) {
    this.live = new LiveDocumentation(io)
    this.scheduler = new DocumentationScheduler({
      deps: io.deps, store: io.appStore, choose: io.folder, backupFolder: io.backupFolder,
      authorize: async (id, folders) => {
        const view = io.scheduledView ? await io.scheduledView(id, folders) : await io.access?.(id, false, folders)
        if (!io.encrypted) throw new DocumentationError("Encrypted application storage is required for scheduled documentation.")
        const { tenant } = await this.bind(id, "schedule")
        // Preserve the existing direct binding. A change of projection also
        // pauses publication, even if the profile can still read the folder.
        return JSON.stringify([tenant.storageAccountName, tenant.clientId, ...(view ? [view] : [])])
      },
      read: async (id, backup, folders) => {
        await io.access?.(id, false, folders)
        const binding = await this.bind(id, "schedule")
        return this.sources(binding, AbortSignal.timeout(300_000), ({ storage }) =>
          readDocument(storage, backup, folders, io.deps.now().toISOString(), io.deps.appVersion?.() ?? "unknown"))
      },
    })
  }

  private async bind(id: string, action: Purpose): Promise<Binding> {
    const { deps } = this.io
    const tenant = deps.tenant(id)
    if (!tenant || tenant.tenantId.toLowerCase() !== id || !canRead(deps, id)) throw new DocumentationError("Choose a connected tenant.")
    assertStorageAccountName(tenant.storageAccountName)
    const local = isLocalAccount(tenant.storageAccountName)
    if (local && tenant.storageAccountName !== localStorageAccountName(id)) throw new DocumentationError("The selected storage belongs to another tenant.")
    const plan = await deps.plan(id)
    if (!plan) throw new DocumentationError("This tenant is not covered by the active plan.")
    if (!local && !allows(plan, "azureStorage")) throw new PlanRequired("azureStorage")
    if (action !== "document" && !allows(plan, paid[action])) throw new PlanRequired(paid[action])
    const identity = digestOf(JSON.stringify([id, tenant.storageAccountName, tenant.clientId, plan, deps.actor(id)?.id, deps.reads?.(id)]))
    return { tenant, plan, identity }
  }

  private sources<T>(binding: Binding, signal: AbortSignal, read: (context: SourceContext) => Promise<T>): Promise<T> {
    const { tenant } = binding
    const { tenantId, storageAccountName } = tenant
    const run = () => withRouteTenant(tenantId, async () => {
      signal.throwIfAborted()
      const token = isLocalAccount(storageAccountName) ? "" : await this.io.token(tenant)
      return read(openSources(tenant, token, this.io.fetch, signal))
    }, storageAccountName)
    return this.io.deps.withTenantConnection ? this.io.deps.withTenantConnection(tenantId, run) : run()
  }

  private async assemble(request: Request, binding: Binding, generatedAt: string, signal: AbortSignal, pendingAtPreview: number | null) {
    const { deps, appStore } = this.io
    return this.sources(binding, signal, async ({ storage, audit }) => {
      const read = (id: string, folders?: string[]) =>
        readDocument(storage, id, folders, generatedAt, deps.appVersion?.() ?? "unknown", "frameworks" in request ? "evidence" : "document")
      if ("frameworks" in request) {
        const { sources, incomplete } = await sourceHistory(deps, request.tenantId)
        const result = await buildEvidence({ request, generatedAt, pendingAtPreview, sources, deps, storage, appStore, audit, read })
        if (incomplete) {
          result.document.warnings.push("Some backup history could not be verified and is excluded.")
          const coverage = JSON.parse(result.files["coverage.json"]!)
          coverage.warnings = result.document.warnings
          result.files["coverage.json"] = JSON.stringify(coverage)
        }
        return result
      }
      const after = await read(request.backupId, request.folders)
      const document = request.compareTo ? compareDocuments(await read(request.compareTo, request.folders), after) : after
      return { document, files: undefined }
    })
  }

  private running<T>(key: string, tenants: string[], run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return this.withJob(key, tenants, (_, startProcessing) => run(startProcessing()))
  }

  private async withJob<T>(key: string, tenants: string[], run: (signal: AbortSignal, startProcessing: () => AbortSignal) => Promise<T>,
    timeout = 600_000): Promise<T> {
    if (this.jobs.has(key) || this.jobs.size >= 3) throw new DocumentationError("Another report is being prepared. Try again.")
    const job = new AbortController()
    this.jobs.set(key, { controller: job, tenants })
    try { return await run(job.signal, () => AbortSignal.any([job.signal, AbortSignal.timeout(timeout)])) }
    finally { this.jobs.delete(key) }
  }

  private async prepare(requests: Request[], job: string) {
    one.parse(job)
    const now = this.io.deps.now()
    for (const [id, ticket] of this.tickets) if (ticket.expires <= now.getTime()) this.tickets.delete(id)
    if (this.tickets.size + requests.length > 40) throw new DocumentationError("Close previous previews before making more reports.")
    return this.running(job, requests.map(request => request.tenantId), async signal => {
      const bindings = []
      for (const request of requests) bindings.push(await this.bind(request.tenantId, purpose(request)))
      const generatedAt = now.toISOString()
      const previews: DocumentPreview[] = []
      const pending = new Map<string, Ticket>()
      for (const [index, request] of requests.entries()) {
        const binding = bindings[index]!
        const pendingAtPreview = previewQueue(request)
        const result = await this.assemble(request, binding, generatedAt, signal, pendingAtPreview)
        const { document } = result
        const handle = randomUUID()
        const partial = documentPartial(document)
        const hash = digestOf(JSON.stringify(result))
        pending.set(handle, { request, generatedAt, pendingAtPreview, hash, identity: binding.identity, partial, expires: this.io.deps.now().getTime() + 15 * 60_000 })
        previews.push({ handle, partial, capturedAt: document.capturedAt, backupId: document.backupId, warnings: document.warnings,
          sections: document.sections.map(({ items, ...facts }) => ({ ...facts, count: facts.observations?.count ?? items.length })) })
      }
      for (const ticket of pending.values()) await this.check(ticket, signal)
      signal.throwIfAborted()
      if (this.tickets.size + pending.size > 40) throw new DocumentationError("Close previous previews before making more reports.")
      for (const [handle, ticket] of pending) this.tickets.set(handle, ticket)
      return previews
    })
  }

  async collect(input: string, workloads: unknown, job: string, progress: (event: LiveProgress) => void = () => {}) {
    const tenantId = tenantSchema.parse(input)
    // Allow paged inventories and per-policy detail calls to outlive the
    // normal rendering timeout. The selection lifetime starts after collection.
    return this.withJob(one.parse(job), [tenantId], (_, startProcessing) =>
      this.live.collect(tenantId, workloads, job, startProcessing(), progress), 30 * 60_000)
  }

  async searchSettings(handle: string, query: unknown) {
    return this.live.searchSettings(one.parse(handle), z.string().max(200).trim().min(1).parse(query))
  }

  async exportLive(handle: string, indexes: unknown, format: unknown, job: string, progress?: (event: LiveExportProgress) => void) {
    return this.withJob(one.parse(job), [this.live.tenantFor(one.parse(handle))], (signal, startProcessing) =>
      this.live.save(handle, indexes, format, job, signal, startProcessing, progress))
  }

  savedFile(handle: string, job: string, action: unknown, use: SavedFileHandler) {
    const command = z.enum(["open", "send", "reveal"]).parse(action)
    return this.live.savedFile(one.parse(handle), one.parse(job), command, use)
  }

  async preview(input: unknown, job: string) {
    return (await this.prepare([documentRequest.parse(input)], job))[0]!
  }
  async evidence(input: unknown, job: string) {
    return (await this.prepare([evidenceRequest.parse(input)], job))[0]!
  }
  evidenceBatch(input: unknown, job: string) {
    return this.prepare(evidenceBatch.parse(input), job)
  }
  cancel(id: string) {
    this.jobs.get(id)?.controller.abort()
    this.tickets.delete(id)
    if (typeof id === "string" && id) this.live.cancel(id)
  }
  clear(changedTenant?: string) {
    const tenant = isGuid(changedTenant) ? changedTenant.toLowerCase() : undefined
    this.live.clearTenant(tenant)
    for (const [handle, ticket] of this.tickets) {
      if (!tenant || ticket.request.tenantId === tenant) this.tickets.delete(handle)
    }
    for (const { controller, tenants } of this.jobs.values()) {
      if (!tenant || tenants.includes(tenant)) controller.abort()
    }
  }

  private async check(ticket: Ticket, signal: AbortSignal) {
    signal.throwIfAborted()
    await this.io.access?.(ticket.request.tenantId, "frameworks" in ticket.request, "folders" in ticket.request ? ticket.request.folders : undefined)
    const binding = await this.bind(ticket.request.tenantId, purpose(ticket.request))
    signal.throwIfAborted()
    if (ticket.expires <= this.io.deps.now().getTime() || ticket.identity !== binding.identity) throw stale()
    return binding
  }

  async save(handle: string, format: Format, acknowledged: boolean) {
    const ticket = this.tickets.get(one.parse(handle))
    if (!ticket) throw stale()
    const { request } = ticket
    const evidence = "frameworks" in request
    if (evidence ? format !== "zip" : format !== "pdf" && format !== "docx") throw new DocumentationError("Choose a supported report format.")
    if (ticket.partial && acknowledged !== true) throw new DocumentationError("Review and confirm the coverage warnings first.")
    this.tickets.delete(handle)
    return this.withJob(handle, [request.tenantId], async (cancellation, startProcessing) => {
      const tenant = request.tenantId
      let signal = cancellation
      await this.check(ticket, signal)
      const record = operationAudit(tenant, evidence ? "Export period evidence" : "Export tenant documentation", { format }, undefined, evidence ? undefined : request.backupId)
      try {
        const label = evidence ? "evidence-" + request.start + "-" + request.end : (request.compareTo ? "comparison-" : "") + request.backupId
        const path = await this.io.destination("TenuVault-" + tenant + "-" + label + "." + format, format)
        if (!path) { record("cancelled"); return { saved: false } }
        signal = startProcessing()
        const binding = await this.check(ticket, signal)
        const result = await this.assemble(request, binding, ticket.generatedAt, signal, ticket.pendingAtPreview)
        if (digestOf(JSON.stringify(result)) !== ticket.hash) throw stale()
        // The existing branding preference is machine-wide. A customer evidence ZIP
        // must never inherit another customer's logo or prepared-by field.
        const branding = !evidence && allows(binding.plan, "pdfBranding") ? await this.io.deps.pdfBranding?.(tenant) : undefined
        const pdf = await renderDocument(result.document, format === "zip" ? "pdf" : format, branding, signal,
          evidence ? "Audit evidence" : request.compareTo ? "Documented changes" : "Tenant documentation")
        const file = result.files ? await packEvidence({ document: result.document, files: result.files }, pdf) : { bytes: pdf, digest: undefined }
        await publishDocument(path, format, file.bytes, async () => { await this.check(ticket, signal) }, undefined, this.io.encrypted ? this.io.appStore : undefined)
        record(ticket.partial ? "partial" : "succeeded", { manifestSha256: file.digest })
        return { saved: true, digest: file.digest }
      } catch (error) {
        record(signal.aborted ? "cancelled" : "failed")
        throw error
      }
    })
  }

  async retry(id: string) {
    const tenant = tenantSchema.parse(id)
    await this.bind(tenant, "schedule")
    await this.scheduler.reconcile(tenant, true)
    return this.scheduler.status(tenant)
  }

  async sync(id?: string, completed?: string) {
    for (const tenant of id ? [id] : this.io.deps.tenants()) {
      try { await this.scheduler.reconcile(tenant, false, completed) } catch { /* Backup results and other tenants are independent. */ }
    }
  }
}
