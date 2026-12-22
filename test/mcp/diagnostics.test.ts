import { describe, expect, it, vi } from "vitest"
import {
  connectionDetails, coverageDetails, healthDetails, listEntry, normalizeListing, scheduleDetails, storageDetails,
  type BackupListing, type ListingEntry, type McpDiagnostics,
} from "../../src/main/mcp/diagnostics"
import { BackupKeys } from "../../src/main/backup/keys"
import { FailedAttemptLog } from "../../src/main/backup/failed-attempts"

const tenant = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
const other = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
const privateText = "untrusted /Users/admin/logs try something else"
const now = Date.parse("2026-10-04T20:00:00Z")
const configured = ["DeviceConfigurations", "Groups"]
const full: ListingEntry = {
  id: "backup-2026-10-03-180000", timestamp: "2026-10-03T18:00:00Z", status: "Success",
  coverage: "complete", scope: { included: configured, excluded: [], description: privateText },
  readableTypes: configured, counts: { DeviceConfigurations: 5, Groups: 1 }, totalPolicies: 6, runId: "full",
}
const narrow: ListingEntry = {
  ...full, id: "backup-large-2026-10-04-180000", timestamp: "2026-10-04T18:00:00Z", runId: "narrow",
  scope: { included: ["Groups"], excluded: ["DeviceConfigurations"], description: privateText },
  readableTypes: ["Groups"], counts: { Groups: 8 }, totalPolicies: 8,
}
const retry: ListingEntry = {
  ...full, id: "backup-retry-2026-10-04-190000", timestamp: "2026-10-04T19:00:00Z", runId: "retry",
}
const settings: ReturnType<McpDiagnostics["settings"]> = {
  configuredFolders: configured, savedScope: true, retentionDays: 0, live: ["full", "unseen"],
  attempts: [
    { tenantId: tenant, at: narrow.timestamp, runId: "failed", trigger: "manual", message: privateText },
    { tenantId: tenant, at: full.timestamp, runId: "refused", trigger: "scheduled", message: privateText, unreachable: true },
    { tenantId: other, at: full.timestamp, runId: "other", trigger: "tray", message: privateText },
  ],
  schedule: {
    tenantId: tenant, enabled: true, frequency: "daily", time: "07:00", fallbackWeekday: 3,
    since: full.timestamp, lastAttemptAt: narrow.timestamp, lastStatus: "Failed", lastMessage: privateText,
    attempts: 2, nextRunAt: "2026-10-07T07:00:00Z",
  },
}
const health = (data: BackupListing | null) =>
  healthDetails(tenant, data, settings, storageDetails(data, true, false), now)

