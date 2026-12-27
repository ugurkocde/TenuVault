import { createHash } from "node:crypto"
import JSZip from "jszip"
import { describe, expect, it, vi } from "vitest"
import { auditFacts } from "../src/main/api/audit-coverage"
import { buildEvidence, packEvidence } from "../src/main/documentation/evidence"
import type { EvidenceInput } from "../src/main/documentation/evidence-history"
import { TenantRecords } from "../src/main/features/records"
import type { FeatureDeps } from "../src/main/features/deps"
import type { AuditLogEntry } from "../src/portal/lib/audit/types"
import { BACKUP_OWNER_FILE, localStorageAccountName, MAX_BACKUP_ARCHIVE_BYTES } from "../src/shared/constants"
import { AUDIT_ARCHIVE_FILE, AUDIT_ARCHIVE_MAX_BYTES } from "../src/shared/intune/audit-archive"

const tenantId = "11111111-1111-1111-1111-111111111111"
const other = "22222222-2222-2222-2222-222222222222"
const at = "2026-03-31T23:59:59.999Z"
const first = "backup-2025-12-31-230000"
const last = "backup-2026-03-31-235959"
const next = "backup-2026-04-01-000000"
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")
const row = { id: "record", tenantId, createdAt: at, updatedAt: at, history: [] }
function fixture() {
  const local = new Map<string, string>()
  const blobs = new Map<string, string>()
  const set = vi.fn(),
    remove = vi.fn()
  const records = new TenantRecords({ get: (key) => local.get(key) ?? null, set, delete: remove })
  const sources = [first, last, next].map((id, i) => ({
    id,
    capturedAt: ["2025-12-31T23:00:00Z", at, "2026-04-01T00:00:00Z"][i]!,
    status: "Success",
    scheduled: false,
  }))
  const api = vi.fn(),
    graph = vi.fn()
  const input: EvidenceInput = {
    request: { tenantId, start: "2026-01-01", end: "2026-03-31", frameworks: ["soc2"], includeActors: false },
    sources,
    generatedAt: "2026-04-02T00:00:00Z",
    deps: { records, api, graph } as unknown as FeatureDeps,
    appStore: { get: (key) => local.get(key) ?? null },
    storage: {
      tenantId,
      tenantName: "Example",
      storageAccountName: "test",
      signal: new AbortController().signal,
      read: async (path) => (blobs.has(path) ? new Response(blobs.get(path)) : new Response(null, { status: 404 })),
      list: async () => [],
    },
    read: vi.fn(async (backupId: string) => ({
      tenantId,
      tenantName: "Example",
      backupId,
      capturedAt: sources.find((s) => s.id === backupId)!.capturedAt,
      generatedAt: at,
      version: "1",
      warnings: [],
      sections: [
        {
          folder: "Policies",
          label: "Secret",
          warnings: [],
          status: "complete" as const,
          items: [{ id: "policy", name: "Secret" + backupId, assignments: [], fields: [] }],
        },
      ],
    })),
  }
  return { input, local, blobs, set, remove, api, graph }
}
describe("retained period evidence", () => {
  it("uses UTC boundaries, compares only documented fields and hashes every payload independently", async () => {
    const { input, api, graph } = fixture()
    const result = await buildEvidence(input)
    expect(input.read).toHaveBeenCalledTimes(2)
    expect(result.document.backupId).toBe(last)
    expect(JSON.parse(result.files["configuration.json"]!).rows.map((r: { distanceMs: number }) => r.distanceMs)).toEqual([
      3600000, 1,
    ])
    expect(result.files["comparison.json"]).toContain("changed")
    expect(JSON.stringify(result)).not.toContain("Secret")
    expect(api).not.toHaveBeenCalled()
    expect(graph).not.toHaveBeenCalled()
    const pdf = Buffer.from("%PDF-test")
    const { bytes, digest } = await packEvidence(result, pdf)
    expect((await packEvidence(result, pdf)).bytes.equals(bytes)).toBe(true)
    const zip = await JSZip.loadAsync(bytes)
    const manifest = await zip.file("manifest.json")!.async("string")
    expect(sha(manifest)).toBe(digest)
    const files = JSON.parse(manifest).files
    expect(files).toHaveLength(Object.keys(zip.files).length - 1)
    for (const file of files) {
      const body = await zip.file(file.path)!.async("nodebuffer")
      expect(file.bytes).toBe(body.length)
      expect(file.sha256).toBe(sha(body))
    }
    result.files["../other.json"] = result.files["coverage.json"]!
    await expect(packEvidence(result, pdf)).rejects.toThrow()
  })

  it("splits inclusive audit queries, redacts names and retains acknowledged gaps", async () => {
    const { input, local } = fixture()
    input.request.end = "2026-04-01"
    local.set(
      "audit.gaps." + tenantId,
      JSON.stringify([{ id: "gap", source: "desktop", count: 2, noticed: at, range: null, accepted: { at, by: "Secret" } }]),
    )
    const event = {
      id: "id",
      timestamp: at,
      user: { name: "Secret", tenantId },
      eventType: "BACKUP_COMPLETED",
      result: "SUCCESS",
      action: "Secret",
    } as AuditLogEntry
    const queryAllLogs = vi.fn(async () => [event, event])
    input.audit = { queryAllLogs, reportReadGaps: false, auditRead: { unreadable: 1, partialRead: false } }
    const result = await buildEvidence(input)
    expect(queryAllLogs).toHaveBeenCalledTimes(2)
    expect(queryAllLogs).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ tenantId, requireTenantStamp: true, endDate: new Date(at) }),
      expect.any(Set),
    )
    expect(queryAllLogs).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ startDate: new Date("2026-04-01") }),
      expect.any(Set),
    )
    expect(JSON.parse(result.files["trail.json"]!).rows).toHaveLength(1)
    expect(result.files["coverage.json"]).toContain("acceptedAt")
    expect(JSON.stringify(result)).not.toContain("Secret")
    input.request.includeActors = true
    expect((await buildEvidence(input)).files["trail.json"]).toContain("Secret")
    event.user.tenantId = other
    await expect(buildEvidence(input)).rejects.toThrow(/tenant mismatch/)
  })

  it("reads legacy losses only before migration and respects the period and preview cutoff", async () => {
    const { input, local } = fixture()
    const marker = { first: at, last: at, count: 2 }
    const prior = "2025-12-31T23:59:59Z"
    local.set("audit.failure.desktop." + tenantId, JSON.stringify(marker))
    local.set("audit.failure.windows-service." + tenantId, JSON.stringify([
      { ...marker, first: prior, count: 4 }, { ...marker, first: prior, last: prior },
    ]))
    local.set("audit.gaps.device", JSON.stringify([
      { id: "later", source: "device", noticed: "2026-04-03T00:00:00Z", count: null, range: null },
    ]))
    const read = async () => JSON.parse((await buildEvidence(input)).files["coverage.json"]!).audit.gaps
    const gaps = await read()
    expect(gaps).toMatchObject([
      { source: "desktop", count: 2, range: { first: at, last: at } },
      { source: "windows-service", count: 4, range: { first: new Date(prior).toISOString(), last: at } },
    ])
    expect(await read()).toEqual(gaps)
    local.set("audit.gaps." + tenantId, "[]")
    expect(await read()).toEqual([])
  })

  it.each(["device", tenantId])("warns about unreadable audit gaps for %s and keeps readable records", async id => {
    const { input, local } = fixture()
    const gap = { id: "retained", source: "device", noticed: at, count: null, range: null }
    const key = "audit.gaps." + id
    local.set("audit.failure.desktop." + tenantId, JSON.stringify({ first: at, last: at, count: 5 }))
    local.set("audit.gaps." + (id === tenantId ? "device" : tenantId), JSON.stringify([gap]))
    const check = async () => {
      const { files, document } = await buildEvidence(input)
      expect(document.sections.find(s => s.folder === "trail")?.warnings).toContain("Some audit gap records could not be read.")
      expect(JSON.parse(files["coverage.json"]!).audit.gaps).toMatchObject([{ source: "device" }])
    }
    local.set(key, JSON.stringify([gap, { count: -1 }]))
    await check()
    local.set(key, "{")
    await check()
    input.appStore = { get(k) { if (k === key) throw Error(); return local.get(k) ?? null } }
    await check()
  })

  it("includes pending gap writes without flushing the store", async () => {
    const { input } = fixture()
    const store = { get: () => null, set: vi.fn(() => { throw Error("offline") }), delete: vi.fn() }
    input.appStore = store
    vi.setSystemTime(new Date(at))
    try {
      auditFacts(store).gap("device", "device", null)
    } finally { vi.useRealTimers() }
    store.set.mockClear()
    const { files } = await buildEvidence(input)
    expect(JSON.parse(files["coverage.json"]!).audit.gaps).toMatchObject([{ source: "device", noticed: at }])
    expect(store.set).not.toHaveBeenCalled()
    expect(store.delete).not.toHaveBeenCalled()
  })

  it("projects decisions, drills, exceptions and native mapping IDs without restricted content", async () => {
    const { input, local } = fixture()
    const snapshot = {
      ...row,
      targetTenantId: tenantId,
      review: { decision: "approved", decidedAt: at, reviewer: "Secret" },
      results: { item: { status: "verified", readBack: "match", at } },
    }
    local.set("records.v1.change-sets." + tenantId, JSON.stringify([{ ...snapshot, history: [{ at, snapshot }] }]))
    local.set(
      "records.v1.recovery-drills." + tenantId,
      JSON.stringify([
        {
          ...row,
          sourceTenantId: tenantId,
          targetTenantId: other,
          finishedAt: at,
          status: "completed",
          totalSeconds: 12,
          items: [{ name: "Secret", verifyOutcome: "differs" }],
        },
      ]),
    )
    local.set(
      "framework.workspace." + tenantId + ".cis-benchmarks",
      JSON.stringify({
        tenantId,
        frameworkId: "cis-benchmarks",
        exceptions: [{ id: "exception", createdAt: at, expiresOn: "2026-08-01", reason: "Secret" }],
      }),
    )
    local.set(
      "framework.native.v1." + tenantId + ".soc2",
      JSON.stringify([
        {
          schemaVersion: 1,
          frameworkId: "soc2",
          tenantId,
          runId: "run",
          rulesetSha256: sha("rules"),
          assessment: {
            generatedAt: at,
            provenance: { rulesetVersion: "1" },
            collectionCoverage: [],
            capabilities: [{
              capability: { id: "windows-password-required" },
              checks: ["true", "Secret"].map(actualValue => ({
                policyId: "Secret", policyName: "Secret", settingId: "passwordRequired", actualValue,
                assessmentStatus: "checked", result: "matches", assignment: { state: "assigned", targets: ["Secret"] },
              })),
            }],
            frameworks: [
              {
                framework: { id: "soc2-tsc" },
                controls: [{ control: { id: "CC1.1", title: "Secret" }, status: "notAssessed" }],
              },
            ],
          },
        },
      ]),
    )
    const { files } = await buildEvidence(input)
    expect(files["control-to-source.json"]).toContain("CC1.1")
    const checks = JSON.parse(files["technical-checks.json"]!).checks
    expect(checks).toMatchObject([
      { observed: "true", assignment: "assigned", result: "matches", withheld: false },
      { observed: null, withheld: true },
    ])
    expect(checks[0].source).toBe(JSON.parse(files["control-to-source.json"]!).controls[0].source)
    expect(files["approvals.json"]).toContain("approved")
    expect(files["remediation.json"]).toContain("verified")
    expect(files["exceptions.json"]).toContain("2026-08-01")
    expect(files["drills.json"]).toContain('"differs":1')
    expect(JSON.stringify(files)).not.toContain("Secret")
    expect(JSON.stringify(files)).not.toContain(other)
    input.request.frameworks = ["cis-benchmarks"]
    await expect(buildEvidence(input)).rejects.toThrow(/native framework/)
  })

  it("uses overlapping verified Intune archives, including a later capture, and rejects tampering", async () => {
    const { input, blobs } = fixture()
    const window = { from: "2026-03-31T00:00:00Z", to: "2026-04-01T00:00:00Z", count: 1 }
    const data = JSON.stringify({
      window,
      value: [{ id: "event", activityDateTime: at, actor: { userPrincipalName: "Secret" } }],
    })
    for (const id of [last, next]) {
      blobs.set(
        id + "/metadata.json",
        JSON.stringify({ TenantId: tenantId, Status: "Success", Items: {}, AuditArchive: { ...window, sha256: sha(data) } }),
      )
      blobs.set(id + "/" + AUDIT_ARCHIVE_FILE, data)
    }
    const { files } = await buildEvidence(input)
    expect(JSON.parse(files["intune.json"]!).rows).toHaveLength(1)
    expect(JSON.parse(files["coverage.json"]!).intune).toHaveLength(2)
    expect(JSON.stringify(files)).not.toContain("Secret")
    blobs.set(next + "/" + AUDIT_ARCHIVE_FILE, data + " ")
    await expect(buildEvidence(input)).rejects.toThrow(/corrupt/)
  })

  it("reaches the last of 200 daily archives without marking ordinary backup duration as a gap", async () => {
    const { input, blobs } = fixture()
    input.generatedAt = "2027-01-01T00:00:00Z"
    input.request.end = "2026-12-31"
    input.sources.length = 0
    for (let i = 0; i < 200; i++) {
      const ms = Date.UTC(2026, 0, i + 1)
      const from = new Date(ms).toISOString()
      const to = new Date(ms + 86400_000).toISOString()
      const id = "backup-" + to.slice(0, 10) + "-000000"
      input.sources.push({ id, capturedAt: new Date(ms + 86460_000).toISOString(), status: "Success", scheduled: true })
      const value = i === 199 ? [{ id: "last-event", activityDateTime: to }] : []
      const window = { from, to, count: value.length }
      const data = JSON.stringify({ window, value })
      blobs.set(id + "/metadata.json", JSON.stringify({
        TenantId: tenantId, Status: "Success", Items: {}, AuditArchive: { ...window, sha256: sha(data) },
      }))
      blobs.set(id + "/" + AUDIT_ARCHIVE_FILE, data)
    }
    const { files } = await buildEvidence(input)
    const windows = JSON.parse(files["coverage.json"]!).intune
    expect(windows).toHaveLength(200)
    expect(windows[199]).toMatchObject({ partial: false, count: 1 })
    expect(JSON.parse(files["intune.json"]!).rows).toEqual([expect.objectContaining({ at: windows[199].to })])
  })

  it("exports an early day even when a year of later inventories exceeds the archive budget", async () => {
    const { input } = fixture()
    input.request.end = input.request.start
    input.generatedAt = "2027-01-01T00:00:00Z"
    input.sources = Array.from({ length: 360 }, (_, i) => {
      const capturedAt = new Date(Date.UTC(2026, 0, i + 2)).toISOString()
      return { id: "backup-" + capturedAt.slice(0, 10) + "-000000", capturedAt, status: "Success", scheduled: true }
    })
    const Items = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => {
      const id = "11111111-2222-4333-8444-" + String(i).padStart(12, "0")
      return ["DeviceConfigurations/" + id, { file: id + ".json", hash: sha(id).slice(0, 22), sha256: sha(id) }]
    }))
    const window = { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z", count: 1 }
    const data = JSON.stringify({ window, value: [{ id: "event", activityDateTime: window.from }] })
    const metadata = { TenantId: tenantId, Status: "Success", Items }
    const inventory = JSON.stringify(metadata)
    const overlap = JSON.stringify({ ...metadata, AuditArchive: { ...window, sha256: sha(data) } })
    let bytes = 0
    input.storage.read = async path => {
      if (path.endsWith(AUDIT_ARCHIVE_FILE)) return new Response(data)
      const body = path.startsWith(input.sources.at(-1)!.id + "/") ? overlap : inventory
      bytes += Buffer.byteLength(body)
      return new Response(body)
    }
    const { files } = await buildEvidence(input)
    expect(bytes).toBeGreaterThan(64 * 1024 * 1024)
    expect(JSON.parse(files["coverage.json"]!).intune).toEqual([expect.objectContaining({ source: input.sources.at(-1)!.id })])
    expect(JSON.parse(files["intune.json"]!).rows).toEqual([expect.objectContaining({ at: "2026-01-01T00:00:00.000Z" })])
  })

  it("uses the ownership marker or the tenant's local store and refuses conflicting stamps", async () => {
    const { input, blobs } = fixture()
    input.sources = [input.sources[1]!]
    const window = { from: "2026-03-31T00:00:00Z", to: at, count: 0 }
    const data = JSON.stringify({ window, value: [] })
    const metadata = { Status: "Success", Items: {}, AuditArchive: { ...window, sha256: sha(data) } }
    blobs.set(last + "/metadata.json", JSON.stringify(metadata))
    blobs.set(last + "/" + AUDIT_ARCHIVE_FILE, data)
    const marker = last + "/" + BACKUP_OWNER_FILE
    const windows = async () => JSON.parse((await buildEvidence(input)).files["coverage.json"]!).intune
    expect(await windows()).toHaveLength(0)
    expect((await buildEvidence(input)).files["intune.json"]).toContain("could not be verified and was excluded")
    blobs.set(marker, JSON.stringify({ TenantId: tenantId }))
    expect(await windows()).toHaveLength(1)
    input.storage.storageAccountName = localStorageAccountName(tenantId)
    blobs.delete(marker)
    expect(await windows()).toHaveLength(1)
    blobs.set(marker, "{")
    expect(await windows()).toHaveLength(0)
    blobs.set(marker, JSON.stringify({ TenantId: other }))
    await expect(windows()).rejects.toThrow(/tenant mismatch/)
    blobs.set(last + "/metadata.json", JSON.stringify({ ...metadata, TenantId: other }))
    await expect(windows()).rejects.toThrow(/tenant mismatch/)
    blobs.set(last + "/metadata.json", JSON.stringify({ ...metadata, TenantId: tenantId, SourceTenantId: other }))
    await expect(windows()).rejects.toThrow(/tenant mismatch/)
  })

  it("includes 30,000 valid events even when an oversized ownership file excludes an archive", async () => {
    const { input } = fixture()
    const event = { timestamp: at, user: { tenantId }, eventType: "BACKUP_COMPLETED", result: "SUCCESS" }
    const events = Array.from({ length: 30_000 }, (_, i) => ({ ...event, id: String(i) } as AuditLogEntry))
    input.audit = {
      reportReadGaps: false, auditRead: { unreadable: 0, partialRead: false }, queryAllLogs: async () => events,
    }
    input.storage.read = async () => new Response("{}", { headers: { "content-length": String(MAX_BACKUP_ARCHIVE_BYTES + 1) } })
    const result = await buildEvidence(input)
    expect(result.files["intune.json"]).toContain("ownership file exceeded the read limit")
    expect(JSON.parse(result.files["coverage.json"]!).intune).toEqual([])
    expect(JSON.parse(result.files["trail.json"]!).rows).toHaveLength(events.length)
    const zip = await JSZip.loadAsync((await packEvidence(result, Buffer.from("%PDF-test"))).bytes)
    expect(JSON.parse(await zip.file("trail.json")!.async("string")).count).toBe(events.length)
  })

  it("keeps the byte cap on overlapping audit archives and distinguishes capacity from damaged history", async () => {
    const { input } = fixture()
    const entry = { from: "2026-03-31T00:00:00Z", to: at, count: 0, sha256: sha("{}") }
    input.storage.read = async path => path.endsWith(AUDIT_ARCHIVE_FILE)
      ? new Response("{}", { headers: { "content-length": String(AUDIT_ARCHIVE_MAX_BYTES + 1) } })
      : Response.json({ TenantId: tenantId, Status: "Success", Items: {}, AuditArchive: entry })
    await expect(buildEvidence(input)).rejects.toThrow(/Intune audit archives exceed the read limit/)
  })

  it("fixes the observation cutoff at preview even for today's activity and later archives", async () => {
    const { input, local } = fixture()
    input.request.end = "2026-04-02"
    const events = [{ id: "old", timestamp: at, user: { tenantId }, eventType: "BACKUP_COMPLETED", result: "SUCCESS" } as AuditLogEntry]
    const queryAllLogs = vi.fn(async () => events)
    input.audit = { reportReadGaps: false, auditRead: { unreadable: 0, partialRead: false }, queryAllLogs }
    const result = await buildEvidence(input)
    expect(queryAllLogs).toHaveBeenLastCalledWith(expect.objectContaining({ endDate: new Date(input.generatedAt) }), expect.any(Set))
    expect(result.document.warnings.join(" ")).toContain(input.generatedAt)
    expect(JSON.parse(result.files["coverage.json"]!)).toMatchObject({
      endExclusive: "2026-04-03T00:00:00.000Z", observedEndExclusive: "2026-04-02T00:00:00.001Z",
    })
    const later = "2026-04-02T00:00:01.000Z"
    events.push({ ...events[0]!, id: "new", timestamp: later })
    input.sources.push({ id: "backup-2026-04-02-000001", capturedAt: later, scheduled: true, status: "Success" })
    local.set("audit.gaps." + tenantId, JSON.stringify([{ id: "new-gap", source: "desktop", count: 1, noticed: later, range: null }]))
    expect((await buildEvidence(input)).files).toEqual(result.files)
    events[0]!.id = "prior-event-changed"
    expect((await buildEvidence(input)).files["trail.json"]).not.toEqual(result.files["trail.json"])
    input.request.start = "2026-04-03"
    await expect(buildEvidence(input)).rejects.toThrow(/already started/)
  })

  it("never repairs corrupt history, accepts foreign stamps or exports an empty pack", async () => {
    const { input, local, set, remove } = fixture()
    const key = "records.v1.recovery-drills." + tenantId
    local.set(key, "{")
    await expect(buildEvidence(input)).rejects.toThrow(/Corrupt/)
    expect(set).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    local.set(key, JSON.stringify([{ ...row, tenantId: other }]))
    await expect(buildEvidence(input)).rejects.toThrow(/tenant mismatch/)
    local.clear()
    input.sources = []
    await expect(buildEvidence(input)).rejects.toThrow(/No usable/)
  })

  it("discloses reused context and inaccessible windows, excludes unverified boundaries and refuses foreign documents", async () => {
    const { input } = fixture()
    input.sources = input.sources.slice(0, 1)
    input.audit = {
      reportReadGaps: false,
      auditRead: { partialRead: false, unreadable: 0 },
      queryAllLogs: async () => {
        throw new Error("Secret")
      },
    }
    const result = await buildEvidence(input)
    expect(input.read).toHaveBeenCalledTimes(1)
    expect(result.files["configuration.json"]).toContain("same snapshot")
    expect(result.files["coverage.json"]).toContain("inaccessible")
    expect(JSON.stringify(result)).not.toContain("Secret")
    const read = input.read
    input.read = async (id) => ({ ...(await read(id)), unverified: true })
    await expect(buildEvidence(input)).rejects.toThrow(/No usable/)
    input.sources.push({ id: last, capturedAt: at, scheduled: true, status: "Success" })
    const { files } = await buildEvidence(input)
    expect(JSON.parse(files["coverage.json"]!).excludedBoundaries).toMatchObject([
      { position: "start", backupId: first }, { position: "end", backupId: last },
    ])
    expect(JSON.parse(files["comparison.json"]!)).toMatchObject({ boundaries: [], comparison: [] })
    expect(files["configuration.json"]).toContain("The start backup could not be verified")
    input.read = async (id) => ({ ...(await read(id)), tenantId: other, unverified: true })
    await expect(buildEvidence(input)).rejects.toThrow(/tenant mismatch/)
  })
  it("omits out-of-period reports and records the absence of a start baseline", async () => {
    const { input, local } = fixture()
    input.sources = input.sources.slice(1)
    const report = {
      tenantId,
      generatedAt: at,
      from: { timestamp: "2026-03-01" },
      to: { timestamp: at },
      summary: { added: 1, modified: 2, deleted: 3 },
      items: ["Secret"],
    }
    local.set(
      "records.v1.change-reports." + tenantId,
      JSON.stringify([
        { ...row, report },
        { ...row, id: "later", report: { ...report, generatedAt: "2026-04-01T00:00:00Z" } },
      ]),
    )
    const result = await buildEvidence(input)
    expect(JSON.parse(result.files["reports.json"]!).rows).toHaveLength(1)
    expect(result.files["configuration.json"]).toContain("No retained start baseline")
    expect(JSON.stringify(result)).not.toContain("Secret")
    input.request.start = "2026-02-29"
    await expect(buildEvidence(input)).rejects.toThrow()
  })
})
