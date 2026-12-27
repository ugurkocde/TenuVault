import { DocumentationError } from "./errors"
import { createHash } from "node:crypto"
import type { AuditStorageService } from "../../portal/lib/audit/storage"
import type { DocumentSource, DocumentStorage, EvidenceRequest, TenantDocument } from "../../shared/documentation"
import { REGULATORY_CAPABILITIES } from "../../shared/compliance/capabilities"
import type { NativeAssessment } from "../../shared/compliance/native"
import { frameworks } from "../../shared/frameworks/catalog"
import type { DrillRecord } from "../../shared/intune/drill"
import { isGuid } from "../../shared/security"
import type { ChangeReport } from "../../shared/reports/change-report"
import type { FeatureDeps } from "../features/deps"
import { DOMAINS } from "../features/domains"
import { MAX_RECORDS, MAX_REVISIONS, resolveHistory, type Stored } from "../features/records"
import type { ChangeSetRecord } from "../features/change-sets/model"
import type { CisRemediationRecord } from "../features/cis-remediation/engine"
import type { KeyValueStore } from "../storage/secure-store"

export interface EvidenceInput {
  request: EvidenceRequest
  sources: DocumentSource[]
  generatedAt: string
  pendingAtPreview?: number | null
  storage: DocumentStorage
  deps: FeatureDeps
  read: (backupId: string) => Promise<TenantDocument>
  appStore?: Pick<KeyValueStore, "get">
  audit?: Pick<AuditStorageService, "queryAllLogs" | "reportReadGaps" | "auditRead">
}
export const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")
export const iso = (ms: number) => new Date(ms).toISOString()
export const day = 86_400_000
export function check(value: unknown): asserts value {
  if (!value) throw new DocumentationError("Invalid or corrupt evidence source. Check the retained history.")
}
export function capacity(value: unknown): asserts value {
  if (!value) throw new DocumentationError("Evidence exceeds the export limit. Choose a shorter period or fewer frameworks.")
}
export function time(value: string) {
  check(
    typeof value === "string" &&
      value.length <= 40 &&
      /^\d{4}-\d\d-\d\d(?:T.*(?:Z|[+-]\d\d:\d\d))?$/.test(value) &&
      Number.isFinite(Date.parse(value)),
  )
  return Date.parse(value)
}
export function count(n: number) {
  check(Number.isSafeInteger(n) && n >= 0)
  return n
}
export function choice(value: string, allowed: string[]) {
  check(allowed.includes(value))
  return value
}
export type Fact = { id: string; at: string; [key: string]: unknown }
export class Chapter {
  rows: Fact[] = []
  warnings = new Set<string>()
  private seen = new Map<string, string>()
  constructor(
    readonly label: string,
    limitation: string,
  ) {
    this.warnings.add(limitation)
  }
  add(row: Fact) {
    const hash = sha(JSON.stringify(row))
    const previous = this.seen.get(row.id)
    if (previous) {
      if (previous !== hash)
        this.warnings.add("Conflicting copies of an event were found. Only the first observation is shown.")
      return
    }
    capacity(this.rows.length < 100_000)
    this.seen.set(row.id, hash)
    this.rows.push(row)
  }
}
export class Period {
  start: number
  end: number
  readonly cutoff: number
  readonly requestedEnd: number
  tenant: string
  constructor(readonly input: EvidenceInput) {
    const { request } = input
    check(isGuid(request.tenantId) && request.frameworks.length > 0)
    this.tenant = request.tenantId.toLowerCase()
    this.owner(input.storage.tenantId)
    this.start = time(request.start)
    this.requestedEnd = time(request.end) + day
    this.cutoff = time(input.generatedAt)
    if (this.start > this.cutoff) throw new DocumentationError("Choose a period that has already started.")
    this.end = Math.min(this.requestedEnd, this.cutoff + 1)
    check(
      iso(this.start).slice(0, 10) === request.start &&
        iso(this.requestedEnd - day).slice(0, 10) === request.end &&
        this.end > this.start &&
        this.requestedEnd - this.start <= 366 * day,
    )
  }
  owner(id: string) {
    if (typeof id !== "string" || id.toLowerCase() !== this.tenant) throw new DocumentationError("Evidence tenant mismatch.")
  }
  inside(at: string) {
    const t = time(at)
    return t >= this.start && t < this.end
  }
  ref(id: string) {
    check(typeof id === "string" && id.length && id.length <= 1024)
    return sha(this.tenant + "/" + id)
  }
  load<T>(chapter: Chapter, key: string, domain = false, label = domain ? key : chapter.label, whenMissing?: T): T | undefined {
    let raw
    try {
      raw = domain ? this.input.deps.records.evidenceSnapshot(key, this.tenant) : this.input.appStore?.get(key)
    } catch {
      raw = undefined
    }
    if (raw === null && whenMissing !== undefined) return whenMissing
    if (raw == null) {
      chapter.warnings.add(raw === null ? label + " has no retained source." : label + " could not be accessed.")
      return
    }
    capacity(raw.length <= 24_000_000)
    try {
      const data = JSON.parse(raw)
      check(data !== null && typeof data === "object")
      return data as T
    } catch {
      throw new DocumentationError("Corrupt evidence history. The saved source was left unchanged.")
    }
  }
  records<T>(chapter: Chapter, domain: string) {
    const rows = this.load<Stored<T>[]>(chapter, domain, true)
    if (rows === undefined) return []
    check(Array.isArray(rows) && rows.length <= MAX_RECORDS)
    if (!rows.length) chapter.warnings.add("The retained list is empty.")
    for (const row of rows) {
      this.owner(row.tenantId)
      check(Array.isArray(row.history) && row.history.length <= MAX_REVISIONS && !row.history[0]?.partial)
      for (const revision of row.history) {
        if (revision.snapshot.tenantId !== undefined) this.owner(revision.snapshot.tenantId)
        check(revision.snapshot.id === undefined || revision.snapshot.id === row.id)
      }
    }
    return rows
  }
}

