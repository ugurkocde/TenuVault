import { createHash } from "node:crypto"
import JSZip from "jszip"
import { describe, expect, it, vi } from "vitest"
import { buildEvidence, packEvidence } from "../src/main/documentation/evidence"
import type { EvidenceInput } from "../src/main/documentation/evidence-history"
import { TenantRecords } from "../src/main/features/records"
import type { FeatureDeps } from "../src/main/features/deps"
import type { AuditLogEntry } from "../src/portal/lib/audit/types"
import { AUDIT_ARCHIVE_FILE } from "../src/shared/intune/audit-archive"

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

  it("discloses reused context and inaccessible windows, and refuses unverified or foreign boundary documents", async () => {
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
    await expect(buildEvidence(input)).rejects.toThrow(/corrupt/)
    input.read = async (id) => ({ ...(await read(id)), tenantId: other })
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