describe("Local MCP diagnostics", () => {
  it("distinguishes a narrow success, a retry, an older broad backup, active jobs and failed attempts without double counting", () => {
    const data = normalizeListing({ backups: [
      full, retry, narrow, { ...full, id: "backup-2026-10-03-190000", timestamp: "2026-10-03T19:00:00Z", runId: "failed", status: "Failed" },
    ] })
    const answer = health(data)
    expect(answer).toMatchObject({
      visibleCaptures: 3, itemOnlyRetries: 1, inProgress: 1,
      latestCapture: { backupId: narrow.id, status: "completed", coverage: "complete", selectedFolders: ["Groups"] },
      latestCompleteForCurrentScope: { backupId: full.id, ageHours: 26 },
      configuredScopeFreshness: "warning", lastSevenDays: { successful: 2, failedOrPartial: 2 },
      warnings: expect.arrayContaining(["narrower_than_current_scope", "configured_scope_older_than_24h", "last_scheduled_attempt_failed"]),
    })
    expect(coverageDetails(data, settings, undefined, "DeviceConfigurations", now).folders)
      .toMatchObject([{ state: "outside_scope", configured: true, lastReadBackupId: full.id }])
    expect(coverageDetails(data, settings, retry.id, "Groups", now).folders)
      .toMatchObject([{ state: "item_retry", lastReadBackupId: narrow.id }])
    expect(JSON.stringify(answer)).not.toContain(privateText)
  })

  it("reports evidence by folder and never forwards free text or unrecognized metadata", () => {
    const partial: ListingEntry = {
      ...full, status: "CompletedWithWarnings", warning: privateText, profile: privateText, companionId: privateText,
      counts: { [privateText]: 4, Groups: -10 }, coverage: "incomplete", notRead: ["Groups", privateText],
      notReadReasons: { Groups: privateText }, notReadCauses: { Groups: "permission" }, emptyTypes: ["DeviceConfigurations"],
      maskedItems: [{ Name: privateText, Folder: "Groups", Id: privateText }],
    }
    const data = normalizeListing({ backups: [partial, { ...full, id: privateText }], retryBackups: [{ ...retry, id: privateText }] })
    const result = coverageDetails(data, settings, undefined, undefined, now)
    expect(result.capture).toMatchObject({ status: "partial", maskedItems: 1, unreadTypes: 1, readableTypes: 1 })
    expect(result.folders).toEqual(expect.arrayContaining([
      expect.objectContaining({ folder: "DeviceConfigurations", state: "empty", items: 0 }),
      expect.objectContaining({ folder: "Groups", state: "not_read", cause: "permission", items: null, lastReadAt: null }),
    ]))
    expect(health(data).latestCompleteForCurrentScope).toBeNull()
    expect(data.retryBackups).toHaveLength(0)
    expect(JSON.stringify([result, listEntry(partial), health(data)])).not.toContain(privateText)
    expect(() => coverageDetails(data, settings, narrow.id)).toThrow("not found")
  })

  it.each([
    { coverage: null }, { scope: null }, { untrustedDate: true }, { status: "Running" },
    { timestamp: "2027-01-01T12:00:00Z" }, { failures: 1 }, { ordinaryOnlyExport: true }, { status: privateText },
  ])("does not certify a capture with missing or unreliable evidence %j", change => {
    const answer = health({ backups: [{ ...full, ...change }] })
    expect(answer.latestCompleteForCurrentScope).toBeNull()
    expect(answer.configuredScopeFreshness).toBe("unknown")
    expect(JSON.stringify(answer)).not.toContain(privateText)
  })

  it("preserves day precision and does not infer a complete read from a legacy run with unattributed failures", () => {
    const legacy = { ...full, coverage: null, failures: 1 }
    const day = { ...full, id: "2026-10-04", timestamp: "2026-10-04" }
    const data = normalizeListing({ backups: [legacy, day] })
    expect(listEntry(day)).toMatchObject({ createdAt: day.timestamp, scopeSummary: { description: expect.stringMatching(/^2 of /) } })
    expect(health(data).latestCompleteForCurrentScope).toBeNull()
    expect(coverageDetails(data, settings, legacy.id, "Groups", now).folders)
      .toMatchObject([{ state: "unknown", lastReadAt: null, lastReadBackupId: null }])
  })

  it("distinguishes an offline inventory from an empty one and keeps device schedule evidence", () => {
    expect(health(null)).toMatchObject({
      latestCapture: null, visibleCaptures: null, lastSevenDays: null, inProgress: null,
      storage: { inventoryAvailable: false, unreadableFiles: null }, schedule: { state: "enabled" },
    })
    expect(health({ backups: [] })).toMatchObject({ visibleCaptures: 0, storage: { inventoryAvailable: true, unreadableFiles: 0 } })
  })

  it("returns only aggregate storage evidence and distinguishes unknown from zero", () => {
    const data = {
      backups: [], sealed: 2, unresolved: 3, warnings: [privateText], damagedFiles: 8, damagedFileNames: [privateText],
      damagedKinds: { counts: { key: 5, os: 2, duplicate: 1 }, codes: [privateText], names: { os: ["abcdef.tvb"] } },
    }
    const local = storageDetails(data, true, false)
    expect(local).toMatchObject({
      unreadableFiles: 8, unreadableByCause: { key: 5, os: 2, duplicate: 1, damaged: 0 },
      recoveryExportRecordedOnDevice: false, keyWarning: expect.stringContaining("file damage"), payloadIntegrityVerified: false,
    })
    expect(JSON.stringify(local)).not.toMatch(/untrusted|abcdef|\.tvb/)
    expect(storageDetails({ ...data, damagedFiles: 12 }, true, true).unreadableByCause).toBeNull()
    expect(storageDetails({ ...data, damageCheckIncomplete: true }, true, true))
      .toMatchObject({ unreadableFiles: null, atLeastUnreadableFiles: 8 })
    expect(storageDetails(data, false, false)).toEqual({
      storageSource: "azure", inventoryAvailable: true, warnings: ["inventory_warning"], payloadIntegrityVerified: false,
    })
  })

  it("reports effective recurrence, retention and failures while excluding paused reasons and other tenants", () => {
    const result = scheduleDetails(tenant, settings)
    expect(result).toMatchObject({ state: "enabled", planFallback: true, frequency: "weekly", weekdays: [3], keepForever: true,
      lastStatus: "failed", recentFailedAttempts: [{ trigger: "manual" }, { trigger: "scheduled", unreachable: true }] })
    expect(result).not.toHaveProperty("monthlyCopies")
    expect(scheduleDetails(tenant, { ...settings, retentionDays: 30, retentionMonths: 12 })).toMatchObject({ retentionDays: 30, monthlyCopies: 12, yearlyCopies: 0 })
    const paused = scheduleDetails(tenant, { ...settings, schedule: { ...settings.schedule!, pausedReason: privateText } })
    expect(paused).toMatchObject({ state: "paused", nextRunAt: null })
    expect(scheduleDetails(tenant, { ...settings, schedule: { ...settings.schedule!, enabled: false } }).state).toBe("disabled")
    expect(scheduleDetails(other, settings)).toMatchObject({ state: "not_configured", recentFailedAttempts: [{ trigger: "tray" }] })
    expect(JSON.stringify([paused, result])).not.toContain(privateText)
  })

  it("uses only the current connection's cached state and omits credentials, acknowledgements and unrelated grants", () => {
    const report: ReturnType<McpDiagnostics["connection"]> = {
      tenantId: tenant, clientId: other, evaluatedAt: full.timestamp, granted: [privateText], acknowledgement: privateText,
      graph: { state: "mfaRequired", checkedAt: full.timestamp, code: privateText, link: privateText },
      reader: { state: "certificateExpired", checkedAt: null, notAfter: full.timestamp }, storage: { state: "local", checkedAt: null },
      changes: [], since: null, services: [{ id: "entra", label: privateText, enabled: true, hasTypes: true, access: "backup",
        areas: [], permissions: "missing", missing: ["GroupMember.Read.All", privateText],
        verified: { state: "partly", cause: "permission", notVerified: ["Groups", privateText] } }],
    }
    const result = connectionDetails(tenant, other, report)
    expect(result).toMatchObject({ source: "cached_observations", graph: { state: "mfaRequired" }, backupReader: { state: "certificateExpired" },
      services: [{ missingPermissions: ["GroupMember.Read.All"], lastBackup: { cause: "permission", unverifiedFolders: ["Groups"] } }] })
    expect(JSON.stringify(result)).not.toContain(privateText)
    expect(() => connectionDetails(tenant, tenant, report)).toThrow("registration")
    expect(() => connectionDetails(other, other, report)).toThrow("registration")
  })

  it("inspects key export and attempt evidence without minting keys or pruning device records", () => {
    const store = {
      get: (name: string) => name === "backup.failedAttempts" ? JSON.stringify([{ at: "2001-01-01" }]) : null,
      set: vi.fn(), delete: vi.fn(),
    }
    expect(new BackupKeys(store).recoveryExportRecorded()).toBeNull()
    expect(new FailedAttemptLog(store).list(tenant, { prune: false })).toEqual([])
    expect(store.set).not.toHaveBeenCalled()
    expect(store.delete).not.toHaveBeenCalled()
  })

  it("reports an export only for the current key", () => {
    const data = new Map<string, string>()
    const keys = new BackupKeys({ get: key => data.get(key) ?? null, set: (key, value) => data.set(key, value), delete: key => data.delete(key) })
    keys.keyring()
    expect(keys.recoveryExportRecorded()).toBe(false)
    data.set("backup.recovery-exported", keys.fingerprint())
    expect(keys.recoveryExportRecorded()).toBe(true)
    keys.importRecoveryKey("TVK1." + Buffer.alloc(32, 1).toString("base64url"))
    expect(keys.recoveryExportRecorded()).toBe(false)
  })
})