const statuses = [
  "in-review",
  "approved",
  "rejected",
  "stale",
  "applying",
  "applied",
  "partial",
  "failed",
  "uncertain",
  "blocked",
]
export function governance(p: Period) {
  const reports = new Chapter(
    "Saved change reports",
    "Only the latest 12 reports can be retained. Reversed changes between captures may be absent.",
  )
  for (const { id, report: r } of p.records<{ report: ChangeReport }>(reports, DOMAINS.changeReports)) {
    p.owner(r.tenantId)
    if (!p.inside(r.generatedAt)) continue
    reports.add({
      id: p.ref(id),
      at: iso(time(r.generatedAt)),
      from: iso(time(r.from.timestamp)),
      to: iso(time(r.to.timestamp)),
      added: count(r.summary.added),
      modified: count(r.summary.modified),
      deleted: count(r.summary.deleted),
      incomplete: r.comparison?.ordinary !== "complete" || Boolean(r.warnings?.length),
    })
  }
  const approvals = new Chapter(
    "Change decisions",
    "Only explicit retained decisions are included. Revision history may have rotated.",
  )
  const remediation = new Chapter(
    "Remediation",
    "Operation verification describes a recorded read-back. It cannot prove continued enforcement.",
  )
  const changes = p.records<ChangeSetRecord>(approvals, DOMAINS.changeSets)
  if (!changes.length) remediation.warnings.add("No retained change set outcomes were available.")
  for (const row of changes) {
    p.owner(row.targetTenantId)
    const id = p.ref(row.id)
    const revisions = resolveHistory(row.history)
    if (!revisions.length) approvals.warnings.add("Decision history is missing for a retained change set.")
    for (const snapshot of [...revisions.map((r) => r.snapshot), row]) {
      p.owner(snapshot.targetTenantId)
      const review = snapshot.review
      if (review && p.inside(review.decidedAt)) {
        const at = iso(time(review.decidedAt))
        approvals.add({
          id: p.ref(row.id + "/" + at),
          at,
          changeSet: id,
          decision: choice(review.decision, ["approved", "rejected"]),
        })
      }
    }
    // Delta revisions share the previous result map when a different field changed.
    const seenResults = new Set<ChangeSetRecord["results"]>()
    for (const { results } of [...revisions.map((r) => r.snapshot), row]) {
      if (seenResults.has(results)) continue
      seenResults.add(results)
      for (const [operation, result] of Object.entries(results ?? {})) {
        if (!result.at || !p.inside(result.at)) continue
        remediation.add({
          id: p.ref(row.id + "/" + operation + "/" + result.at),
          at: iso(time(result.at)),
          changeSet: id,
          status: choice(result.status, ["approval", "pending", "writing", "verified", "failed", "uncertain"]),
          readBack: result.readBack == null ? null : choice(result.readBack, ["match", "differs", "denied", "missing"]),
        })
      }
    }
  }
  for (const row of p.records<CisRemediationRecord>(remediation, DOMAINS.cisRemediations)) {
    for (const { at, snapshot } of resolveHistory(row.history)) {
      if (p.inside(at))
        remediation.add({
          id: p.ref(row.id + "/" + at),
          at: iso(time(at)),
          record: p.ref(row.id),
          changeSet: snapshot.changeSetId ? p.ref(snapshot.changeSetId) : null,
          status: choice(snapshot.status, statuses),
        })
    }
  }
  const drills = new Chapter(
    "Recovery rehearsals",
    "Selected unassigned Intune copies only. Timings cannot establish a full tenant recovery guarantee.",
  )
  for (const row of p.records<DrillRecord>(drills, DOMAINS.recoveryDrills)) {
    p.owner(row.sourceTenantId)
    if (!row.finishedAt || !p.inside(row.finishedAt)) continue
    drills.add({
      id: p.ref(row.id),
      at: iso(time(row.finishedAt)),
      status: choice(row.status, ["completed", "failed"]),
      seconds: Number.isFinite(row.totalSeconds) ? row.totalSeconds : null,
      items: row.items.length,
      matched: row.items.filter((i) => i.verifyOutcome === "match").length,
      differs: row.items.filter((i) => i.verifyOutcome === "differs").length,
      unverified: row.items.filter((i) => !["match", "differs"].includes(i.verifyOutcome ?? "")).length,
    })
  }
  const exceptions = new Chapter(
    "Retained exceptions",
    "Current entries created during the period cannot prove historical approval. Removed exceptions may be absent.",
  )
  const workspace = p.load<{
    tenantId: string
    frameworkId: string
    exceptions?: { id: string; createdAt: string; expiresOn: string }[]
  }>(exceptions, "framework.workspace." + p.tenant + ".cis-benchmarks")
  if (workspace) {
    p.owner(workspace.tenantId)
    check(workspace.frameworkId === "cis-benchmarks" && Array.isArray(workspace.exceptions ?? []))
    for (const e of workspace.exceptions ?? [])
      if (p.inside(e.createdAt)) {
        exceptions.add({ id: p.ref(e.id), at: iso(time(e.createdAt)), expiresOn: iso(time(e.expiresOn)).slice(0, 10) })
      }
  }
  return { reports, approvals, remediation, drills, exceptions }
}

