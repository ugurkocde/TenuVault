import { randomUUID } from "node:crypto"
import { setImmediate } from "node:timers/promises"
import { z } from "zod"
import type { DocumentFormat, LiveDocument, LiveExportProgress, LivePreview, LiveProgress, SavedFileAction, SavedFileResult } from "../../shared/documentation"
import { allows } from "../../shared/plans"
import { operationAudit } from "../api/operation-audit"
import { canRead, withTenantConnection, type FeatureDeps } from "../features/deps"
import type { KeyValueStore } from "../storage/secure-store"
import { withAbort } from "../with-abort"
import { isUnsafeText } from "./credential-filter"
import { DocumentationError } from "./errors"
import { digestOf, matchingDocument, publishDocument } from "./files"
import { collectEntra } from "./live-entra"
import { collectIntune } from "./live-intune"
import { liveReader } from "./live-reader"
import { renderLiveDocument } from "./live-render"

const liveFolders = (doc: LiveDocument) => [...new Set(doc.sections.map(section => section.workload === "intune" ? "DeviceConfigurations" : "ConditionalAccessPolicies"))]
const workloads = z.array(z.enum(["intune", "entra"])).min(1).max(2).refine(values => new Set(values).size === values.length)
const selection = z.array(z.number().int().nonnegative()).min(1).max(25_000)
const expired = () => new DocumentationError("The configuration list expired or the connection changed. Load configurations again.")
const ttl = 30 * 60_000
export type VerifySavedFile = () => Promise<"ok" | "failed" | "unavailable">
export type SavedFileHandler = (path: string, action: SavedFileAction, verify: VerifySavedFile) => Promise<SavedFileResult>

interface Context {
  access?: (tenant: string, evidence: boolean, folders?: string[]) => Promise<void>
  deps: FeatureDeps
  appStore: KeyValueStore
  encrypted: boolean
  destination: (name: string, format: DocumentFormat) => Promise<string | undefined>
}
interface Collection {
  handle: string
  identity: string
  expires: number
  document: LiveDocument
  count: number
  saved?: { job: string; path: string; digest: string; checking?: AbortController }
}

const withheld = new Set(["Value withheld", "Masked", "Unsupported setting", "Not documented", "Not fully captured"])

// The picker receives names and counts only. Keep the redacted fields in memory
// so a second Graph read cannot change what was selected during a save dialog.
export class LiveDocumentation {
  private current?: Collection
  private timer?: ReturnType<typeof setTimeout>

  constructor(private readonly io: Context) {}

  tenantFor(handle: string) {
    if (!this.current || this.current.handle !== handle) throw expired()
    return this.current.document.tenantId
  }

  clearTenant(tenantId?: string) {
    if (!tenantId || this.current?.document.tenantId === tenantId) this.clear()
  }

  clear(handle?: string) {
    if (handle && this.current?.handle !== handle) return
    clearTimeout(this.timer)
    this.current?.saved?.checking?.abort()
    this.current = undefined
  }

  cancel(id: string) {
    const saved = this.current?.saved
    if (saved?.job === id) saved.checking?.abort()
    this.clear(id)
  }

  private async bind(id: string, signal?: AbortSignal) {
    const { deps } = this.io
    const tenant = deps.tenant(id)
    if (!tenant || tenant.tenantId.toLowerCase() !== id || !canRead(deps, id)) throw new DocumentationError("Choose a connected tenant.")
    const plan = signal ? await withAbort(() => deps.plan(id), signal) : await deps.plan(id)
    if (!plan) throw new DocumentationError("This tenant is not covered by the active plan.")
    const identity = JSON.stringify([id, tenant.name, tenant.clientId, plan, deps.actor(id)?.id, deps.reads?.(id)])
    return { tenant, plan, identity }
  }

