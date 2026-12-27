import { afterEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "../src/main/api/next-server-shim"
import { FetchApplicationError } from "../src/main/api/network-error"
import { POST as listBackups } from "../src/portal/app/api/list-backups/route"
import { POST as backupChanges } from "../src/portal/app/api/backup-changes/route"
import { POST as listContents } from "../src/portal/app/api/list-backup-contents/route"
import { POST as restorePreview } from "../src/portal/app/api/restore-preview/route"
import { BACKUP_OWNER_FILE } from "../src/shared/constants"
import { endlessBody } from "./helpers"
import { BackupEngine } from "../src/main/backup/engine"
import { BackupRunHistory } from "../src/main/backup/run-history"
import { selectBackupPair } from "../src/shared/intune/drift"
import { parseBackupName } from "../src/shared/intune/backup-names"
import { MAX_CATEGORY_BASELINE_MANIFESTS } from "../src/shared/intune/category-baselines"

const args = { tenantId: "tenant", appId: "app", clientSecret: "test", storageAccountName: "store", subscriptionId: "local", resourceGroupName: "local" }
const request = (body: object) => new NextRequest("http://tenuvault.internal/api/test", { method: "POST", body: JSON.stringify({ ...args, ...body }) })
afterEach(() => vi.unstubAllGlobals())

const escape = (value: string) => value.replace(/&/g, "&amp;")

/** Serves an intune-backups container from memory, listing like Azure Blob Storage. */
function storage(blobs: Record<string, unknown>, graph: (url: URL) => Response = () => new Response("", { status: 404 })) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    if (url.hostname === "login.microsoftonline.com") return Response.json({ access_token: "token" })
    if (url.hostname === "graph.microsoft.com") return graph(url)
    if (url.searchParams.get("comp") === "list") {
      const prefix = url.searchParams.get("prefix") ?? ""
      const names = Object.keys(blobs).filter((name) => name.startsWith(prefix))
      if (url.searchParams.get("delimiter") === "/") {
        const folders = [...new Set(names.map((name) => name.slice(0, name.indexOf("/", prefix.length) + 1)))]
        return new Response(`<EnumerationResults><Blobs>${folders.map((folder) => `<BlobPrefix><Name>${escape(folder)}</Name></BlobPrefix>`).join("")}</Blobs><NextMarker /></EnumerationResults>`)
      }
      return new Response(`<EnumerationResults><Blobs>${names.map((name) => `<Blob><Name>${escape(name)}</Name><Properties><Content-Length>${JSON.stringify(blobs[name]).length}</Content-Length></Properties></Blob>`).join("")}</Blobs><NextMarker /></EnumerationResults>`)
    }
    const name = decodeURIComponent(url.pathname.replace(/^\/intune-backups\//, ""))
    return name in blobs ? Response.json(blobs[name]) : new Response("", { status: 404 })
  }))
}

const fingerprint = (entries: Record<string, [string, string]>) => Object.fromEntries(Object.entries(entries).map(([key, [file, hash]]) => [key, { file, hash }]))

const older = "backup-2026-09-24-020000"
const newer = "backup-2026-09-25-020000"
const blobs = {
  [`${older}/metadata.json`]: { Status: "Success", DurationSeconds: 400, Trigger: "scheduled", Scope: { Excluded: [] }, Items: fingerprint({ "DeviceConfigurations/1": ["A.json", "a1"], "DeviceConfigurations/2": ["B.json", "b"], "Apps/9": ["Reader.json", "r"] }) },
  [`${older}/DeviceConfigurations/A.json`]: { id: "1", displayName: "A", value: 1 },
  [`${older}/DeviceConfigurations/B.json`]: { id: "2", displayName: "B" },
  [`${older}/Apps/Reader.json`]: { id: "9", displayName: "Reader" },
  [`${newer}/metadata.json`]: { Status: "Success", DurationSeconds: 42, Trigger: "manual", Scope: { Excluded: ["Apps"] }, Items: fingerprint({ "DeviceConfigurations/1": ["A.json", "a2"], "DeviceConfigurations/3": ["C & D.json", "c"] }) },
  [`${newer}/DeviceConfigurations/A.json`]: { id: "1", displayName: "A", value: 2 },
  [`${newer}/DeviceConfigurations/C & D.json`]: { id: "3", displayName: "C & D" },
  // A backup that stopped days ago without writing metadata.
  ["backup-2026-09-20-020000/DeviceConfigurations/X.json"]: { id: "x" },
}