// Link historical findings without copying policy names, group names, arbitrary
// Graph values or publisher text. Never rerun current detectors against old data.
const technicalSettings = new Map(REGULATORY_CAPABILITIES.map(capability => [
  capability.id, new Set(capability.signals.map(signal => {
    switch (signal.source) {
      case "settingsCatalog": return signal.settingDefinitionId
      case "graphProperty": return signal.propertyPath
      case "policyCheck": return signal.check
      default: return signal.presentationId ? signal.settingId + "/" + signal.presentationId : signal.settingId
    }
  })),
]))
const capabilityRef = (p: Period, id: string) => technicalSettings.has(id) ? id : p.ref(id)

export function nativeHistory(p: Period) {
  const chapters: Record<string, Chapter> = {}
  const controls = []
  const checks = []
  const runIds = new Set<string>()
  for (const id of new Set(p.input.request.frameworks)) {
    const framework = frameworks.find((f) => f.id === id && f.nativeId && !f.disabledReason && !f.id.startsWith("cis-"))
    if (!framework) throw new DocumentationError("Choose a supported native framework.")
    const chapter = new Chapter(
      framework.name,
      "At most 20 native runs are retained, sometimes fewer. Configuration evidence cannot establish compliance or enforcement.",
    )
    chapters["framework-" + id] = chapter
    const runs = p.load<NativeAssessment[]>(chapter, "framework.native.v1." + p.tenant + "." + id)
    if (runs === undefined) continue
    check(Array.isArray(runs) && runs.length <= 20)
    if (!runs.length) chapter.warnings.add("The saved framework history is empty.")
    for (const run of runs) {
      p.owner(run.tenantId)
      check(run.schemaVersion === 1 && run.frameworkId === id && run.assessment.frameworks.length === 1)
      const result = run.assessment.frameworks[0]!
      check(result.framework.id === framework.nativeId && Array.isArray(result.controls))
      if (!p.inside(run.assessment.generatedAt)) continue
      const { collectedAt, rulesetVersion } = run.assessment.provenance
      check(
        typeof rulesetVersion === "string" &&
          typeof run.rulesetSha256 === "string" &&
          /^[\w.-]{1,80}$/.test(rulesetVersion) &&
          /^[a-f0-9]{64}$/i.test(run.rulesetSha256),
      )
      if (run.snapshotSha256 !== undefined)
        check(typeof run.snapshotSha256 === "string" && /^[a-f0-9]{64}$/i.test(run.snapshotSha256))
      const source = p.ref(run.runId)
      check(!runIds.has(source))
      runIds.add(source)
      const at = iso(time(run.assessment.generatedAt))
      chapter.add({
        id: source,
        at,
        collectedAt: collectedAt ? iso(time(collectedAt)) : null,
        rulesetVersion,
        rulesetSha256: run.rulesetSha256,
        snapshotSha256: run.snapshotSha256 ?? null,
        controls: result.controls.length,
        incompleteFamilies: run.assessment.collectionCoverage.filter((c) => c.status !== "complete").length,
        unassessed: result.controls.filter((c) => c.status === "notAssessed").length,
        conflicting: result.controls.filter((c) => c.status === "conflictingEvidence").length,
      })
      for (const { capability, checks: observations } of run.assessment.capabilities ?? []) {
        const settings = technicalSettings.get(capability.id)
        if (!Array.isArray(observations)) {
          chapter.warnings.add("Some saved results have no recorded technical checks.")
          continue
        }
        for (const observation of observations) {
          capacity(checks.length < 50_000)
          const { assignment, policyId, actualValue, settingId, result, assessmentStatus } = observation
          const known = settings?.has(settingId)
          const scalar = known && typeof actualValue === "string" && /^(?:true|false|-?\d{1,8})$/.test(actualValue)
          checks.push({
            source,
            capability: capabilityRef(p, capability.id),
            setting: known ? settingId : null,
            policy: policyId ? p.ref(policyId) : null,
            assignment: assignment ? choice(assignment.state, ["assigned", "notAssigned", "unknown"]) : "unknown",
            status: choice(assessmentStatus, ["checked", "unableToCheck", "outsideScope"]),
            result: result === null ? null : choice(result, ["matches", "missing", "different"]),
            observed: scalar ? actualValue : null,
            withheld: !scalar && actualValue != null,
          })
        }
      }
      for (const c of result.controls) {
        capacity(controls.length < 50_000)
        check(typeof c.control.id === "string" && /^[\w.:() /-]{1,128}$/.test(c.control.id))
        controls.push({
          framework: id,
          control: c.control.id,
          capabilities: (c.capabilityIds ?? []).map(key => capabilityRef(p, key)),
          excluded: (c.excludedCapabilityIds ?? []).map(key => capabilityRef(p, key)),
          source,
          assessedAt: at,
          status: choice(c.status, [
            "evidenceFound",
            "partialEvidence",
            "noEvidence",
            "notApplicable",
            "notAssessed",
            "conflictingEvidence",
          ]),
        })
      }
    }
  }
  return { chapters, controls, checks }
}
