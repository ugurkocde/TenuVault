import { DocumentationError } from "./errors"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { z } from "zod"
import type { DocumentRule, DocumentSchedule, DocumentSource, TenantDocument } from "../../shared/documentation"
import { BACKUP_WARNINGS_NOTE } from "../../shared/intune/drill"
import type { FeatureDeps } from "../features/deps"
import type { KeyValueStore } from "../storage/secure-store"
import { operationAudit } from "../api/operation-audit"
import { digestOf, inspectFolder, matchingReport, outsideBackups, probePublication, publishDocument, removeGenerated, type Destination } from "./files"
import { documentPartial } from "./compare"
import { renderDocument } from "./render"
import { sourceHistory } from "./storage"
import { foldersSchema, tenantSchema } from "./validation"

const ruleSchema = z.strictObject({
  enabled: z.boolean(), format: z.enum(["pdf", "docx"]), folders: foldersSchema,
  keep: z.int().min(0).max(365), cadence: z.enum(["each", "weekly", "monthly"]),
})
const empty: DocumentSchedule = { enabled: false, format: "pdf", keep: 12, cadence: "each" }
const historyGap = "Some backup history could not be read. Check access and retention before retrying."
interface Saved {
  version: 1
  revision: string
  rule: DocumentRule
  directory: Destination
  account: string
  since: string
  pruneFailed?: boolean
  historyIncomplete?: boolean
  last?: DocumentSchedule["last"]
  files: { name: string; digest: string }[]
  done: string[]
  failed: { id: string; bucket: string; attempts: number }[]
  skipped: string[]
  warned?: string[]
  pending: string[]
  publishing?: { id?: string; name: string; digest: string; bucket: string }
}
interface Scheduling {
  deps: FeatureDeps
  store: KeyValueStore
  backupFolder?: () => string
  choose: () => Promise<string | undefined>
  authorize: (tenant: string, folders?: string[]) => Promise<string>
  read: (tenant: string, id: string, folders?: string[]) => Promise<TenantDocument>
}

const key = (tenant: string) => "documentation.v1." + tenant
const slot = (source: DocumentSource, cadence: DocumentRule["cadence"]) => {
  const date = new Date(source.capturedAt)
  if (cadence === "each") return source.runId || source.id
  if (cadence === "monthly") return source.capturedAt.slice(0, 7)
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7)
  return date.toISOString().slice(0, 10)
}

/** The encrypted local profile owns both the rule and its write ledger. Shared backup
 * storage never controls the output folder. Reconcile from retained runs after restart. */
export class DocumentationScheduler {
  private work = new Map<string, Promise<void>>()
  constructor(private readonly io: Scheduling) {}

  private state(tenant: string): Saved | undefined {
    const raw = this.io.store.get(key(tenant))
    if (!raw) return
    const saved: Saved = JSON.parse(raw)
    if (saved.version !== 1 || !ruleSchema.safeParse(saved.rule).success || !Array.isArray(saved.files) || !Array.isArray(saved.done) || !Array.isArray(saved.failed) || !Array.isArray(saved.skipped) || !Array.isArray(saved.pending)) {
      throw new DocumentationError("The documentation schedule cannot be read. Disable it and choose a new folder.")
    }
    return saved
  }

  remove(id: string) {
    this.io.store.delete(key(tenantSchema.parse(id)))
  }

  status(id: string): DocumentSchedule {
    const tenant = tenantSchema.parse(id)
    if (!this.io.deps.tenant(tenant)) throw new DocumentationError("Choose a connected tenant.")
    const saved = this.state(tenant)
    if (!saved) return { ...empty }
    const warnings: string[] = []
    if (saved.historyIncomplete && saved.last?.message !== historyGap) warnings.push(historyGap)
    if (saved.pruneFailed) warnings.push("A previous report could not be removed. Check the destination.")
    return { ...saved.rule, destination: saved.directory.path, last: saved.last, warnings }
  }