describe("category baseline lookback", () => {
  const count = MAX_CATEGORY_BASELINE_MANIFESTS + 2
  const ids = Array.from({ length: count + 1 }, (_, index) => `backup-2026-09-25-0200${String(count - index).padStart(2, "0")}`)
  const primary = "CompliancePolicies"
  const missing = "DeviceConfigurations"
  const neverCovered = "Apps"
  const manifest = (...included: string[]) => ({
    TenantId: args.tenantId, Status: "Success", Profile: "scheduled", Scope: { Included: included }, Items: {},
  })
  const metadata = ids.map((_, index) => {
    if (index === 0) return manifest(primary, missing, neverCovered)
    if (index === count) return manifest(primary, missing)
    return manifest(primary)
  })
  const folders = ids.map(id => parseBackupName(id)!)
  const expected = { comparedWith: ids[1], baselineByFolder: { [primary]: ids[1] }, unknownTypes: expect.arrayContaining([missing, neverCovered]) }

  it.each([undefined, ids[0]])("bounds drift metadata reads when comparison is %s", async comparison => {
    const load = vi.fn(async (id: string) => metadata[ids.indexOf(id)]!)
    const pair = await selectBackupPair({ folders, tenantId: args.tenantId, load, comparison, categoryBaselines: true })
    expect(pair.categories).toMatchObject({ baselineByFolder: expected.baselineByFolder, unknown: expected.unknownTypes })
    expect(load.mock.calls.flat()).toEqual(ids.slice(0, 2 + MAX_CATEGORY_BASELINE_MANIFESTS))
  })

  it("bounds metadata reads for backup changes", async () => {
    storage(Object.fromEntries(ids.map((id, index) => [`${id}/metadata.json`, metadata[index]])))
    const detail = await (await backupChanges(request({ backupId: ids[0] }))).json()
    expect(detail).toMatchObject(expected)
    const reads = vi.mocked(fetch).mock.calls.map(([url]) => String(url)).filter(url => url.endsWith("/metadata.json"))
    expect(reads.map(url => url.split("/").at(-2))).toEqual(ids.slice(0, 2 + MAX_CATEGORY_BASELINE_MANIFESTS))
  })

  it.each([MAX_CATEGORY_BASELINE_MANIFESTS + 1, 300])("bounds shared-container lookback with %i intervening backups", async count => {
    const foreign = Object.fromEntries(Array.from({ length: count }, (_, index) => {
      const time = String(Math.floor(index / 60) * 100 + index % 60).padStart(4, "0")
      return [`backup-2026-09-24-03${time}/metadata.json`, { ...manifest(primary), TenantId: "other" }]
    }))
    storage({ ...foreign, [`${older}/metadata.json`]: manifest(primary), [`${newer}/metadata.json`]: manifest(primary) })
    const detail = await (await backupChanges(request({ backupId: newer }))).json()
    expect(detail.comparedWith).toBe(count < 300 ? older : null)
    const reads = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/metadata.json"))
    expect(reads).toHaveLength(count < 300 ? count + 2 : 301)
  })

  it("limits history changes to the first baseline and 30 older comparable manifests", async () => {
    storage(Object.fromEntries(ids.map((id, index) => [`${id}/metadata.json`, metadata[index]])))
    const { backups } = await (await listBackups(request({ appId: "lookback-fixture" }))).json()
    expect(backups[0]).toMatchObject({ id: ids[0], ...expected })
  })
})