  async collect(tenantId: string, requested: unknown, job: string, signal: AbortSignal, progress: (event: LiveProgress) => void): Promise<LivePreview> {
    const scope = workloads.parse(requested)
    const { deps } = this.io
    const { tenant, identity } = await this.bind(tenantId, signal)
    const sections: LiveDocument["sections"] = []
    await withTenantConnection(deps, tenantId, async () => {
      // Token acquisition can stall before the first GET. Keep cancellation
      // outside the sign-in error mapping so it remains an AbortError.
      const graph = await withAbort(() => deps.graph(tenantId).catch(() => {
        throw new DocumentationError("Could not connect to Microsoft Graph. Check your sign-in and try again.")
      }), signal)
      for (const workload of scope) {
        signal.throwIfAborted()
        const reader = liveReader(tenantId, graph, signal, event => {
          if (!signal.aborted) progress({ job, workload, ...event })
        })
        const result = await (workload === "intune" ? collectIntune : collectEntra)(reader)
        for (const section of result) sections.push({ ...section, workload })
      }
    })
    signal.throwIfAborted()
    await this.io.access?.(tenantId, false, scope.map(workload => workload === "intune" ? "DeviceConfigurations" : "ConditionalAccessPolicies"))
    if ((await this.bind(tenantId, signal)).identity !== identity) throw expired()
    signal.throwIfAborted()
    let count = 0
    const handle = randomUUID()
    const collectedAt = deps.now().toISOString()
    const preview = sections.map(({ workload, label, status, warnings, items, selectedFieldsOnly }) => ({
      workload, label, status, warnings, selectedFieldsOnly,
      items: items.map(item => ({
        index: count++, name: item.name, settings: item.fields.filter(field => !field.coverage).length,
        assignments: item.assignments.filter(target => target !== "Assignments not fully captured").length,
        ...(item.omitted && { omitted: item.omitted }),
      })),
    }))
    if (count > 25_000) throw new DocumentationError("Too many configurations. Load one workload at a time.")
    const document = { tenantId, tenantName: tenant.name, collectedAt, generatedAt: collectedAt, sections }
    this.clear()
    this.current = { handle, identity, document, count, expires: deps.now().getTime() + ttl }
    this.timer = setTimeout(() => this.clear(handle), ttl)
    this.timer.unref()
    return { handle, collectedAt, sections: preview }
  }

  // Match only the printable projection, never raw Graph data, assignments,
  // reference keys or even the labels of settings whose values were withheld.
  async searchSettings(handle: string, query: string) {
    const ticket = this.current
    if (!ticket || ticket.handle !== handle || ticket.expires <= this.io.deps.now().getTime()) throw expired()
    await this.io.access?.(ticket.document.tenantId, false, liveFolders(ticket.document))
    const search = query.toLowerCase()
    const hits: number[] = []
    let index = 0
    for (const section of ticket.document.sections) for (const item of section.items) {
      if (item.fields.some(({ label, value, coverage, empty, referenceId }) => {
        if (coverage || empty || referenceId !== undefined || withheld.has(value)) return false
        const shown = value === "true" ? "yes" : value === "false" ? "no" : value
        return (`${label}: ${shown}`.toLowerCase().includes(search) || value.toLowerCase().includes(search))
          && !isUnsafeText(label) && !isUnsafeText(value)
      })) hits.push(index)
      if (++index % 256 === 0) {
        await setImmediate()
        if (ticket !== this.current) throw expired()
      }
    }
    await this.io.access?.(ticket.document.tenantId, false, liveFolders(ticket.document))
    const binding = await this.bind(ticket.document.tenantId, AbortSignal.timeout(30_000))
    if (ticket !== this.current || binding.identity !== ticket.identity || ticket.expires <= this.io.deps.now().getTime()) throw expired()
    return hits
  }