  async configure(id: string, input: DocumentRule): Promise<DocumentSchedule> {
    const tenant = tenantSchema.parse(id)
    if (!this.io.deps.tenant(tenant)) throw new DocumentationError("Choose a connected tenant.")
    const rule = ruleSchema.parse(input)
    if (!rule.enabled) {
      this.io.store.delete(key(tenant))
      return { ...empty }
    }
    const account = await this.io.authorize(tenant, rule.folders)
    const previous = this.io.store.get(key(tenant))
    const path = await this.io.choose()
    if (!path) return this.status(tenant)
    const directory = await inspectFolder(path)
    await outsideBackups(directory.path, this.io.backupFolder?.())
    await probePublication(directory)
    if (account !== await this.io.authorize(tenant, rule.folders) || this.io.store.get(key(tenant)) !== previous) throw new DocumentationError("The documentation schedule changed. Try again.")
    const prior = this.state(tenant)
    const same = prior?.directory.identity === directory.identity && prior.directory.path === directory.path && prior.account === account
    const state: Saved = { version: 1, revision: randomUUID(), since: this.io.deps.now().toISOString(), rule,
      account, directory, files: rule.keep && same ? prior.files : [], done: [], failed: [], skipped: [], pending: [] }
    this.io.store.set(key(tenant), JSON.stringify(state))
    return this.status(tenant)
  }

  /** Serialize completion notices and rescans to avoid overlapping writes to a tenant ledger. */
  async reconcile(id: string, retry = false, completed?: string) {
    const tenant = tenantSchema.parse(id)
    const previous = this.work.get(tenant)
    const task = (previous ?? Promise.resolve()).catch(() => undefined)
      .then(() => this.run(tenant, retry, completed))
      .finally(() => { if (this.work.get(tenant) === task) this.work.delete(tenant) })
    this.work.set(tenant, task)
    return task
  }