describe("backup history", () => {
  it.each([false, true])("keeps item-only retries out of the latest backup and comparison chain (summary=%s)", async summary => {
    const oldRetry = "backup-2026-09-24-030000"
    const retry = "backup-retry-2026-09-26-020000"
    const pending = "backup-retry-2026-09-27-020000"
    const retryManifest = { Status: "CompletedWithWarnings", RetryOf: "desktop-source", Items: fingerprint({ "DeviceConfigurations/1": ["A.json", "other"] }) }
    storage({
      ...blobs,
      [`${oldRetry}/metadata.json`]: retryManifest,
      [`${retry}/metadata.json`]: retryManifest,
      [`${retry}/DeviceConfigurations/A.json`]: { id: "1", displayName: "A" },
      [`${pending}/DeviceConfigurations/A.json`]: { id: "1", displayName: "A" },
    })
    const { backups, retryBackups } = await (await listBackups(request({ summary, appId: "contoso-retry-fixture" }))).json()
    expect(backups.map((backup: { id: string }) => backup.id)).toEqual([newer, older, "backup-2026-09-20-020000"])
    expect(backups[0]).toMatchObject({ totalPolicies: 2, comparedWith: older, changes: { added: 1, modified: 1, removed: 1 } })
    expect(retryBackups).toMatchObject([pending, retry, oldRetry].map(id => ({
      id, comparedWith: null, changes: null, scope: { description: "Failed items only" },
    })))
    const detail = await (await backupChanges(request({ backupId: newer }))).json()
    expect(detail).toMatchObject({ comparedWith: older, changes: [{ change: "removed", id: "2" }, { change: "modified", id: "1" }, { change: "added", id: "3" }] })
    const contents = await (await listContents(request({ backupId: retry }))).json()
    expect(contents).toMatchObject({ totalPolicies: 1, content: { groups: [{ policies: [{ path: `${retry}/DeviceConfigurations/A.json` }] }] } })
  })

  it("passes over item-only snapshots for both drift and scheduled comparison", async () => {
    const itemOnly = "backup-retry-2026-09-24-040000"
    const markerOnly = "backup-2026-09-24-030000"
    const folders = [newer, itemOnly, markerOnly, older].map(name => parseBackupName(name)!)
    const load = vi.fn(async (id: string) => ({ Status: "Success", ...(id === markerOnly ? { RetryOf: "desktop-source" } : {}) }))
    const options = { folders, tenantId: args.tenantId, load }
    await expect(selectBackupPair({ ...options, limit: 2 })).resolves.toMatchObject({ baseline: { name: older }, comparison: { name: newer } })
    await expect(selectBackupPair({ ...options, comparison: newer })).resolves.toMatchObject({ baseline: { name: older }, comparison: { name: newer } })
    await expect(selectBackupPair({ ...options, baseline: markerOnly, comparison: newer })).rejects.toMatchObject({ code: "BACKUP_INCOMPLETE" })
    expect(load).not.toHaveBeenCalledWith(itemOnly)
  })

  it("uses fixed guidance when an Azure response claims backup files are unavailable", async () => {
    storage(blobs)
    const account = "private-admin@example.test"
    const served = globalThis.fetch
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith(`${newer}/metadata.json`)) {
        return new Response(`<Error><Code>BackupUnavailable</Code><Message>Could not read the files for ${account}.</Message></Error>`, { status: 409 })
      }
      return served(input, init)
    }))
    for (const summary of [false, true]) {
      const listed = await (await listBackups(request({ summary }))).json()
      expect(JSON.stringify(listed)).not.toContain(account)
      expect(listed.backups.find((backup: { id: string }) => backup.id === newer)).toMatchObject({
        status: "unavailable", error: expect.stringContaining("HTTP 409, BackupUnavailable"),
      })
    }
  })

  it("reports a backup's coverage with the types it did not read in full, and nothing for a backup that does not record it", async () => {
    const recorded = "backup-2026-11-10-020000"
    const included = ["DeviceConfigurations", "PowerShellScripts", "DeviceCategories", "Apps", "CompliancePolicies"]
    storage({
      ...blobs,
      [`${recorded}/metadata.json`]: {
        Status: "Success", Failures: 0, Scope: { Included: included, Excluded: [] }, SkippedTypes: ["PowerShellScripts"], FailedTypes: [], Items: {}, Coverage: "Incomplete",
        Outcomes: [
          { Folder: "DeviceConfigurations", Outcome: "saved", Saved: 2 },
          { Folder: "PowerShellScripts", Outcome: "skipped", Cause: "permission", Reason: "Access was denied." },
          { Folder: "DeviceCategories", Outcome: "skipped", Cause: "permission", Reason: "The Backup Reader has no permission for this type.", Reader: true },
          { Folder: "Apps", Outcome: "failed", Error: "Timed out", Saved: 0 },
          { Folder: "CompliancePolicies", Outcome: "saved", Saved: 0 },
        ],
      },
    })
    const { backups } = await (await listBackups(request({}))).json()
    // The status is unchanged; coverage is next to it.
    expect(backups[0]).toMatchObject({ id: recorded, status: "Success", failures: 0, skippedTypes: ["PowerShellScripts"], coverage: "incomplete", notRead: ["PowerShellScripts", "DeviceCategories", "Apps"] })
    expect(backups[0]).toMatchObject({
      scope: { included },
      emptyTypes: ["CompliancePolicies"],
      readableTypes: ["DeviceConfigurations", "CompliancePolicies"],
      notReadCauses: { PowerShellScripts: "permission", DeviceCategories: "permission" },
      notReadReasons: { PowerShellScripts: "Access was denied.", DeviceCategories: "The Backup Reader has no permission for this type.", Apps: "Timed out" },
    })
    // Backups made before coverage was recorded: not known, which is never shown as incomplete.
    expect(backups[1]).toMatchObject({ id: newer, coverage: null, notRead: [] })
  })

  it("includes preflight permission skips when listing a backup with a saved type", async () => {
    storage({
      [`${newer}/metadata.json`]: {
        BackupFolder: newer, Status: "Success", RunbookVersion: "desktop", Trigger: "manual",
        ItemCounts: { CompliancePolicies: 1, TotalPolicies: 1 },
        Scope: { Included: ["CompliancePolicies"], Excluded: [] },
        Failures: 0, SkippedTypes: [], FailedTypes: [], Coverage: "Incomplete",
        Outcomes: [
          { Folder: "CompliancePolicies", Outcome: "saved", Saved: 1 },
          { Folder: "DeviceConfigurations", Outcome: "skipped", Cause: "permission", Reason: "The app lacks permission." },
        ],
        Items: fingerprint({ "CompliancePolicies/1": ["A.json", "a"] }),
      },
      [`${newer}/CompliancePolicies/A.json`]: { id: "1", displayName: "A" },
    })
    const { backups } = await (await listBackups(request({}))).json()
    expect(backups[0]).toMatchObject({
      scope: { included: ["CompliancePolicies", "DeviceConfigurations"] },
      readableTypes: ["CompliancePolicies"], notRead: ["DeviceConfigurations"],
      notReadCauses: { DeviceConfigurations: "permission" },
    })
  })

  it("returns the same unknown types as the detail dialog when the only change is in an unread type", async () => {
    const scope = { Included: ["DeviceConfigurations", "CompliancePolicies"], Excluded: [] }
    const unchanged = fingerprint({ "CompliancePolicies/1": ["Compliance.json", "same"] })
    storage({
      [`${older}/metadata.json`]: {
        Status: "Success", Scope: scope, Coverage: "Complete",
        Items: { ...unchanged, ...fingerprint({ "DeviceConfigurations/1": ["A.json", "before"] }) },
        Outcomes: [{ Folder: "DeviceConfigurations", Outcome: "saved", Saved: 1 }, { Folder: "CompliancePolicies", Outcome: "saved", Saved: 1 }],
      },
      [`${newer}/metadata.json`]: {
        Status: "CompletedWithWarnings", Scope: scope, Coverage: "Incomplete", Failures: 1, FailedTypes: ["DeviceConfigurations"],
        Items: unchanged,
        Outcomes: [{ Folder: "DeviceConfigurations", Outcome: "failed", Saved: 0 }, { Folder: "CompliancePolicies", Outcome: "saved", Saved: 1 }],
      },
    })
    const detail = await (await backupChanges(request({ backupId: newer }))).json()
    expect(detail).toMatchObject({ changes: [], unknownTypes: ["DeviceConfigurations"] })
    const { backups } = await (await listBackups(request({}))).json()
    expect(backups[0]).toMatchObject({
      id: newer, comparedWith: older, changes: { added: 0, modified: 0, removed: 0 }, unknownTypes: detail.unknownTypes,
    })
  })

  it("reports real duration, trigger, scope, counts and item changes for the types both backups hold", async () => {
    storage(blobs)
    const { backups } = await (await listBackups(request({}))).json()
    expect(backups.map((backup: { id: string }) => backup.id)).toEqual([newer, older, "backup-2026-09-20-020000"])
    expect(backups[0]).toMatchObject({
      type: "manual",
      status: "Success",
      duration: 42,
      totalPolicies: 2,
      counts: { DeviceConfigurations: 2 },
      scope: { excluded: ["Apps"], description: "Everything except apps" },
      // Reader is not in the newer backup's scope, so it is not reported as deleted.
      changes: { added: 1, modified: 1, removed: 1 },
      comparedWith: older,
    })
    const stored = (name: string) => JSON.stringify(blobs[name as keyof typeof blobs]).length
    expect(backups[0].sizes).toEqual({ DeviceConfigurations: stored(`${newer}/DeviceConfigurations/A.json`) + stored(`${newer}/DeviceConfigurations/C & D.json`) })
    expect(backups[1].sizes).toEqual({ DeviceConfigurations: stored(`${older}/DeviceConfigurations/A.json`) + stored(`${older}/DeviceConfigurations/B.json`), Apps: stored(`${older}/Apps/Reader.json`) })
    expect(backups[1]).toMatchObject({ type: "scheduled", counts: { DeviceConfigurations: 2, Apps: 1 }, changes: null, comparedWith: null })
    expect(backups[2]).toMatchObject({ status: "incomplete", type: null, scope: null })
    expect(backups[0]).not.toHaveProperty("fingerprint")
  })

  it("lists the changed items with their changed settings", async () => {
    storage(blobs)
    const response = await backupChanges(request({ backupId: newer }))
    expect(response.status).toBe(200)
    const { comparedWith, changes } = await response.json()
    expect(comparedWith).toBe(older)
    expect(changes.map((change: { change: string; name: string }) => `${change.change} ${change.name}`)).toEqual(["removed B", "modified A", "added C & D"])
    expect(changes[1].fields).toEqual([{ field: "value", oldValue: 1, newValue: 2 }])
  })

  it("explains when a backup cannot be compared", async () => {
    storage(blobs)
    const response = await backupChanges(request({ backupId: "backup-2026-09-20-020000" }))
    expect(response.status).toBe(409)
  })

  it("says why an encrypted backup's metadata cannot be opened, in both list modes", async () => {
    storage(blobs)
    const served = globalThis.fetch as unknown as (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes(`${newer}/metadata.json`)) throw new FetchApplicationError(new Error("Backup authentication failed. Import the correct recovery key or recover an undamaged snapshot."))
      return served(input, init)
    }))
    for (const summary of [false, true]) {
      const { backups } = await (await listBackups(request({ summary }))).json()
      const failed = backups.find((backup: { id: string }) => backup.id === newer)
      expect(failed).toMatchObject({ status: "unknown", error: "Backup authentication failed. Import the correct recovery key or recover an undamaged snapshot." })
      expect(backups.find((backup: { id: string }) => backup.id === older)).toMatchObject({ status: "Success" })
    }
  })
})

