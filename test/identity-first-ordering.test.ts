vi.hoisted(() => vi.stubGlobal("__TV_LAB_EXPANDED_ENTRA__", true))
import { createHash } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { setObjectIdMapStore } from "../src/main/restore/object-id-map"
import { setDirectoryRestoreService } from "../src/main/restore/directory-dispatch"
import type { DirectoryRestoreService } from "../src/main/restore/directory-service"
import { setRestoreJournalStore } from "../src/main/storage/restore-journal"
import { NextRequest } from "../src/main/api/next-server-shim"
import { POST as revertPolicy } from "../src/portal/app/api/revert-policy/route"
import { POST as restoreDirectory } from "../src/portal/app/api/restore-directory/route"
import { POST as restoreBackup } from "../src/portal/app/api/restore-backup/route"
import { POST as restorePreview } from "../src/portal/app/api/restore-preview/route"
import { snapshotHash } from "../src/portal/lib/policies/backup-manifest"
import type { GraphCall } from "../src/portal/lib/policies/graph-restore"
import { previewAssignedGroups } from "../src/portal/lib/policies/group-restore"
import { BACKUP_ASSIGNED_GROUPS_FILE } from "../src/shared/constants"
import { IDENTITY_CHECK_FAILED_MESSAGE, IDENTITY_FIRST_MESSAGE, type AssignedGroupSnapshot, type AssignedGroupsFile } from "../src/shared/intune/assigned-groups"
import type { Item } from "../src/shared/intune/registry"
import { CLIENT, TENANT } from "./helpers/backup-fixture"

const GROUP = "abcdef00-0000-0000-0000-000000000001"
const RECYCLED = "abcdef00-0000-0000-0000-000000000021"
const DELETED = "abcdef00-0000-0000-0000-000000000022"
const BLOCKED = "abcdef00-0000-0000-0000-000000000023"
const DEVICE = "abcdef00-0000-0000-0000-000000000024"
const NESTED = "abcdef00-0000-0000-0000-000000000025"
const BACKUP = "backup-2026-09-25-120000"
const POLICY = "12345678-0000-0000-0000-000000000001"
const POLICY_PATH = `${BACKUP}/DeviceConfigurations/Pilot.json`
const respond = (status: number, body: Item = {}) => ({ status, body })
const group: AssignedGroupSnapshot = {
  id: GROUP, displayName: "Contoso Sales Devices", description: null, mailNickname: "Contoso.Sales", securityEnabled: true, mailEnabled: false, groupTypes: [],
  members: [{ id: RECYCLED, type: "user" }, { id: DELETED, type: "user" }, { id: BLOCKED, type: "user" }, { id: DEVICE, type: "device" }, { id: NESTED, type: "group" }],
}
const file: AssignedGroupsFile = { version: 2, capturedAt: "2026-09-25T12:00:00Z", groups: { [GROUP]: group } }
const fileBody = JSON.stringify(file)
const policy: Item = {
  id: POLICY, displayName: "Pilot policy", "@odata.type": "#microsoft.graph.windows10CustomConfiguration", omaSettings: [],
  assignments: [{ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: GROUP } }],
}
const request = (body: object) => new NextRequest("http://tenuvault.internal/api/restore-backup", { method: "POST", body: JSON.stringify(body) })
const credentials = { tenantId: TENANT, appId: CLIENT, clientSecret: "placeholder", storageAccountName: "storage", backupId: BACKUP }
const previewRequest = { ...credentials, paths: [POLICY_PATH], live: false, assignments: true }
const restoreRequest = {
  ...credentials, restoreType: "selective", mode: "replace", assignments: true, selectedPolicies: [{ path: POLICY_PATH }],
  confirmGroupChanges: true, groupResolutions: [{ sourceGroupId: GROUP, action: "recreate" }],
}
const service = (unfinished: () => Promise<unknown>) => setDirectoryRestoreService({ unfinished } as unknown as DirectoryRestoreService)
const unfinished = (...folders: string[]) => async () => ({ owner: "", pages: folders.map((folder, index) => ({ runId: `run-${index}`, path: `${BACKUP}/${folder}/Contoso.json` })) })