  // The renderer only knows the preview and export IDs. A path never crosses IPC.
  async savedFile(handle: string, job: string, action: SavedFileAction, use: SavedFileHandler): Promise<SavedFileResult> {
    const ticket = this.current
    const saved = ticket?.saved
    if (!ticket || ticket.handle !== handle || !saved || saved.job !== job) return "unavailable"
    if (saved.checking) return "failed"
    const controller = new AbortController()
    const current = () => this.current === ticket && ticket.saved === saved && ticket.expires > this.io.deps.now().getTime()
    const verify: VerifySavedFile = async () => {
      if (!current()) return "unavailable"
      await this.io.access?.(ticket.document.tenantId, false, liveFolders(ticket.document))
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])
      const binding = await this.bind(ticket.document.tenantId, signal).catch(() => undefined)
      if (!binding) return "failed"
      if (binding.identity !== ticket.identity) return "unavailable"
      try {
        const path = await withAbort(() => matchingDocument(saved.path, saved.digest, undefined, signal), signal)
        return path && current() ? "ok" : "unavailable"
      } catch (error) {
        // A locked file or a temporary read failure can be retried.
        return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "unavailable" : "failed"
      }
    }
    saved.checking = controller
    try {
      const status = await verify()
      if (!current()) return "unavailable"
      if (controller.signal.aborted) return "cancelled"
      return status === "ok" ? await use(saved.path, action, verify) : status
    } finally { saved.checking = undefined }
  }

  async save(handle: string, indexes: unknown, requested: unknown, job: string, cancellation: AbortSignal, startProcessing: () => AbortSignal,
    progress?: (event: LiveExportProgress) => void) {
    let signal = cancellation
    const ticket = this.current
    if (!ticket || ticket.handle !== handle) throw expired()
    const { document, count } = ticket
    const { tenantId } = document
    const { deps } = this.io
    const format = z.enum(["pdf", "docx"]).parse(requested)
    const selected = new Set(selection.parse(indexes))
    if ([...selected].some(index => index >= count)) throw new DocumentationError("Select configurations from the current list.")
    const report = (phase: LiveExportProgress["phase"], completed = 0) => {
      signal.throwIfAborted()
      progress?.({ job, phase, completed, total: selected.size })
    }
    const verify = async () => {
      signal.throwIfAborted()
      await this.io.access?.(tenantId, false, liveFolders(document))
      const binding = await this.bind(tenantId, signal)
      signal.throwIfAborted()
      if (ticket !== this.current || ticket.expires <= deps.now().getTime() || binding.identity !== ticket.identity) throw expired()
      return binding
    }
    await verify()
    // Use array positions from this specific collection. Duplicate names or Graph
    // IDs in different workloads must never select additional configurations.
    let index = 0
    const sections = document.sections.map(section => ({
      ...section, items: section.items.filter(() => selected.has(index++)),
    }))
    const included = new Set(sections.filter(section => section.items.length).map(section => section.workload))
    // Keep failed or incomplete reads that offered no selectable rows, but
    // never bring a deliberately deselected section or product into the file.
    const chosen = sections.filter((section, i) => section.items.length || (
      included.has(section.workload) && !document.sections[i]!.items.length && section.status !== "complete"
    ))
    const partial = chosen.some(section => section.status !== "complete" || section.warnings.length)
    const title = [included.has("intune") && "Intune", included.has("entra") && "Entra-ID"].filter(Boolean).join("-")
    const record = operationAudit(tenantId, "Export tenant documentation", { format, count: selected.size })
    try {
      report("destination")
      const path = await withAbort(() => this.io.destination(`${title}-configuration-${tenantId}-${document.collectedAt.slice(0, 10)}.${format}`, format), signal)
      if (!path) { record("cancelled"); return { saved: false } }
      // Choosing a destination consumes collection lifetime but no processing time.
      signal = startProcessing()
      report("preparing")
      const { plan } = await verify()
      const branding = allows(plan, "pdfBranding")
        ? await withAbort(async () => deps.pdfBranding?.(tenantId), signal) : undefined
      const bytes = await renderLiveDocument({ ...document, sections: chosen, generatedAt: deps.now().toISOString() }, format, branding, signal, deps.printPdf,
        completed => report(completed === selected.size ? "rendering" : "preparing", completed))
      report("saving", selected.size)
      await publishDocument(path, format, bytes, async () => { await verify() }, undefined, this.io.encrypted ? this.io.appStore : undefined, signal)
      ticket.saved = { job, path, digest: digestOf(bytes) }
      record(partial ? "partial" : "succeeded")
      return { saved: true }
    } catch (error) {
      record(signal.aborted ? "cancelled" : "failed")
      throw error
    }
  }
}