describe("backups the list cannot place", () => {
  const stopped = "backup-2026-09-26-020000"
  const shared = { ...blobs, [`${stopped}/${BACKUP_OWNER_FILE}`]: { Source: "TenuVault Desktop", TenantId: "tenant", RunId: "desktop-stopped" }, [`${stopped}/DeviceConfigurations/A.json`]: { id: "1" } }

  it("distinguishes confirmed ownership from untagged Azure backups for documentation", async () => {
    storage({ ...blobs, [`${newer}/metadata.json`]: { TenantId: args.tenantId, Status: "Success" } })
    const response = await listBackups(request({}))
    const { backups } = await response.json()
    expect(backups).toContainEqual(expect.objectContaining({ id: newer, owned: true }))
    expect(backups).toContainEqual(expect.objectContaining({ id: older, owned: false }))
  })

  it("leaves out a folder whose ownership marker could not be read, in both list modes, and counts it", async () => {
    storage(shared)
    const served = globalThis.fetch as unknown as (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    let busy = true
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (busy && String(input).endsWith(`${stopped}/${BACKUP_OWNER_FILE}`)) return new Response("<Error><Code>ServerBusy</Code></Error>", { status: 503 })
      return served(input, init)
    }))
    for (const summary of [false, true]) {
      const listed = await (await listBackups(request({ summary }))).json()
      expect(listed.unresolved).toBe(1)
      expect(listed.backups.map((backup: { id: string }) => backup.id)).toEqual([newer, older, "backup-2026-09-20-020000"])
    }
    busy = false
    for (const summary of [false, true]) {
      const listed = await (await listBackups(request({ summary }))).json()
      expect(listed.unresolved).toBe(0)
      expect(listed.backups.find((backup: { id: string }) => backup.id === stopped)).toMatchObject({ runId: "desktop-stopped", status: "incomplete" })
    }
  })

  it.each([42, "", null])("trusts only the resolved owner for a manifest whose TenantId is %j, in both list modes (review repro)", async (invalid) => {
    const placed = "backup-2026-09-27-020000", unplaced = "backup-2026-09-28-020000"
    storage({
      ...blobs,
      [`${placed}/metadata.json`]: { TenantId: invalid, Status: "Success" },
      [`${placed}/${BACKUP_OWNER_FILE}`]: { TenantId: "other", RunId: "desktop-other" },
      [`${placed}/DeviceConfigurations/A.json`]: { id: "1" },
      [`${unplaced}/metadata.json`]: { TenantId: invalid, Status: "Success" },
      [`${unplaced}/DeviceConfigurations/A.json`]: { id: "1" },
    })
    for (const summary of [false, true]) {
      const listed = await (await listBackups(request({ summary }))).json()
      const ids = listed.backups.map((backup: { id: string }) => backup.id)
      // The marker names another tenant, so its row never reaches this tenant.
      expect(ids).not.toContain(placed)
      // A tenant the manifest records but nobody can read is not "no tenant": left out and counted.
      expect(ids).not.toContain(unplaced)
      expect(listed.unresolved).toBe(1)
    }
  })

  it("leaves out a folder whose ownership marker is oversized as unresolved, in both list modes, reading it only to the cap", async () => {
    const big = "backup-2026-09-27-020000"
    storage({ ...blobs, [`${big}/${BACKUP_OWNER_FILE}`]: {}, [`${big}/DeviceConfigurations/A.json`]: { id: "1" } })
    const served = globalThis.fetch as unknown as (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    const bodies: Array<ReturnType<typeof endlessBody>> = []
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith(`${big}/${BACKUP_OWNER_FILE}`)) return served(input, init)
      const body = endlessBody(40, new TextEncoder().encode('{"TenantId":"'))
      bodies.push(body)
      return new Response(body.body)
    }))
    for (const summary of [false, true]) {
      const listed = await (await listBackups(request({ summary }))).json()
      expect(listed.unresolved).toBe(1)
      expect(listed.backups.map((backup: { id: string }) => backup.id)).not.toContain(big)
    }
    expect(bodies.length).toBeGreaterThan(0)
    for (const body of bodies) expect(body.pulled()).toBeLessThan(40)
  })

  it("lists a backup whose manifest records an invalid tenant only when its marker names this tenant", async () => {
    const own = "backup-2026-09-27-020000"
    storage({ ...blobs, [`${own}/metadata.json`]: { TenantId: 42, Status: "Success" }, [`${own}/${BACKUP_OWNER_FILE}`]: { TenantId: "tenant" }, [`${own}/DeviceConfigurations/A.json`]: { id: "1" } })
    for (const summary of [false, true]) {
      const listed = await (await listBackups(request({ summary }))).json()
      expect(listed.backups.find((backup: { id: string }) => backup.id === own)).toMatchObject({ status: "unknown", error: expect.stringContaining("records a tenant that is not valid") })
    }
  })

  it("places a folder whose manifest cannot be read by its ownership marker, in both list modes", async () => {
    const foreignBoth = "backup-2026-09-27-020000"
    const foreignMarker = "backup-2026-09-28-020000"
    const own = "backup-2026-09-29-020000"
    storage({
      ...blobs,
      // Another tenant's backups in a shared container. Their manifests do not answer.
      [`${foreignBoth}/metadata.json`]: { Status: "Success", TenantId: "other" }, [`${foreignBoth}/${BACKUP_OWNER_FILE}`]: { TenantId: "other", RunId: "desktop-other" },
      [`${foreignMarker}/metadata.json`]: { Status: "Success", TenantId: "other" }, [`${foreignMarker}/${BACKUP_OWNER_FILE}`]: { TenantId: "other", RunId: "desktop-other-2" },
      [`${own}/metadata.json`]: { Status: "Success", TenantId: "tenant", RunId: "desktop-own" }, [`${own}/${BACKUP_OWNER_FILE}`]: { TenantId: "tenant", RunId: "desktop-own" },
    })
    const served = globalThis.fetch as unknown as (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    const busy = (input: RequestInfo | URL) => String(input).endsWith("/metadata.json") && [foreignBoth, foreignMarker, own].some((name) => String(input).includes(name))
      || String(input).endsWith(`${foreignBoth}/${BACKUP_OWNER_FILE}`)
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => busy(input) ? new Response("<Error><Code>ServerBusy</Code></Error>", { status: 503 }) : served(input, init)))
    for (const summary of [false, true]) {
      const listed = await (await listBackups(request({ summary }))).json()
      // Both reads failed: left out and counted. The marker names another tenant: left out silently.
      expect(listed.unresolved).toBe(1)
      expect(listed.backups.map((backup: { id: string }) => backup.id)).toEqual([own, newer, older, "backup-2026-09-20-020000"])
      // This tenant's folder stays, its status unknown; its run is not matched, so a failed run counts through its attempt.
      expect(listed.backups[0]).toMatchObject({ status: "unknown", runId: null })
    }
  })

  it("lists a manifest recorded as Failed with the cancel message as Cancelled, in both list modes", async () => {
    storage({ ...blobs, [`${newer}/metadata.json`]: { ...blobs[`${newer}/metadata.json`], Status: "Failed", Error: "Backup cancelled by you. This run is never offered as a complete backup." } })
    for (const summary of [false, true]) {
      const { backups } = await (await listBackups(request({ summary }))).json()
      expect(backups.find((backup: { id: string }) => backup.id === newer)).toMatchObject({ status: "Cancelled" })
      expect(backups.find((backup: { id: string }) => backup.id === older)).toMatchObject({ status: "Success" })
    }
  })
})