/** Answers the member lookups the way a tenant with one recycled user would. */
const tenantGraph: GraphCall = async (method, path) => {
  if (method === "POST" && path === "directoryObjects/getByIds") return respond(200, { value: [{ id: NESTED }] })
  if (path === `directory/deletedItems/${RECYCLED}?$select=id`) return respond(200, { id: RECYCLED })
  if (path === `directory/deletedItems/${DELETED}?$select=id`) return respond(404)
  if (path === `directory/deletedItems/${BLOCKED}?$select=id`) return respond(403)
  if (method === "GET" && path.startsWith("identity/conditionalAccess/policies?")) return respond(200, { value: [] })
  if (path.startsWith("groups?")) return respond(200, { value: [] })
  return respond(404)
}

function routeFixture(graph: GraphCall) {
  const calls: Array<{ method: string; path: string }> = []
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.hostname === "login.microsoftonline.com") return Response.json({ access_token: "unknown-claims" })
    if (url.hostname.endsWith(".blob.core.windows.net")) {
      if (url.pathname.endsWith("/metadata.json")) return Response.json({
        TenantId: TENANT, BackupFolder: BACKUP, Status: "Success", Failures: 0, FormatVersion: 2,
        AssignedGroups: { file: BACKUP_ASSIGNED_GROUPS_FILE, count: 1, sha256: createHash("sha256").update(fileBody).digest("hex") },
        Items: { [`DeviceConfigurations/${POLICY}`]: { file: "Pilot.json", hash: snapshotHash(policy) } },
      })
      if (url.pathname.endsWith(`/${BACKUP_ASSIGNED_GROUPS_FILE}`)) return new Response(fileBody)
      if (url.pathname.endsWith(POLICY_PATH)) return Response.json(policy)
      return new Response(null, { status: 404 })
    }
    if (url.hostname === "graph.microsoft.com") {
      const match = /^\/(beta|v1\.0)\/(.+)$/.exec(url.pathname + url.search)!
      const method = (init?.method ?? "GET") as Parameters<GraphCall>[0]
      calls.push({ method, path: match[2]! })
      const response = await graph(method, match[2]!, init?.body ? JSON.parse(String(init.body)) as Item : undefined, { version: match[1] as "beta" | "v1.0" })
      return response.status === 204 ? new Response(null, { status: 204 }) : Response.json(response.body, { status: response.status })
    }
    throw new Error(`Unexpected request to ${url.hostname}`)
  }))
  return calls
}

beforeEach(() => {
  const journal = new Map<string, string>()
  setRestoreJournalStore({ get: key => journal.get(key) ?? null, set: (key, value) => { journal.set(key, value) }, delete: key => { journal.delete(key) } })
  setObjectIdMapStore({ get: () => null, set: () => {}, delete: () => {} })
})
afterEach(() => vi.unstubAllGlobals())