  private async run(tenant: string, retry: boolean, completed?: string) {
    const state = this.state(tenant)
    if (!state?.rule.enabled) return
    const { deps, store } = this.io
    const active = () => this.state(tenant)?.revision === state.revision
    const validate = async () => {
      await outsideBackups(state.directory.path, this.io.backupFolder?.())
      if (await this.io.authorize(tenant, state.rule.folders) !== state.account || !active()) throw new DocumentationError("Schedule paused.")
    }
    const setLast = (outcome: "saved" | "failed" | "skipped", message: string) => {
      state.last = { at: deps.now().toISOString(), outcome, message }
    }
    const note = (outcome: "saved" | "failed" | "skipped", message: string) => {
      if (!active()) return
      setLast(outcome, message)
      store.set(key(tenant), JSON.stringify(state))
    }
    // Remember the exact folder even when discovery is temporarily offline.
    if (completed && !state.pending.includes(completed)) {
      state.pending = [...state.pending, completed].slice(-512)
      store.set(key(tenant), JSON.stringify(state))
    }
    try {
      await validate()
      // An interrupted process may have published the file before recording
      // completion. Reconcile only the exact report named by the encrypted ledger.
      const prior = state.publishing
      if (prior) {
        if (await matchingReport(state.directory, prior.name, prior.digest)) {
          state.done.push(prior.bucket)
          state.failed = state.failed.filter(f => f.bucket !== prior.bucket)
          state.pending = state.pending.filter(id => id !== prior.id)
          if (state.rule.keep) state.files.push({ name: prior.name, digest: prior.digest })
          delete state.publishing
          note("saved", prior.name)
        } else {
          if (prior.id && !state.pending.includes(prior.id)) state.pending.push(prior.id)
          delete state.publishing
        }
      }
      // Each saved ledger includes all outstanding deletions. A restart can
      // safely replay a deletion if the file disappeared before the next write.
      delete state.pruneFailed
      const prune = async () => {
        if (state.pruneFailed || !state.rule.keep || state.files.length <= state.rule.keep) return
        // Retries and late arrivals can publish out of order. The fixed-width UTC
        // capture stamp follows the common tenant prefix, including in older ledgers.
        state.files.sort((a, b) => a.name.localeCompare(b.name))
        while (state.files.length > state.rule.keep) {
          const entry = state.files[0]!
          try {
            await validate()
            await removeGenerated(state.directory, entry.name, entry.digest)
          } catch {
            state.pruneFailed = true
            if (active()) store.set(key(tenant), JSON.stringify(state))
            return
          }
          if (!active()) return
          state.files.shift()
          store.set(key(tenant), JSON.stringify(state))
        }
      }
      await prune()
      const { sources, incomplete } = await sourceHistory(deps, tenant)
      state.historyIncomplete = incomplete
      if (sources.length > 10_000) {
        note("skipped", "Too many retained backups. Review the tenant's retention settings.")
        return
      }
      const candidates = sources.filter(row => row.scheduled && row.capturedAt >= state.since &&
        Date.parse(row.capturedAt) <= deps.now().getTime() && /^(success|succeeded|completed|completedwithwarnings)$/i.test(row.status))
        .sort((a, b) => a.capturedAt.localeCompare(b.capturedAt) || a.id.localeCompare(b.id))
      // At most one successful document per cadence slot. A failed earlier backup
      // does not prevent attempts for later slots or hide a missing source.
      if (!active()) return
      const available = new Set(sources.map(row => row.id))
      state.pending = state.pending.filter(id => !available.has(id))
      const seen = new Set(state.done)
      const skipped = new Set(state.skipped)
      const warned = new Set(state.warned)
      // Only a complete scan can retire missing sources. Report the gap once,
      // then let subsequent saves stand. Discovery still picks up late arrivals.
      const missing = !incomplete && (state.pending.length > 0 || state.failed.some(f => !available.has(f.id)))
      if (!incomplete) {
        state.pending = []
        state.failed = state.failed.filter(f => available.has(f.id))
        state.skipped = state.skipped.filter(id => available.has(id))
        for (const id of warned) if (!available.has(id)) warned.delete(id)
      }
      state.warned = [...warned]
      if (missing && state.last?.outcome !== "saved") setLast("skipped", historyGap)
      if (missing) state.historyIncomplete = true
      store.set(key(tenant), JSON.stringify(state))
      let newWarning = false
      let attempts = 0
      for (const row of candidates) {
        const bucket = slot(row, state.rule.cadence)
        if (seen.has(bucket)) continue
        if (/^completedwithwarnings$/i.test(row.status)) {
          if (!warned.has(row.id)) {
            warned.add(row.id)
            state.warned.push(row.id)
            state.failed = state.failed.filter(f => f.id !== row.id)
            // Batch warning-only runs into the next ledger write.
            newWarning = true
            setLast("skipped", BACKUP_WARNINGS_NOTE)
          }
          continue
        }
        if (!retry && skipped.has(row.id)) continue
        const failure = state.failed.find(f => f.id === row.id)
        if (!retry && failure && failure.attempts >= 3) continue
        if (++attempts > 32) { note("skipped", "More backups are waiting for the next sync."); break }
        await validate()
        const record = operationAudit(tenant, "Export scheduled documentation", { format: state.rule.format }, undefined, row.id)
        try {
          const document = await this.io.read(tenant, row.id, state.rule.folders)
          if (document.tenantId !== tenant || document.backupId !== row.id) throw new DocumentationError("Backup identity changed.")
          if (documentPartial(document)) {
            if (!skipped.has(row.id)) state.skipped.push(row.id)
            state.failed = state.failed.filter(f => f.id !== row.id)
            note("skipped", "The captured scope is incomplete. Review the backup and export manually.")
            record("partial")
            continue
          }
          const bytes = await renderDocument(document, state.rule.format, await deps.pdfBranding?.(tenant))
          const hash = digestOf(JSON.stringify([tenant, state.revision, bucket, state.rule.format]))
          const name = "TenuVault-" + tenant + "-" + row.capturedAt.slice(0, 19).replace(/[-:]/g, "") + "Z-" + hash.slice(0, 20) + "." + state.rule.format
          await validate()
          const digest = digestOf(bytes)
          state.publishing = { id: row.id, name, digest, bucket }
          store.set(key(tenant), JSON.stringify(state))
          await publishDocument(join(state.directory.path, name), state.rule.format, bytes, validate, state.directory, store)
          delete state.publishing
          if (!active()) return
          seen.add(bucket)
          state.done.push(bucket)
          state.failed = state.failed.filter(f => f.bucket !== bucket)
          state.skipped = state.skipped.filter(id => id !== row.id)
          if (state.rule.keep) state.files.push({ name, digest })
          // Limit the retained cursor without treating an incomplete scan as a watermark.
          if (state.done.length > 4096 && !incomplete && !state.failed.length && !missing) {
            state.done = state.done.slice(-2048)
            state.since = candidates[Math.max(0, candidates.indexOf(row) - 1024)]!.capturedAt
          }
          note("saved", name)
          record("succeeded")
          await prune()
        } catch {
          delete state.publishing
          record("failed")
          if (!active()) return
          if (failure) failure.attempts++
          else state.failed.push({ id: row.id, attempts: 1, bucket })
          note("failed", "A report could not be saved. Check the backup, destination, file format and plan, then retry.")
        }
      }
      if (state.failed.length) note("failed", "Some reports were not saved. Check the source and destination, then retry.")
      else if (newWarning && active()) store.set(key(tenant), JSON.stringify(state))
    } catch { note("failed", "Documentation is paused. Check this tenant's plan and storage connection.") }
  }
}