describe("desktop run ownership in Backup History", () => {
  it.each([false, true])("lists an interrupted run after restart and keeps the background runner's live run (summary=%s)", async (summary) => {
    const state = new Map<string, string>()
    const store = { get: (key: string) => state.get(key) ?? null, set: (key: string, value: string) => { state.set(key, value) }, delete: (key: string) => { state.delete(key) } }
    const backupName = (at: Date) => `backup-${at.toISOString().slice(0, 19).replace("T", "-").replaceAll(":", "")}`
    const now = new Date()
    const stoppedAt = new Date(now.getTime() - 3 * 60_000)
    const unknownAt = new Date(now.getTime() - 2 * 60_000)
    const newerAt = new Date(now.getTime() - 60_000)
    const interrupted = { id: "desktop-interrupted", tenantId: args.tenantId, storageAccountName: args.storageAccountName, startTime: stoppedAt.toISOString() }
    new BackupRunHistory(store).remember([interrupted])
    const history = new BackupRunHistory(store)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const engine = new BackupEngine({
      fetch: async () => new Response(null, { status: 404 }),
      getToken: async () => { throw new Error("Must use the background runner's credentials") },
      unattendedTokens: () => ({
        mode: "app-only",
        graph: async () => { await gate; throw new Error("Stopped by the test") },
        storage: async () => "token",
      }),
      now: () => now,
      onStarted: job => history.remember([job]),
    })
    const live = engine.start({ tenantId: args.tenantId, clientId: args.appId, storageAccountName: args.storageAccountName, trigger: "scheduled" })
    const marker = (RunId: string) => ({ Source: "TenuVault Desktop", TenantId: args.tenantId, RunId })
    const saved: Record<string, unknown> = {
      [`${backupName(stoppedAt)}/${BACKUP_OWNER_FILE}`]: marker(interrupted.id),
      [`${backupName(unknownAt)}/${BACKUP_OWNER_FILE}`]: marker("desktop-another-installation"),
      [`${live.backupFolder}/${BACKUP_OWNER_FILE}`]: marker(live.id),
    }
    storage(saved)
    const list = async () => {
      const response = await listBackups(request({ summary }), (tenant, account, id) =>
        engine.isRunActive(tenant, account, id) ? "running" : history.owns(tenant, account, id) ? "incomplete" : undefined)
      expect(response.status).toBe(200)
      const { backups } = await response.json()
      return Object.fromEntries(backups.map((row: { runId: string; status: string }) => [row.runId, row.status]))
    }
    try {
      expect(live.authMode).toBe("app-only")
      expect(await list()).toEqual({ [interrupted.id]: "incomplete", "desktop-another-installation": "running", [live.id]: "running" })
      saved[`${backupName(newerAt)}/metadata.json`] = { TenantId: args.tenantId, RunId: "desktop-newer", Status: "Success" }
      expect(await list()).toMatchObject({ [interrupted.id]: "incomplete", "desktop-newer": "Success", [live.id]: "running" })
    } finally {
      release()
      await engine.waitForJob(live)
    }
    expect(await list()).toMatchObject({ [live.id]: "incomplete" })
  })
})