describe("Identity-first ordering guard", () => {
  it.each(["Users", "EntraDevices"])("refuses group changes with 409 while a %s restore is unfinished, before any Graph call", async folder => {
    service(unfinished("Groups", folder))
    const calls = routeFixture(tenantGraph)
    const response = await restoreBackup(request(restoreRequest))
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: IDENTITY_FIRST_MESSAGE })
    expect(calls).toEqual([])
  })

  it.each(["Users", "EntraDevices", "unreadable"])("blocks Drift and dedicated group writes for %s", async folder => {
    service(folder === "unreadable" ? async () => { throw new Error("offline") } : unfinished(folder))
    const calls = routeFixture(tenantGraph)
    for (const response of [
      await revertPolicy(request({ ...credentials, policyId: POLICY, policyType: "DeviceConfigurations", backupPath: POLICY_PATH, action: "restore" })),
      await restoreDirectory(request({ ...credentials, path: `${BACKUP}/Groups/Pilot.json`, action: "restore", stage: "relationships", runId: "run" })),
    ]) {
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ error: folder === "unreadable" ? IDENTITY_CHECK_FAILED_MESSAGE : IDENTITY_FIRST_MESSAGE })
    }
    expect(calls).toEqual([])
  })

  it("proceeds when only an unrelated folder is unfinished", async () => {
    service(unfinished("Groups", "ConditionalAccess"))
    const calls = routeFixture(async (method, path) => path === "groups" ? respond(403) : tenantGraph(method, path))
    const response = await restoreBackup(request(restoreRequest))
    expect(response.status).toBe(200)
    expect(calls.some(call => call.method === "POST" && call.path === "groups")).toBe(true)
  })

  it("fails closed with 409 when unfinished restores cannot be read", async () => {
    service(async () => { throw new Error("A signed-in desktop connection is required.") })
    const calls = routeFixture(tenantGraph)
    const response = await restoreBackup(request(restoreRequest))
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: IDENTITY_CHECK_FAILED_MESSAGE })
    expect(calls).toEqual([])
  })

  it("blocks ordinary policy writes even when group decisions are skip-only", async () => {
    const check = vi.fn(unfinished("Users"))
    service(check)
    routeFixture(tenantGraph)
    const response = await restoreBackup(request({ ...restoreRequest, confirmGroupChanges: undefined, groupResolutions: [{ sourceGroupId: GROUP, action: "skip" }] }))
    expect(response.status).toBe(409)
    expect(check).toHaveBeenCalled()
  })

  it("adds the same text to the preview instead of failing", async () => {
    service(unfinished("Users"))
    routeFixture(tenantGraph)
    const response = await restorePreview(request(previewRequest))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ groupPreview: { identityWarning: IDENTITY_FIRST_MESSAGE, groups: [{ sourceGroupId: GROUP, status: "recreate" }] } })

    service(async () => { throw new Error("offline") })
    expect(await (await restorePreview(request(previewRequest))).json()).toMatchObject({ groupPreview: { identityWarning: IDENTITY_CHECK_FAILED_MESSAGE } })

    service(unfinished("Groups"))
    expect((await (await restorePreview(request(previewRequest))).json()).groupPreview).not.toHaveProperty("identityWarning")
  })
})

describe("Missing member reasons", () => {
  it("says what to recover first for each missing member", async () => {
    const graph = vi.fn(tenantGraph)
    const preview = await previewAssignedGroups(graph, [policy], file, undefined, TENANT)
    expect(preview.groups[0]!.missingMembers).toEqual([
      { id: RECYCLED, type: "user", reason: "recycle" },
      { id: DELETED, type: "user", reason: "recreate" },
      { id: BLOCKED, type: "user", reason: "unknown" },
      { id: DEVICE, type: "device", reason: "device" },
    ])
    // Only users are looked up in the recycle bin, one read each, and nothing is written.
    expect(graph.mock.calls.filter(([, path]) => path.startsWith("directory/deletedItems/"))).toHaveLength(3)
    expect(graph.mock.calls.every(([method]) => method === "GET" || method === "POST")).toBe(true)
  })

  it("reports groups and other members as gone, and a failed read as unknown, without failing the preview", async () => {
    const nested = { ...group, members: [{ id: NESTED, type: "group" as const }, { id: DEVICE, type: "other" as const }, { id: RECYCLED, type: "user" as const }] }
    const graph: GraphCall = async (method, path) => {
      if (path.startsWith("directory/deletedItems/")) throw new Error("network down")
      return method === "POST" ? respond(200, { value: [] }) : tenantGraph(method, path)
    }
    const preview = await previewAssignedGroups(graph, [policy], { ...file, groups: { [GROUP]: nested } }, undefined, TENANT)
    expect(preview.groups[0]).toMatchObject({ memberCheckStatus: "checked", missingMembers: [
      { id: NESTED, reason: "gone" }, { id: DEVICE, reason: "gone" }, { id: RECYCLED, reason: "unknown" },
    ] })
  })
})