describe("restore preview", () => {
  it("names items, explains blockers and compares with the tenant without changing it", async () => {
    const preview = {
      [`${newer}/DeviceConfigurations/A.json`]: { id: "1", displayName: "A", value: 2 },
      [`${newer}/DeviceConfigurations/Gone.json`]: { id: "gone", displayName: "Gone" },
      [`${newer}/Apps/Reader.json`]: { id: "9", displayName: "Adobe Reader", "@odata.type": "#microsoft.graph.win32LobApp", assignments: [], relationships: [] },
    }
    const methods: string[] = []
    storage({ ...preview, [`${newer}/metadata.json`]: { TenantId: "tenant", Status: "Success" } }, (url) => {
      methods.push(url.pathname)
      if (url.pathname.endsWith("/1")) return Response.json({ id: "1", displayName: "A", value: 2, version: 7, assignments: [] })
      if (url.pathname.endsWith("/9/relationships")) return Response.json({ value: [] })
      if (url.pathname.endsWith("/9")) return Response.json({ id: "9", displayName: "Adobe Reader", "@odata.type": "#microsoft.graph.win32LobApp", assignments: [] })
      return Response.json({ error: { code: "ResourceNotFound" } }, { status: 404 })
    })
    const response = await restorePreview(request({ backupId: newer, paths: Object.keys(preview), live: true }))
    expect(response.status).toBe(200)
    const { items } = await response.json()
    // Plain backups are trusted like any backup: no name prefix and no replace blocker of their own.
    expect(items[0]).toMatchObject({ name: "A", live: "same" })
    expect(items[0].replaceBlocker).toBeUndefined()
    expect(items[1]).toMatchObject({ name: "Gone", live: "missing" })
    expect(items[2]).toMatchObject({ name: "Adobe Reader", live: "same", blocker: expect.stringContaining("Upload the installer again") })
    expect(methods.every((path) => path.startsWith("/beta/"))).toBe(true)
  })

  it("only accepts items from the chosen backup", async () => {
    storage({})
    expect((await restorePreview(request({ backupId: newer, paths: ["other/DeviceConfigurations/A.json"] }))).status).toBe(400)
  })
})
