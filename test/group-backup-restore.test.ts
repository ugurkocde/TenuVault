import * as constants from "../src/shared/constants"
import { serializeManifest } from "../src/main/backup/engine"
import { createHash } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import JSZip from "jszip"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { directoryMappingKey } from "../src/main/restore/directory-object-state"
import { deviceGroupSources } from "../src/main/restore/device-groups"
import { setDirectoryRestoreService } from "../src/main/restore/directory-dispatch"
import type { DirectoryRestoreService } from "../src/main/restore/directory-service"
import { resolveObjectIds, setObjectIdMapStore } from "../src/main/restore/object-id-map"
import { saveWrite, setRestoreJournalStore, writeRecords } from "../src/main/storage/restore-journal"
import type { BlobWriter } from "../src/main/backup/blob-writer"
import { RetentionManifestMismatch, verifyHalf } from "../src/main/backup/retention-verification"
import { importArchive, reviewArchive } from "../src/main/backup/archive"
import { importLargeArchive, exportMixedArchive, reviewLargeArchive } from "../src/main/backup/large-archive"
import { NextRequest } from "../src/main/api/next-server-shim"
import { backupBlobName, LARGE_BACKUP_CONTAINER } from "../src/shared/backup-storage"
import { LocalBlobStore } from "../src/main/storage/local-blob-store"
import { POST as restoreBackup } from "../src/portal/app/api/restore-backup/route"
import { POST as validateRestore } from "../src/portal/app/api/restore-validate/route"
import { POST as restorePreview } from "../src/portal/app/api/restore-preview/route"
import { snapshotHash } from "../src/portal/lib/policies/backup-manifest"
import { graphCaller, type GraphCall } from "../src/portal/lib/policies/graph-restore"
import { applyGroupResolutions, previewAssignedGroups, readAssignedGroups, setGroupReplicationWait } from "../src/portal/lib/policies/group-restore"
import { BACKUP_ASSIGNED_GROUPS_FILE, BACKUP_CONTAINER, BACKUP_FORMAT_VERSION, localStorageAccountName } from "../src/shared/constants"
import { hasGroupReadPermission, hasGroupWritePermission } from "../src/shared/group-access"
import {
  buildGroupCreatePayload, extractAssignmentGroupIds, groupCreateBlocker, parseAssignedGroupsFile, parseGroupResolutions, sanitizeMailNickname,
  type AssignedGroupsFile,
} from "../src/shared/intune/assigned-groups"
import { readGroupStates } from "../src/shared/intune/group-reads"
import { INTUNE_TYPES, type Item } from "../src/shared/intune/registry"
import { memoryStore } from "./helpers"
import { fixture, CLIENT, jwt, scriptedGraph, TENANT } from "./helpers/backup-fixture"
import { assignment, assignedGroupMembersPath, assignedGroupRoutes, DEVICE, DYNAMIC, dynamicGroup, groupDetail, NESTED, POLICY, policy, STATIC, staticGroup, USER } from "./helpers/assigned-group-fixture"

const LIVE = "abcdef00-0000-0000-0000-000000000003"
const MISSING = "abcdef00-0000-0000-0000-000000000004"
const UNSUPPORTED = "abcdef00-0000-0000-0000-000000000005"
const TARGET = "abcdef00-0000-0000-0000-000000000006"
const CREATED = "abcdef00-0000-0000-0000-000000000007"
const BACKUP = "backup-2026-09-25-120000"
const LARGE = "backup-large-2026-09-25-120000"
const POLICY_PATH = `${BACKUP}/DeviceConfigurations/Pilot.json`
const V1 = { version: "v1.0" }
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")
const grant = (...scopes: string[]) => ({ kind: "delegated" as const, permissions: new Set(scopes) })
const unsupported = { ...staticGroup, id: UNSUPPORTED, displayName: "Synced Devices", onPremisesSyncEnabled: true }
const file: AssignedGroupsFile = { version: 2, capturedAt: "2026-09-25T12:00:00Z", groups: { [STATIC]: staticGroup, [DYNAMIC]: dynamicGroup, [UNSUPPORTED]: unsupported } }
const fileBody = JSON.stringify(file, null, 2)
const groupManifest = { file: BACKUP_ASSIGNED_GROUPS_FILE, count: 3, sha256: sha256(fileBody) }
const respond = (status: number, body: Item = {}) => ({ status, body })
const NEW_USER = "abcdef00-0000-0000-0000-000000000011"
const NEW_DEVICE = "abcdef00-0000-0000-0000-000000000012"
const memberRef = (id: string) => ({ "@odata.id": `https://graph.microsoft.com/v1.0/directoryObjects/${id}` })
/** Answers directoryObjects/getByIds with the IDs that are live; anything else is reported as gone. */
const byIds = (...live: string[]) => (body: Item | undefined) => respond(200, { value: ((body?.ids ?? []) as string[]).filter(id => live.includes(id)).map(id => ({ id })) })
const request = (body: object) => new NextRequest("http://tenuvault.internal/api/restore-backup", { method: "POST", body: JSON.stringify(body) })
const credentials = { tenantId: TENANT, appId: CLIENT, clientSecret: "placeholder", storageAccountName: "storage", backupId: BACKUP }
const restoreRequest = { ...credentials, restoreType: "selective", mode: "replace", assignments: true, selectedPolicies: [{ path: POLICY_PATH }] }
let mappings: Map<string, string>
let waits: number[]
beforeEach(() => {
  waits = []
  setGroupReplicationWait(async ms => { waits.push(ms) })
  const journal = new Map<string, string>()
  setRestoreJournalStore({ get: key => journal.get(key) ?? null, set: (key, value) => { journal.set(key, value) }, delete: key => { journal.delete(key) } })
  mappings = new Map()
  setObjectIdMapStore({ get: key => mappings.get(key) ?? null, set: (key, value) => { mappings.set(key, value) }, delete: key => { mappings.delete(key) } })
})
afterEach(() => {
  setGroupReplicationWait()
  vi.unstubAllGlobals()
})

describe("Assigned group snapshots", () => {
  it("extracts sorted unique include, exclude and other group targets while skipping built-in targets", () => {
    expect(extractAssignmentGroupIds({ assignments: [
      assignment(DYNAMIC, "exclusionGroupAssignmentTarget"), assignment(STATIC.toUpperCase()), assignment(STATIC),
      assignment(LIVE, "ALlDevicesAssignmentTarget"), assignment(LIVE, "allLicensedUsersAssignmentTarget"), assignment(LIVE, "allUsersAssignmentTarget"),
      assignment(MISSING, "otherTarget"), assignment("bad-id"), null, { target: null },
    ] })).toEqual([STATIC, DYNAMIC, MISSING])
    expect(extractAssignmentGroupIds({ assignments: null })).toEqual([])
  })

  it("normalizes GUIDs, validates snapshots and rejects invalid or duplicate decisions", () => {
    const group = { ...staticGroup, id: STATIC.toUpperCase() }
    expect(parseAssignedGroupsFile({ ...file, groups: { [STATIC.toUpperCase()]: group } })).toMatchObject({ groups: { [STATIC]: { id: STATIC } } })
    expect(parseAssignedGroupsFile({ ...file, groups: { [LIVE]: group } })).toBeNull()
    expect(parseAssignedGroupsFile({ ...file, groups: { [STATIC]: { ...group, members: [{ id: USER, type: "custom" }] } } })).toBeNull()
    expect(parseGroupResolutions([{ sourceGroupId: STATIC.toUpperCase(), action: "remap", targetGroupId: TARGET.toUpperCase() }])).toEqual([{ sourceGroupId: STATIC, action: "remap", targetGroupId: TARGET }])
    expect(() => parseGroupResolutions([{ sourceGroupId: STATIC, action: "skip" }, { sourceGroupId: STATIC.toUpperCase(), action: "recreate" }])).toThrow("one resolution")
    expect(() => parseGroupResolutions([{ sourceGroupId: STATIC, action: "remap", targetGroupId: "invalid" }])).toThrow("valid target")
    expect(() => parseGroupResolutions([{ sourceGroupId: STATIC, action: "delete" }])).toThrow("remap, recreate or skip")
  })

  it("blocks unsupported group creation and sanitizes bounded mail nicknames", () => {
    expect(groupCreateBlocker(unsupported)).toContain("on-premises")
    expect(groupCreateBlocker({ ...staticGroup, mailEnabled: true })).toContain("mail-enabled security")
    expect(groupCreateBlocker({ ...staticGroup, securityEnabled: false })).toContain("distribution")
    expect(groupCreateBlocker({ ...dynamicGroup, membershipRule: null })).toContain("rule")
    expect(groupCreateBlocker({ ...staticGroup, displayName: " " })).toContain("display name")
    expect(sanitizeMailNickname({ ...staticGroup, mailNickname: "bad alias", displayName: "Pilot Devices !" })).toBe("PilotDevices")
    expect(sanitizeMailNickname({ ...staticGroup, mailNickname: null, displayName: "🚀" })).toBe("group-abcdef00")
    expect(sanitizeMailNickname({ ...staticGroup, mailNickname: "a".repeat(68) }, "-retry")).toBe("a".repeat(58) + "-retry")
    expect(buildGroupCreatePayload({ ...dynamicGroup, membershipRuleProcessingState: null })).toMatchObject({ membershipRuleProcessingState: "On" })
    expect(hasGroupReadPermission()).toBeUndefined()
    expect(hasGroupWritePermission()).toBeUndefined()
    expect(hasGroupWritePermission(grant("Directory.ReadWrite.All"))).toBe(true)
  })
})

it("compacts metadata before refusing a manifest over the reader byte budget", () => {
  const data = { test: "é" }
  const bytes = Buffer.byteLength(JSON.stringify(data))
  expect(serializeManifest(data, bytes)).toBe(JSON.stringify(data))
  expect(() => serializeManifest(data, bytes - 1)).toThrow("read limit")
})

const captureScope = { excluded: INTUNE_TYPES.filter(type => !["Apps", "DeviceConfigurations"].includes(type.folder)).map(type => type.folder) }
function captureFixture(token?: string, deny = false, denyMembers = false, overrides: Record<string, unknown> = {}) {
  return fixture(scriptedGraph({ ...assignedGroupRoutes(deny, denyMembers), ...overrides }), {
    services: () => ({ services: ["intune"] }), ...(token ? { getToken: async () => token } : {}), concurrency: 1,
  })
}

describe("BackupEngine and archives", () => {
  it("captures distinct groups referenced by policies and apps and authenticates the file in metadata", async () => {
    const f = captureFixture(jwt({ scp: "GroupMember.Read.All" }))
    const job = await f.run({ scope: captureScope })
    expect(job, job.log.join("\n")).toMatchObject({ status: "Completed", failures: 0 })
    expect(f.requests.filter(entry => entry.path === groupDetail(STATIC))).toHaveLength(1)
    expect(f.requests.filter(entry => entry.path === groupDetail(DYNAMIC))).toHaveLength(1)
    expect(f.requests.some(entry => entry.path.startsWith(`/v1.0/groups/${DYNAMIC}/members`))).toBe(false)
    const raw = (await f.store.get(f.account, BACKUP_CONTAINER, `${job.backupFolder}/${BACKUP_ASSIGNED_GROUPS_FILE}`)).data
    expect(JSON.parse(raw.toString())).toMatchObject({ version: 2, groups: { [STATIC]: staticGroup, [DYNAMIC]: { membershipRule: dynamicGroup.membershipRule, membershipRuleProcessingState: "Paused" } } })
    expect(JSON.parse(raw.toString()).groups[DYNAMIC]).not.toHaveProperty("members")
    expect(await f.manifest(job)).toMatchObject({
      FormatVersion: BACKUP_FORMAT_VERSION,
      ItemCounts: { Apps: 1, DeviceConfigurations: 1 },
      AssignedGroups: { file: BACKUP_ASSIGNED_GROUPS_FILE, count: 2, sha256: sha256(raw) },
    })
  })

  it.each(["scope", "403"])("keeps policies and apps when group capture is refused by %s", async reason => {
    const f = captureFixture(reason === "scope" ? jwt({ scp: "DeviceManagementConfiguration.Read.All" }) : undefined, reason === "403")
    const job = await f.run({ scope: captureScope })
    expect(job, job.log.join("\n")).toMatchObject({ status: "Completed", failures: 0 })
    expect(f.requests.filter(entry => entry.path.startsWith("/v1.0/groups/"))).toHaveLength(reason === "scope" ? 0 : 1)
    expect(await f.manifest(job)).toMatchObject({ Status: "Success", ItemCounts: { Apps: 1, DeviceConfigurations: 1 }, FormatVersion: 2 })
    expect(await f.files(job)).not.toContain(BACKUP_ASSIGNED_GROUPS_FILE)
    expect(job.log.join("\n")).toContain("GroupMember.Read.All")
  })

  it("warns and omits the snapshot when assigned group JSON exceeds the reader limit", async () => {
    const cap = vi.spyOn(constants, "MAX_BACKUP_ARCHIVE_BYTES", "get").mockReturnValue(16 * 1024)
    try {
      const f = captureFixture(undefined, false, false, {
        [groupDetail(STATIC)]: { ...staticGroup, description: "é".repeat(9000), members: undefined },
      })
      const job = await f.run({ scope: captureScope })
      expect(job).toMatchObject({ status: "Completed", failures: 0, results: { assignedGroupsIncomplete: true } })
      expect(await f.manifest(job)).not.toHaveProperty("AssignedGroups")
      expect(await f.files(job)).not.toContain(BACKUP_ASSIGNED_GROUPS_FILE)
      expect(job.log.join("\n")).toContain("exceeded the size limit")
    } finally { cap.mockRestore() }
  })

  it("keeps the static snapshot when member access is refused", async () => {
    const f = captureFixture(undefined, false, true)
    const job = await f.run({ scope: captureScope })
    expect(job, job.log.join("\n")).toMatchObject({ status: "Completed", failures: 0 })
    expect(await f.file(job, BACKUP_ASSIGNED_GROUPS_FILE)).toMatchObject({
      groups: { [STATIC]: { members: [], membersIncomplete: true } },
      warnings: expect.arrayContaining([expect.stringContaining("partially captured"), expect.stringContaining("GroupMember.Read.All")]),
    })
    expect(job.results?.notices?.filter(notice => notice.level === "warning" && notice.message.includes("GroupMember.Read.All"))).toHaveLength(1)
  })

  it("flags a device group scan as incomplete when an assigned group may have uncaptured members", async () => {
    const snapshot = { ...staticGroup, membersIncomplete: true }
    const read = async (path: string) => path.endsWith(BACKUP_ASSIGNED_GROUPS_FILE)
      ? { ...file, groups: { [STATIC]: snapshot } }
      : {}
    expect(await deviceGroupSources(read, BACKUP, MISSING)).toEqual({ groupIds: [], limited: true })
    expect(await deviceGroupSources(read, BACKUP, DEVICE)).toEqual({ groupIds: [STATIC], limited: false })
  })

  it.each([10_000, 10_001])("counts membership as partial only if unique members exceed the limit (%i)", async count => {
    const member = (i: number) => ({ id: `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`, "@odata.type": "#microsoft.graph.user" })
    const path = assignedGroupMembersPath
    const f = captureFixture(undefined, false, false, {
      [path]: { value: Array.from({ length: 10_000 }, (_, i) => member(i)), "@odata.nextLink": `https://graph.microsoft.com${path}&$skiptoken=last` },
      [path + "&$skiptoken=last"]: { value: [member(count - 1)] },
    })
    const job = await f.run({ scope: captureScope })
    const saved = (await f.file(job, BACKUP_ASSIGNED_GROUPS_FILE))!.groups[STATIC]
    expect(saved.members).toHaveLength(10_000)
    expect(Boolean(saved.membersIncomplete)).toBe(count > 10_000)
    expect(Boolean(job.results?.assignedGroupsIncomplete)).toBe(count > 10_000)
  })

  it("warns when a dynamic group's membership rule is missing", async () => {
    const f = captureFixture(undefined, false, false, { [groupDetail(DYNAMIC)]: { ...dynamicGroup, membershipRule: null } })
    const job = await f.run({ scope: captureScope })
    expect(job).toMatchObject({ status: "Completed", failures: 0, results: { assignedGroupsIncomplete: true } })
    expect(job.log.join("\n")).toContain("dynamic membership rule")
  })

  it("imports v2 ZIPs and rejects missing, tampered, or unlisted assigned group data", async () => {
    const zip = new JSZip()
    const item = policy(STATIC)
    const metadata = { BackupFolder: BACKUP, TenantId: TENANT, Status: "Success", Failures: 0, ItemCounts: { DeviceConfigurations: 1, TotalPolicies: 1 },
      Items: { [`DeviceConfigurations/${POLICY}`]: { file: "Pilot.json", hash: snapshotHash(item) } } }
    zip.file("tenuvault-manifest.json", JSON.stringify({ version: 1, sourceTenantId: TENANT, backupId: BACKUP }))
    zip.file("DeviceConfigurations/Pilot.json", JSON.stringify(item))
    zip.file("metadata.json", JSON.stringify({ ...metadata, FormatVersion: 2, AssignedGroups: groupManifest }))
    zip.file(BACKUP_ASSIGNED_GROUPS_FILE, fileBody)
    const review = () => zip.generateAsync({ type: "nodebuffer" }).then(reviewArchive)
    const reviewed = await review()
    expect(reviewed.count).toBe(1)
    const root = await mkdtemp(join(tmpdir(), "tv-group-archive-"))
    try {
      const storage = new LocalBlobStore(root, [Buffer.alloc(32, 3)])
      await importArchive(storage, reviewed)
      const imported = await storage.get(localStorageAccountName(TENANT), BACKUP_CONTAINER, `${BACKUP}/${BACKUP_ASSIGNED_GROUPS_FILE}`)
      expect(imported.data.toString()).toBe(fileBody)
    } finally { await rm(root, { force: true, recursive: true }) }
    zip.file(BACKUP_ASSIGNED_GROUPS_FILE, "{}")
    await expect(review()).rejects.toThrow("Assigned groups do not match")
    zip.remove(BACKUP_ASSIGNED_GROUPS_FILE)
    await expect(review()).rejects.toThrow("Assigned groups do not match")
    zip.file("metadata.json", JSON.stringify(metadata))
    expect(await review()).toMatchObject({ count: 1 })
    zip.file(BACKUP_ASSIGNED_GROUPS_FILE, fileBody)
    await expect(review()).rejects.toThrow("extra files")
  })

  it("verifies the assigned group file for retention without counting it as a policy", async () => {
    const prefix = `${BACKUP}/`
    const metadata = { AssignedGroups: groupManifest, ItemCounts: { TotalPolicies: 0 } }
    const blobs = [`${prefix}metadata.json`, prefix + BACKUP_ASSIGNED_GROUPS_FILE]
    const etags = new Map(blobs.map(name => [name, "etag"]))
    const files = new Map<string, string>([[blobs[0]!, JSON.stringify(metadata)], [blobs[1]!, fileBody]])
    const storage = {
      listFolder: async () => ({ blobs, etags }),
      readForRetention: async (name: string) => {
        const content = files.get(name)!
        return { value: JSON.parse(content), etag: etags.get(name), authenticated: false, sha256: sha256(content) }
      },
    } as unknown as BlobWriter
    const progress: import("../src/main/backup/retention-progress").VerificationProgress = { files: {}, attempts: 0 }
    const verify = () => verifyHalf(storage, prefix, metadata, undefined, undefined, progress)
    expect(await verify()).toMatchObject({ counts: new Map(), blobs: etags, completeGroups: [STATIC, DYNAMIC, UNSUPPORTED] })
    expect((await verify()).completeGroups).toEqual([STATIC, DYNAMIC, UNSUPPORTED])
    // Older cached counts alone cannot prove membership coverage.
    delete progress.complete!.completeGroups
    expect((await verify()).completeGroups).toEqual([STATIC, DYNAMIC, UNSUPPORTED])
    files.set(blobs[1]!, "{}")
    await expect(verifyHalf(storage, prefix, metadata)).rejects.toThrow(RetentionManifestMismatch)
  })

  it.each(["ordinary", "large"])("preserves authenticated group bytes on the %s half of a mixed TAR", async half => {
    const item = policy(STATIC)
    const common = { Status: "Success", Failures: 0, TenantId: TENANT, RunId: "run", Coverage: "Complete", FormatVersion: 2 }
    const assignedGroups = { AssignedGroups: groupManifest }
    const ordinary = { ...common, BackupFolder: BACKUP, CompanionBackup: LARGE, ...(half === "ordinary" ? assignedGroups : {}),
      ItemCounts: { DeviceConfigurations: 1, TotalPolicies: 1 }, Items: { [`DeviceConfigurations/${POLICY}`]: { file: "Pilot.json", hash: snapshotHash(item) } } }
    const large = { ...common, BackupFolder: LARGE, CompanionBackup: BACKUP, ...(half === "large" ? assignedGroups : {}), ItemCounts: { TotalPolicies: 0, AutopilotDevices: 0 }, Items: {},
      LargeItems: { AutopilotDevices: { version: 1, count: 0, shards: 0, complete: true } } }
    const root = await mkdtemp(join(tmpdir(), "tv-group-mixed-"))
    try {
      const chunks: Buffer[] = []
      for await (const chunk of exportMixedArchive(TENANT, BACKUP, ordinary, LARGE, large, async () => item, async () => Buffer.from(fileBody))) chunks.push(chunk)
      const path = join(root, "backup.tar")
      await writeFile(path, Buffer.concat(chunks))
      const reviewed = await reviewLargeArchive(path)
      const storage = new LocalBlobStore(join(root, "imported"), [Buffer.alloc(32, 3)])
      await importLargeArchive(storage, reviewed)
      const container = half === "ordinary" ? BACKUP_CONTAINER : LARGE_BACKUP_CONTAINER
      const folder = half === "ordinary" ? BACKUP : LARGE
      expect((await storage.get(localStorageAccountName(TENANT), container, backupBlobName(`${folder}/${BACKUP_ASSIGNED_GROUPS_FILE}`))).data.toString()).toBe(fileBody)
      const modified = Buffer.concat(chunks)
      const offset = modified.indexOf(Buffer.from(fileBody))
      expect(offset).toBeGreaterThan(0)
      modified[offset + 1] = 32
      await writeFile(path, modified)
      await expect(reviewLargeArchive(path)).rejects.toThrow("Assigned groups do not match")
    } finally { await rm(root, { force: true, recursive: true }) }
  })
})

describe("Assigned group preview", () => {
  it("finds live groups, suggests exact name matches, and checks static members without writing", async () => {
    const graph = vi.fn<GraphCall>(async (method, path, body) => {
      if (path.startsWith("identity/conditionalAccess/policies")) return respond(200, { value: [] })
      if (path.startsWith(`groups/${LIVE}?`)) return respond(200, { id: LIVE, displayName: "Live Devices", groupTypes: [] })
      if (path.startsWith("groups?$filter=")) {
        const query = new URL(`https://graph.microsoft.com/v1.0/${path}`).searchParams.get("$filter")
        if (query === "displayName eq 'Pilot Devices'") return respond(200, { value: [
          { id: TARGET, displayName: "PILOT DEVICES", groupTypes: [], securityEnabled: true },
          { id: CREATED, displayName: "Pilot Devices", groupTypes: [], securityEnabled: false },
          { id: LIVE, displayName: "Pilot Devices - Similar", groupTypes: [], securityEnabled: true },
        ] })
        expect(query).toMatch(/^(displayName eq 'Pilot''s Dynamic Devices'|displayName eq 'Synced Devices')$/)
        return respond(200, { value: [] })
      }
      if (method === "POST") {
        expect(path).toBe("directoryObjects/getByIds")
        expect(body).toEqual({ ids: [USER, DEVICE, NESTED], types: ["user", "device", "group"] })
        return respond(200, { value: [{ id: USER }, { id: NESTED }] })
      }
      return respond(404)
    })
    const preview = await previewAssignedGroups(graph, [policy(STATIC, DYNAMIC, LIVE, MISSING, UNSUPPORTED), policy(STATIC)], file)
    expect(preview).toMatchObject({ canReadGroups: true, canWriteGroups: true, hasBackupSnapshots: true, groups: [
      { sourceGroupId: STATIC, status: "remap", canRecreate: true, matches: [{ id: TARGET, kind: "security" }], existingMemberCount: 2, missingMembers: [{ id: DEVICE, type: "device" }] },
      { sourceGroupId: DYNAMIC, status: "recreate", canRecreate: true, isDynamic: true, snapshot: { membershipRule: dynamicGroup.membershipRule } },
      { sourceGroupId: LIVE, status: "exists", liveDisplayName: "Live Devices" },
      { sourceGroupId: MISSING, status: "missing-no-snapshot" },
      { sourceGroupId: UNSUPPORTED, status: "cannot-recreate", blocker: expect.stringContaining("on-premises") },
    ] })
    expect(graph.mock.calls.filter(([, path]) => path.startsWith(`groups/${STATIC}?`))).toHaveLength(1)
    expect(graph.mock.calls.every(([, , , options]) => options?.version === "v1.0")).toBe(true)
  })

  it("handles denied group reads, unavailable member checks, and read-only grants", async () => {
    const graph = vi.fn<GraphCall>(async () => respond(403))
    expect(await previewAssignedGroups(graph, [policy(STATIC)], file, grant())).toMatchObject({
      canReadGroups: false, canWriteGroups: false, groups: [], readPermissionWarning: expect.stringContaining("GroupMember.Read.All"),
    })
    expect(graph).not.toHaveBeenCalled()
    expect(await previewAssignedGroups(graph, [policy(STATIC, DYNAMIC)], file)).toMatchObject({
      canReadGroups: false, groups: [], readPermissionWarning: expect.stringContaining("GroupMember.Read.All"),
    })
    graph.mockImplementation(async (method, path) => method === "POST" ? respond(403) : (path.startsWith("groups?") || path.startsWith("identity/conditionalAccess/policies")) ? respond(200, { value: [] }) : respond(404))
    expect(await previewAssignedGroups(graph, [policy(STATIC)], file, grant("GroupMember.Read.All"))).toMatchObject({
      canReadGroups: true, canWriteGroups: false, writePermissionWarning: expect.stringContaining("Group.ReadWrite.All"),
      groups: [{ status: "recreate", memberCheckStatus: "unverified" }],
    })
  })

  it("checks source member IDs in batches of no more than 1000", async () => {
    const members = Array.from({ length: 1001 }, (_, index) => ({
      id: `abcdef00-0000-0000-0010-${String(index).padStart(12, "0")}`, type: "user" as const,
    }))
    const batches: number[] = []
    const graph: GraphCall = async (method, path, body) => {
      if (method === "POST" && Array.isArray(body?.ids)) {
        batches.push(body.ids.length)
        return respond(200, { value: body.ids.map(id => ({ id })) })
      }
      return (path.startsWith("groups?") || path.startsWith("identity/conditionalAccess/policies")) ? respond(200, { value: [] }) : respond(404)
    }
    const preview = await previewAssignedGroups(graph, [policy(STATIC)], { ...file, groups: { [STATIC]: { ...staticGroup, members } } })
    expect(batches).toEqual([1000, 1])
    expect(preview.groups).toMatchObject([{ existingMemberCount: 1001, missingMembers: [] }])
  })
})

describe("Group member remapping", () => {
  const map = (folder: string, source: string, target: string) => mappings.set(directoryMappingKey(TENANT, folder, source), target)

  it("previews members restored under a new ID and keeps the rest as existing or missing", async () => {
    map("Users", USER, NEW_USER)
    map("EntraDevices", DEVICE, NEW_DEVICE)
    const graph: GraphCall = async (method, path, body) => {
      if (method === "POST") return byIds(NESTED, NEW_USER, NEW_DEVICE)(body)
      return (path.startsWith("groups?") || path.startsWith("identity/conditionalAccess/policies")) ? respond(200, { value: [] }) : respond(404)
    }
    const preview = await previewAssignedGroups(graph, [policy(STATIC)], file, undefined, TENANT)
    expect(preview.groups[0]).toMatchObject({
      status: "recreate", memberCheckStatus: "checked", existingMemberCount: 1, missingMembers: [],
      remappedMembers: [{ id: USER, type: "user", targetId: NEW_USER }, { id: DEVICE, type: "device", targetId: NEW_DEVICE }],
    })
  })

  it("keeps the preview and the restore order unchanged without the lab flag", async () => {
    const graph = vi.fn<GraphCall>(async (method, path, body) => method === "POST" ? byIds(NESTED)(body) : (path.startsWith("groups?") || path.startsWith("identity/conditionalAccess/policies")) ? respond(200, { value: [] }) : respond(404))
    const preview = await previewAssignedGroups(graph, [policy(STATIC)], file, undefined, TENANT)
    expect(preview.groups[0]!.missingMembers).toEqual([{ id: USER, type: "user" }, { id: DEVICE, type: "device" }])
    expect(preview).not.toHaveProperty("identityWarning")
    expect(graph.mock.calls.some(([, path]) => path.startsWith("directory/"))).toBe(false)

    // An unfinished Users restore, or a failing check, does not stop group changes.
    const unfinished = vi.fn(async () => { throw new Error("must not be called") })
    setDirectoryRestoreService({ unfinished } as unknown as DirectoryRestoreService)
    routeFixture(policy(STATIC), { graph: async (method, path) => path === "groups" ? respond(403) : respond(404) })
    const response = await restoreBackup(request({ ...restoreRequest, confirmGroupChanges: true, groupResolutions: [{ sourceGroupId: STATIC, action: "recreate" }] }))
    expect(response.status).toBe(200)
    expect(unfinished).not.toHaveBeenCalled()
    const previewResponse = await restorePreview(request({ ...credentials, paths: [POLICY_PATH], live: false, assignments: true }))
    expect((await previewResponse.json()).groupPreview).not.toHaveProperty("identityWarning")
    expect(unfinished).not.toHaveBeenCalled()
  })

  it("reports a stale mapping as missing and fails the check when a member cannot be verified", async () => {
    map("Users", USER, NEW_USER)
    const stale: GraphCall = async (method, path, body) => method === "POST" ? byIds(NESTED)(body) : (path.startsWith("groups?") || path.startsWith("identity/conditionalAccess/policies")) ? respond(200, { value: [] }) : respond(404)
    const preview = await previewAssignedGroups(stale, [policy(STATIC)], file, undefined, TENANT)
    expect(preview.groups[0]).toMatchObject({ memberCheckStatus: "checked", existingMemberCount: 1, missingMembers: [{ id: USER }, { id: DEVICE }] })
    expect(preview.groups[0]!.remappedMembers).toBeUndefined()

    const failing: GraphCall = async (method, path) => method === "POST" ? respond(500) : (path.startsWith("groups?") || path.startsWith("identity/conditionalAccess/policies")) ? respond(200, { value: [] }) : respond(404)
    const unverified = await previewAssignedGroups(failing, [policy(STATIC)], file, undefined, TENANT)
    expect(unverified.groups[0]).toMatchObject({ memberCheckStatus: "unverified" })
    expect(unverified.groups[0]).not.toHaveProperty("existingMemberCount")
    expect(unverified.groups[0]).not.toHaveProperty("remappedMembers")
  })

  it("adds a remapped member by its new ID and counts it", async () => {
    map("Users", USER, NEW_USER)
    map("EntraDevices", DEVICE, NEW_DEVICE)
    const added: string[] = []
    const graph = vi.fn<GraphCall>(async (method, path, body) => {
      if (path.startsWith("identity/conditionalAccess/policies")) return respond(200, { value: [] })
      if (path.startsWith(`groups/${STATIC}?`)) return respond(404)
      if (path === "directoryObjects/getByIds") return byIds(NESTED, NEW_USER)(body)
      if (path === "groups") return respond(201, { id: CREATED })
      if (path === `groups/${CREATED}/members/$ref`) {
        added.push(String(body?.["@odata.id"]).split("/").at(-1)!)
        return respond(204)
      }
      return respond(404)
    })
    const applied = await applyGroupResolutions(graph, [{ sourceGroupId: STATIC, action: "recreate" }], file, undefined, TENANT)
    // The device mapping points at an object that is gone, so it is missing and never posted.
    expect(added.sort()).toEqual([NESTED, NEW_USER].sort())
    expect(added).not.toContain(USER)
    expect(added).not.toContain(DEVICE)
    expect(added).not.toContain(NEW_DEVICE)
    expect(applied.results[0]).toMatchObject({ action: "recreated", addedMembers: 2, remappedMembers: 1, missingMembers: [{ id: DEVICE, type: "device" }] })
  })

  it("does not write any member when the live check fails", async () => {
    map("Users", USER, NEW_USER)
    const graph = vi.fn<GraphCall>(async (_method, path) => {
      if (path.startsWith("identity/conditionalAccess/policies")) return respond(200, { value: [] })
      if (path.startsWith(`groups/${STATIC}?`)) return respond(404)
      if (path === "groups") return respond(201, { id: CREATED })
      return respond(path === "directoryObjects/getByIds" ? 500 : 404)
    })
    const applied = await applyGroupResolutions(graph, [{ sourceGroupId: STATIC, action: "recreate" }], file, undefined, TENANT)
    expect(graph.mock.calls.some(([, path]) => path.endsWith("/members/$ref"))).toBe(false)
    expect(applied.results[0]).toMatchObject({
      action: "recreated", addedMembers: 0, remappedMembers: 0, missingMembers: staticGroup.members,
      warnings: ["Some members could not be verified and were not added. Check Entra before retrying."],
    })
    expect(applied.warnings).toContain("Some members could not be verified and were not added. Check Entra before retrying.")
  })

  it("posts a live member under its original ID and counts it as added, not remapped", async () => {
    const posted: Item[] = []
    const graph: GraphCall = async (_method, path, body) => {
      if (path.startsWith("identity/conditionalAccess/policies")) return respond(200, { value: [] })
      if (path.startsWith(`groups/${STATIC}?`)) return respond(404)
      if (path === "directoryObjects/getByIds") return byIds(USER, DEVICE, NESTED)(body)
      if (path === "groups") return respond(201, { id: CREATED })
      if (path === `groups/${CREATED}/members/$ref`) { posted.push(body!); return respond(204) }
      return respond(404)
    }
    const applied = await applyGroupResolutions(graph, [{ sourceGroupId: STATIC, action: "recreate" }], file, undefined, TENANT)
    expect(posted).toEqual([USER, DEVICE, NESTED].map(memberRef))
    expect(applied.results[0]).toMatchObject({ addedMembers: 3, remappedMembers: 0, missingMembers: [] })
    expect(waits).toEqual([])
  })

  const replicationMessage = "The source resource object or one of the objects being referenced don't exist."
  const live = (...ids: string[]) => (path: string, body?: Item) => path === "directoryObjects/getByIds" ? byIds(...ids)(body) : undefined

  it("retries a member add that returns 404 or the documented 400 until the new group replicates", async () => {
    const attempts = new Map<string, number>()
    const graph: GraphCall = async (_method, path, body) => {
      if (path.startsWith("identity/conditionalAccess/policies")) return respond(200, { value: [] })
      if (path.startsWith(`groups/${STATIC}?`)) return respond(404)
      const found = live(USER, DEVICE, NESTED)(path, body)
      if (found) return found
      if (path === "groups") return respond(201, { id: CREATED })
      if (path === `groups/${CREATED}/members/$ref`) {
        const id = String(body?.["@odata.id"]).split("/").at(-1)!
        const attempt = (attempts.get(id) ?? 0) + 1
        attempts.set(id, attempt)
        if (id === USER) return attempt < 3 ? respond(404) : respond(204)
        if (id === DEVICE) return attempt < 2 ? respond(400, { error: { code: "Request_BadRequest", message: replicationMessage } }) : respond(204)
        return respond(204)
      }
      return respond(404)
    }
    const applied = await applyGroupResolutions(graph, [{ sourceGroupId: STATIC, action: "recreate" }], file, undefined, TENANT)
    expect(applied.results[0]).toMatchObject({ addedMembers: 3, missingMembers: [] })
    expect(applied.results[0]!.warnings ?? []).toEqual([])
    expect(attempts.get(USER)).toBe(3)
    expect(attempts.get(DEVICE)).toBe(2)
    expect(attempts.get(NESTED)).toBe(1)
    expect(waits.sort()).toEqual([1000, 1000, 2000])
  })

  it("backs off 1, 2, 4 and 8 seconds, then reports the member missing with the replication warning", async () => {
    const posts: string[] = []
    const graph: GraphCall = async (_method, path, body) => {
      if (path.startsWith("identity/conditionalAccess/policies")) return respond(200, { value: [] })
      if (path.startsWith(`groups/${STATIC}?`)) return respond(404)
      const found = live(USER)(path, body)
      if (found) return found
      if (path === "groups") return respond(201, { id: CREATED })
      if (path === `groups/${CREATED}/members/$ref`) { posts.push(String(body?.["@odata.id"])); return respond(404) }
      return respond(404)
    }
    const applied = await applyGroupResolutions(graph, [{ sourceGroupId: STATIC, action: "recreate" }], file, undefined, TENANT)
    const message = "Some members could not be added while Entra was still replicating the new group. Run the restore again to retry."
    expect(applied.results[0]).toMatchObject({ addedMembers: 0, missingMembers: staticGroup.members, warnings: expect.arrayContaining([message]) })
    expect(applied.warnings).toContain(message)
    expect(posts).toHaveLength(1 + 4)
    expect(waits).toEqual([1000, 2000, 4000, 8000])
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(15_000)
  })

  const replicating = (ready: () => boolean, ids: string[]): GraphCall => async (_method, path, body) => {
    if (path.startsWith("identity/conditionalAccess/policies")) return respond(200, { value: [] })
    if (path === "groups") return respond(201, { id: CREATED })
    if (path === `groups/${CREATED}/members/$ref` && ready()) return respond(204)
    return live(...ids)(path, body) ?? respond(404)
  }
  const users = Array.from({ length: 10 }, (_, i) => ({ id: `20000000-0000-4000-8000-${String(i).padStart(12, "0")}`, type: "user" as const }))
  const crowd = { ...file, groups: { ...file.groups, [STATIC]: { ...staticGroup, members: users } } }

  it("gives every member the full 15 seconds while the group replicates", async () => {
    // Real parallel waits: time only moves when the earliest wait ends.
    let now = 0
    const sleepers: Array<{ at: number; wake: () => void }> = []
    setGroupReplicationWait(ms => new Promise(wake => { sleepers.push({ at: now + ms, wake }) }))
    let done = false
    const running = applyGroupResolutions(replicating(() => now >= 10_000, users.map(user => user.id)), [{ sourceGroupId: STATIC, action: "recreate" }], crowd, undefined, TENANT).finally(() => { done = true })
    while (!done) {
      await new Promise(resolve => setImmediate(resolve))
      const next = sleepers.sort((a, b) => a.at - b.at).shift()
      if (next) { now = Math.max(now, next.at); next.wake() }
    }
    expect((await running).results[0]).toMatchObject({ addedMembers: users.length, missingMembers: [] })
    expect(now).toBeLessThanOrEqual(15_000)
  })

  it("stops waiting for the group after 15 seconds, not after 15 seconds per member", async () => {
    let now = 0
    const sleepers: Array<{ at: number; wake: () => void }> = []
    setGroupReplicationWait(ms => new Promise(wake => { sleepers.push({ at: now + ms, wake }) }))
    let done = false
    const running = applyGroupResolutions(replicating(() => false, users.map(user => user.id)), [{ sourceGroupId: STATIC, action: "recreate" }], crowd, undefined, TENANT).finally(() => { done = true })
    while (!done) {
      await new Promise(resolve => setImmediate(resolve))
      const next = sleepers.sort((a, b) => a.at - b.at).shift()
      if (next) { now = Math.max(now, next.at); next.wake() }
    }
    expect((await running).results[0]).toMatchObject({ addedMembers: 0, missingMembers: users, warnings: [expect.stringContaining("still replicating")] })
    expect(now).toBe(15_000)
  })

  it("does not retry other member failures", async () => {
    const graph = vi.fn<GraphCall>(async (_method, path, body) => {
      if (path.startsWith("identity/conditionalAccess/policies")) return respond(200, { value: [] })
      if (path.startsWith(`groups/${STATIC}?`)) return respond(404)
      const found = live(USER, DEVICE, NESTED)(path, body)
      if (found) return found
      if (path === "groups") return respond(201, { id: CREATED })
      if (path === `groups/${CREATED}/members/$ref`) return respond(403)
      return respond(404)
    })
    const applied = await applyGroupResolutions(graph, [{ sourceGroupId: STATIC, action: "recreate" }], file, undefined, TENANT)
    expect(waits).toEqual([])
    expect(graph.mock.calls.filter(([, path]) => path === `groups/${CREATED}/members/$ref`)).toHaveLength(3)
    expect(applied.results[0]!.warnings).not.toContain("Some members could not be added while Entra was still replicating the new group. Run the restore again to retry.")
  })
})

function routeFixture(snapshot: Item, options: { legacy?: boolean; token?: string; graph: GraphCall; groupFile?: string | null; manifest?: object }) {
  const calls: Array<{ method: string; path: string; body?: Item }> = []
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.hostname === "login.microsoftonline.com") return Response.json({ access_token: options.token ?? "unknown-claims" })
    if (url.hostname.endsWith(".blob.core.windows.net")) {
      if (url.searchParams.get("comp") === "list") return new Response(`<EnumerationResults><Blobs><Blob><Name>${POLICY_PATH}</Name></Blob></Blobs></EnumerationResults>`)
      if (url.pathname.endsWith("/metadata.json")) return Response.json({
        TenantId: TENANT, BackupFolder: BACKUP, Status: "Success", Failures: 0,
        ...(!options.legacy ? { FormatVersion: 2, AssignedGroups: options.manifest ?? groupManifest } : {}),
        Items: { [`DeviceConfigurations/${POLICY}`]: { file: "Pilot.json", hash: snapshotHash(snapshot) } },
      })
      if (url.pathname.endsWith(`/${BACKUP_ASSIGNED_GROUPS_FILE}`)) {
        expect(options.legacy).toBeFalsy()
        return options.groupFile === null ? new Response(null, { status: 404 }) : new Response(options.groupFile ?? fileBody)
      }
      if (url.pathname.endsWith(POLICY_PATH)) return Response.json(snapshot)
      return new Response(null, { status: 404 })
    }
    if (url.hostname === "graph.microsoft.com") {
      const match = /^\/(beta|v1\.0)\/(.+)$/.exec(url.pathname + url.search)!
      const version = match[1] as "beta" | "v1.0"
      const path = match[2]!
      const method = (init?.method ?? "GET") as Parameters<GraphCall>[0]
      const body = init?.body ? JSON.parse(String(init.body)) as Item : undefined
      calls.push({ method, path, body })
      const response = await options.graph(method, path, body, { version })
      return response.status === 204 ? new Response(null, { status: 204 }) : Response.json(response.body, { status: response.status })
    }
    throw new Error(`Unexpected request to ${url.hostname}`)
  }))
  return calls
}

const intuneRestore = (snapshot: Item, assignments: Item[], live = true): GraphCall => async (method, path, body) => {
  if (method === "GET" && path.startsWith(`deviceManagement/deviceConfigurations/${POLICY}`)) {
    if (!live) return respond(404)
    return path.endsWith("/assignments") ? respond(200, { value: snapshot.assignments! }) : respond(200, snapshot)
  }
  if (method === "PATCH" && path === `deviceManagement/deviceConfigurations/${POLICY}`) return respond(204)
  if (method === "POST" && path === "deviceManagement/deviceConfigurations") return respond(201, { id: POLICY })
  if (method === "POST" && path === `deviceManagement/deviceConfigurations/${POLICY}/assign`) {
    assignments.push(body!)
    return respond(204)
  }
  return respond(404)
}

describe("Drift restore review", () => {
  const review = async (replace = true) => {
    const response = await restorePreview(request({ ...credentials, paths: [POLICY_PATH], live: replace, driftReview: true, assignments: true }))
    const { items: [item] } = await response.json()
    expect(item.driftReview).toMatchObject({ path: POLICY_PATH, sourceId: POLICY, sourceHash: expect.stringMatching(/^[a-f0-9]{64}$/) })
    if (replace) expect(item.driftReview.liveHash).toEqual(item.live === "missing" ? null : expect.stringMatching(/^[a-f0-9]{64}$/))
    return { ...restoreRequest, mode: replace ? "replace" : "copy", driftReview: item.driftReview,
      selectedPolicies: [{ path: POLICY_PATH, reviewedTarget: item.live === "missing" ? null : item.liveId }] }
  }
  const recreate = { confirmGroupChanges: true, groupResolutions: [{ sourceGroupId: STATIC, action: "recreate" }] }

  it.each(["source", "source ID", "source hash", "live hash", "live settings", "live assignments", "deleted", "reappeared", "wrong path", "missing target"])("rejects a stale %s before group or policy writes", async scenario => {
    const saved = policy(STATIC), current = policy(LIVE)
    let exists = scenario !== "reappeared"
    const calls = routeFixture(saved, { graph: (...args) => intuneRestore(current, [], exists)(...args) })
    const body = await review()
    calls.length = 0
    if (scenario === "source") saved.displayName = "Changed policy and matching manifest"
    if (scenario === "source ID") body.driftReview.sourceId = LIVE
    if (scenario === "source hash") delete body.driftReview.sourceHash
    if (scenario === "live hash") delete body.driftReview.liveHash
    if (scenario === "live settings") current.displayName = "Newer admin edit"
    if (scenario === "live assignments") current.assignments = [assignment(TARGET)]
    if (scenario === "deleted") exists = false
    if (scenario === "reappeared") exists = true
    if (scenario === "wrong path") body.driftReview.path = POLICY_PATH + ".json"
    if (scenario === "missing target") delete body.selectedPolicies[0]!.reviewedTarget
    const response = await restoreBackup(request({ ...body, ...recreate }))
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "DRIFT_REVIEW_CHANGED" })
    expect(calls.every(call => call.method === "GET" && call.path.startsWith("deviceManagement/"))).toBe(true)
  })

  it.each([true, false])("checks assignments again after a group remap (changed %s)", async changed => {
    const current = policy(LIVE), assignments: Item[] = []
    const restore = intuneRestore(current, assignments)
    const calls = routeFixture(policy(STATIC), { graph: async (method, path, body, options) => {
      if (path.startsWith(`groups/${TARGET}?`)) {
        if (changed) current.assignments = [assignment(DYNAMIC)]
        return respond(200, { id: TARGET, displayName: "Pilot", securityEnabled: true, groupTypes: [] })
      }
      return restore(method, path, body, options)
    } })
    const body = await review()
    calls.length = 0
    const response = await restoreBackup(request({ ...body, confirmGroupChanges: true, groupResolutions: [{ sourceGroupId: STATIC, action: "remap", targetGroupId: TARGET }] }))
    const result = await response.json()
    expect(result).toMatchObject({ success: !changed, details: { groupResults: [{ action: "remapped" }] } })
    if (changed) {
      expect(result.details.results[0].error).toContain("changed after preview")
      expect(calls.every(call => call.method === "GET")).toBe(true)
    } else expect(assignments).toEqual([{ assignments: [assignment(TARGET)] }])
  })

  it("binds assigned copies to the reviewed source and requires separate confirmation", async () => {
    const saved = policy(STATIC), assignments: Item[] = []
    const restore = intuneRestore(saved, assignments)
    const calls = routeFixture(saved, { graph: (method, path, body, options) => method === "GET" && path.startsWith(`groups/${TARGET}`)
      ? Promise.resolve(respond(200, { id: TARGET, securityEnabled: true, groupTypes: [] }))
      : restore(method, path, body, options) })
    const body = await review(false)
    calls.length = 0
    expect((await restoreBackup(request(body))).status).toBe(400)
    saved.assignments = [assignment(TARGET)]
    expect((await restoreBackup(request({ ...body, confirmAssignedCopy: true }))).status).toBe(409)
    expect(calls).toEqual([])
    const confirmed = await restoreBackup(request({ ...await review(false), confirmAssignedCopy: true }))
    expect(await confirmed.json()).toMatchObject({ success: true })
    expect(assignments).toEqual([{ assignments: [assignment(TARGET)] }])
  })
})

describe("Group resolution through restore", () => {
  it("marks every requested group unknown when a successful batch has no body", async () => {
    const graph = vi.fn(async () => respond(200, null as unknown as Item))
    const ids = [STATIC, DYNAMIC, LIVE, MISSING, TARGET]
    expect(await readGroupStates(graph, ids)).toEqual(new Map(ids.map(id => [id, { state: "unknown", name: null }])))
    expect(graph).toHaveBeenCalledExactlyOnceWith("POST", "$batch", expect.any(Object))
  })

  it.each(["remap", "recreate"])("requires confirmation for %s before making Graph calls", async action => {
    const graph = vi.fn<GraphCall>(async () => respond(404))
    const calls = routeFixture(policy(STATIC), { graph })
    const response = await restoreBackup(request({ ...restoreRequest, groupResolutions: [{ sourceGroupId: STATIC, action, targetGroupId: TARGET }] }))
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: "Confirm group changes before restoring." })
    expect(calls).toEqual([])
  })

  it("only resolves selected assignment groups in the source tenant", async () => {
    const calls = routeFixture(policy(STATIC), { graph: async () => respond(404) })
    const groupResolutions = [{ sourceGroupId: DYNAMIC, action: "recreate" }]
    for (const extra of [{ assignments: false }, { targetTenants: [{ tenantId: TARGET, appId: CLIENT }] }, {}]) {
      const response = await restoreBackup(request({ ...restoreRequest, ...extra, groupResolutions, confirmGroupChanges: true }))
      expect(response.status).toBe(400)
    }
    expect(calls).toEqual([])
  })

  it("previews v1 missing groups in copy mode and restores the original assignment", async () => {
    const snapshot = policy(MISSING)
    const assignments: Item[] = []
    const restore = intuneRestore(snapshot, assignments)
    const calls = routeFixture(snapshot, { legacy: true, graph: async (method, path, body, options) => {
      if (path === `groups/${MISSING}` && options?.version === "beta") return respond(200, { id: MISSING })
      return restore(method, path, body, options)
    } })
    const preview = await restorePreview(request({ ...credentials, paths: [POLICY_PATH], live: false, assignments: true }))
    expect(preview.status).toBe(200)
    expect(await preview.json()).toMatchObject({ groupPreview: { hasBackupSnapshots: false, groups: [{ sourceGroupId: MISSING, status: "missing-no-snapshot" }] } })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ method: "GET", path: expect.stringContaining(`groups/${MISSING}`) })
    const response = await restoreBackup(request({ ...restoreRequest, mode: "copy" }))
    const result = await response.json()
    expect(result, JSON.stringify(result)).toMatchObject({ success: true })
    expect(assignments).toEqual([{ assignments: [assignment(MISSING)] }])
  })

  it("updates replace-mode assignments when the original group ID still matches the snapshot", async () => {
    const snapshot = policy(STATIC)
    const assignments: Item[] = []
    const restore = intuneRestore(snapshot, assignments)
    const calls = routeFixture(snapshot, { graph: async (method, path, body, options) => {
      if (path.startsWith(`groups/${TARGET}?`)) {
        expect(options).toEqual(V1)
        return respond(200, { id: TARGET, displayName: staticGroup.displayName, securityEnabled: true, groupTypes: [] })
      }
      return restore(method, path, body, options)
    } })
    const response = await restoreBackup(request({ ...restoreRequest, confirmGroupChanges: true, groupResolutions: [{ sourceGroupId: STATIC, action: "remap", targetGroupId: TARGET }] }))
    expect(await response.json()).toMatchObject({ success: true, details: { results: [{ action: "updated" }], groupResults: [{ action: "remapped", targetGroupId: TARGET }], groupWarnings: [] } })
    expect(assignments).toEqual([{ assignments: [assignment(TARGET)] }])
    expect(calls.some(call => call.method === "POST" && call.path === "groups")).toBe(false)
  })

  it.each([
    { action: "remap", id: TARGET, targetGroupId: TARGET },
    { action: "recreate", id: STATIC },
  ])("refuses a distribution list before policy writes during $action", async ({ action, id, targetGroupId }) => {
    const snapshot = policy(STATIC)
    const assignments: Item[] = []
    const restore = intuneRestore(snapshot, assignments)
    const calls = routeFixture(snapshot, { graph: async (method, path, body, options) => path.startsWith(`groups/${id}?`)
      ? respond(200, { id, displayName: "All staff", securityEnabled: false, groupTypes: [] })
      : restore(method, path, body, options) })
    const response = await restoreBackup(request({ ...restoreRequest, confirmGroupChanges: true, groupResolutions: [{ sourceGroupId: STATIC, action, targetGroupId }] }))
    expect(await response.json()).toMatchObject({ success: false, details: { groupResults: [{ action: "failed", error: expect.stringContaining("distribution list") }] } })
    expect(calls.every(call => call.method === "GET")).toBe(true)
  })

  it.each([
    { dynamic: false, alreadyExists: false },
    { dynamic: false, alreadyExists: true },
    { dynamic: true, alreadyExists: false },
  ])("recreates and remaps a group with its recorded membership (dynamic=$dynamic, member already exists=$alreadyExists)", async ({ dynamic, alreadyExists }) => {
    const group = dynamic ? dynamicGroup : staticGroup
    const snapshot = policy(group.id)
    const assignments: Item[] = []
    const restore = intuneRestore(snapshot, assignments)
    const calls = routeFixture(snapshot, { graph: async (method, path, body, options) => {
      if (path.startsWith("identity/conditionalAccess/policies")) return respond(200, { value: [] })
      if (path.startsWith(`groups/${group.id}?`)) return respond(404)
      if (path === "directoryObjects/getByIds") return byIds(USER, DEVICE, NESTED)(body)
      if (path === "groups") {
        expect(options).toEqual(V1)
        expect(body).toEqual(buildGroupCreatePayload(group))
        return respond(201, { id: CREATED })
      }
      if (path === `groups/${CREATED}/members/$ref`) {
        const member = String(body?.["@odata.id"]).split("/").at(-1)
        if (member === DEVICE) return respond(404)
        if (member === NESTED) return respond(403)
        if (alreadyExists) return respond(400, { error: { message: "One or more added object references already exist" } })
        return respond(204)
      }
      return restore(method, path, body, options)
    } })
    const response = await restoreBackup(request({ ...restoreRequest, confirmGroupChanges: true, groupResolutions: [{ sourceGroupId: group.id, action: "recreate" }] }))
    expect(await response.json()).toMatchObject({ success: true, details: { groupResults: [{ action: "recreated", targetGroupId: CREATED,
      addedMembers: dynamic ? 0 : 1, missingMembers: dynamic ? [] : [{ id: DEVICE, type: "device" }],
      warnings: dynamic ? [] : [expect.stringContaining("GroupMember.ReadWrite.All"), expect.stringContaining("still replicating")],
    }] } })
    // The persistent 404 for the device is retried four times before it is reported missing.
    expect(calls.filter(call => call.path.includes("/members/$ref"))).toHaveLength(dynamic ? 0 : 2 + 5)
    expect(waits).toEqual(dynamic ? [] : [1000, 2000, 4000, 8000])
    expect(assignments).toEqual([{ assignments: [assignment(CREATED)] }])
  })

  it("retries duplicate nicknames once, and reuses an original group that has returned", async () => {
    const graph = vi.fn<GraphCall>(async (_method, path) => {
      if (path.startsWith(`groups/${STATIC}?`)) return respond(200, { id: STATIC, displayName: staticGroup.displayName, securityEnabled: true })
      if (path.startsWith("groups/")) return respond(404)
      return respond(400, { error: { message: "Another object with the same value for property mailNickname already exists." } })
    })
    expect(await applyGroupResolutions(graph, [{ sourceGroupId: STATIC, action: "recreate" }, { sourceGroupId: DYNAMIC, action: "recreate" }], file)).toMatchObject({
      mappings: [{ sourceId: STATIC, targetId: STATIC }], results: [{ action: "reused" }, { action: "failed" }],
    })
    const creates = graph.mock.calls.filter(([method]) => method === "POST")
    expect(creates).toHaveLength(2)
    expect(creates[0]![2]?.mailNickname).toBe("PilotsDynamicDevices")
    expect(creates[1]![2]?.mailNickname).toMatch(/^PilotsDynamicDevices-[a-f0-9]{8}$/)
  })

  it("requires reconciliation when a successful group creation returns an unusable ID", async () => {
    let creates = 0
    const transport: typeof fetch = async (input, init) => {
      if (String(input).includes("/identity/conditionalAccess/policies")) return Response.json({ value: [] })
      if (init?.method === "GET") return new Response(null, { status: 404 })
      creates++
      return Response.json({ id: "invalid" }, { status: 201 })
    }
    const run = () => applyGroupResolutions(graphCaller("mock", transport, { tenant: TENANT }), [{ sourceGroupId: STATIC, action: "recreate" }], file, undefined, TENANT)
    expect((await run()).results[0]).toMatchObject({ action: "failed" })
    expect(writeRecords()).toMatchObject([{ state: "uncertain", sourceId: STATIC }])
    expect((await run()).results[0]).toMatchObject({ action: "failed", error: expect.stringContaining("Reconcile") })
    expect(creates).toBe(1)
  })

  it("reuses a large group after restart without recording a journal write per member", async () => {
    const store = memoryStore()
    const persist = vi.spyOn(store, "set")
    setRestoreJournalStore(store)
    const members = Array.from({ length: 1000 }, (_, i) => ({ id: `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`, type: "user" as const }))
    const groups = { ...file, groups: { [STATIC]: { ...staticGroup, members } } }
    let creates = 0, additions = 0
    const transport: typeof fetch = async input => {
      const path = new URL(String(input)).pathname.slice("/v1.0/".length)
      if (path === "groups") {
        expect(writeRecords()).toMatchObject([{ state: "uncertain", sourceId: STATIC }])
        creates++
        return Response.json({ id: CREATED }, { status: 201 })
      }
      if (path === "identity/conditionalAccess/policies") return Response.json({ value: [] })
      if (path === "directoryObjects/getByIds") return Response.json({ value: members })
      if (path === `groups/${CREATED}/members/$ref`) { additions++; return new Response(null, { status: 204 }) }
      if (path === `groups/${CREATED}`) return Response.json({ id: CREATED, displayName: staticGroup.displayName })
      return new Response(null, { status: 404 })
    }
    const run = () => applyGroupResolutions(graphCaller("mock", transport, { tenant: TENANT }), [{ sourceGroupId: STATIC, action: "recreate" }], groups, undefined, TENANT)
    expect((await run()).results[0]).toMatchObject({ action: "recreated", addedMembers: 1000 })
    expect(writeRecords()).toMatchObject([{ state: "complete", sourceId: STATIC, objectId: CREATED }])
    setRestoreJournalStore(store)
    expect((await run()).results[0]).toMatchObject({ action: "reused", addedMembers: 1000 })
    expect(creates).toBe(1)
    expect(additions).toBe(2000)
    expect(persist).toHaveBeenCalledTimes(2)
  })

  it("retains a legacy group mapping after unrelated writes evict its history entry", async () => {
    const store = memoryStore()
    const created = { key: "created", tenant: TENANT, method: "POST", path: "groups", at: "2026-09-25T12:00:00Z", state: "complete", sourceId: STATIC, objectId: CREATED }
    store.set("restore.write-journal", JSON.stringify([created, ...Array.from({ length: 999 }, (_, i) => ({ ...created, method: "PATCH", key: String(i) }))]))
    setRestoreJournalStore(store)
    saveWrite({ ...created, state: "uncertain", method: "PATCH", key: "other" })
    expect(writeRecords().some(record => record.key === "created")).toBe(false)
    setRestoreJournalStore(store)
    const graph = vi.fn<GraphCall>(async (_method, path, body) => {
      if (path.startsWith("identity/conditionalAccess/policies")) return respond(200, { value: [] })
      if (path === "directoryObjects/getByIds") return byIds(CREATED)(body)
      if (path.startsWith(`groups/${CREATED}?`)) return respond(200, { id: CREATED, displayName: staticGroup.displayName })
      return respond(404)
    })
    const member = [{ id: STATIC, type: "group" as const }]
    expect((await resolveObjectIds(graph, TENANT, member)).get(STATIC)).toMatchObject({ via: "journal", targetId: CREATED })
    expect((await resolveObjectIds(graph, TARGET, member)).get(STATIC)).toMatchObject({ unresolved: "missing" })
    const result = await applyGroupResolutions(graph, [{ sourceGroupId: STATIC, action: "recreate" }], file, undefined, TENANT)
    expect(result.results[0]).toMatchObject({ action: "reused", targetGroupId: CREATED })
    expect(graph.mock.calls.some(([, path]) => path === "groups")).toBe(false)
  })

  it("does not create a second group when an earlier run already recreated it", async () => {
    const record = { key: "k1", tenant: TENANT, method: "POST", path: "groups", at: "2026-09-25T12:00:00Z", state: "complete" as const, sourceId: STATIC, objectId: CREATED }
    saveWrite(record)
    const live = vi.fn<GraphCall>(async (_method, path, body) => path.startsWith(`groups/${CREATED}?`)
      ? respond(200, { id: CREATED, displayName: staticGroup.displayName })
      : path.startsWith("identity/conditionalAccess/policies") ? respond(200, { value: [] })
      : path === "directoryObjects/getByIds" ? byIds(USER, DEVICE, NESTED)(body)
      : path === `groups/${CREATED}/members/$ref` ? respond(204) : respond(404))
    const again = await applyGroupResolutions(live, [{ sourceGroupId: STATIC, action: "recreate" }], file, undefined, TENANT)
    expect(again).toMatchObject({ mappings: [{ sourceId: STATIC, targetId: CREATED }], results: [{ action: "reused", targetGroupId: CREATED, addedMembers: staticGroup.members!.length }] })
    // No second group is created, but the members are re-added to the existing one.
    expect(live.mock.calls.some(([method, path]) => method === "POST" && path === "groups")).toBe(false)
    expect(live.mock.calls.filter(([method, path]) => method === "POST" && path === `groups/${CREATED}/members/$ref`).length).toBeGreaterThan(0)

    // The earlier group was deleted since, so a fresh one is created.
    const gone = vi.fn<GraphCall>(async (_method, path) => path === "groups" ? respond(201, { id: LIVE }) : path.startsWith("identity/conditionalAccess/policies") ? respond(200, { value: [] }) : respond(404))
    expect(await applyGroupResolutions(gone, [{ sourceGroupId: STATIC, action: "recreate" }], file, undefined, TENANT)).toMatchObject({ results: [{ action: "recreated", targetGroupId: LIVE }] })

    // An inconclusive read stops the restore instead of creating.
    const unclear = vi.fn<GraphCall>(async () => respond(500))
    expect(await applyGroupResolutions(unclear, [{ sourceGroupId: STATIC, action: "recreate" }], file, undefined, TENANT)).toMatchObject({ results: [{ action: "failed" }] })
    expect(unclear.mock.calls.some(([method]) => method === "POST")).toBe(false)
  })

  it.each(["scope", "403"])("blocks policy writes when group creation lacks permission (%s)", async kind => {
    const snapshot = policy(DYNAMIC)
    const assignments: Item[] = []
    const restore = intuneRestore(snapshot, assignments)
    const calls = routeFixture(snapshot, { token: kind === "scope" ? jwt({ scp: "GroupMember.Read.All DeviceManagementConfiguration.ReadWrite.All" }) : undefined,
      graph: async (method, path, body, options) => path === "groups" ? respond(403) : restore(method, path, body, options),
    })
    const response = await restoreBackup(request({ ...restoreRequest, confirmGroupChanges: true, groupResolutions: [{ sourceGroupId: DYNAMIC, action: "recreate" }] }))
    expect(await response.json()).toMatchObject({ success: false, status: "Failed", details: {
      failedCount: 1, results: [{ success: false, retryable: false, auditUncertain: false }],
      groupResults: [{ action: "failed", error: expect.stringContaining("Group.ReadWrite.All") }],
      groupWarnings: [expect.stringContaining("Group.ReadWrite.All")],
    } })
    expect(calls.filter(call => call.method === "POST" && call.path === "groups")).toHaveLength(kind === "scope" ? 0 : 1)
    expect(calls.some(call => call.path.startsWith("deviceManagement/"))).toBe(false)
  })

  it("preserves verified group work but blocks every policy write if a target is missing", async () => {
    const snapshot = policy(STATIC, DYNAMIC)
    const restore = intuneRestore({ ...snapshot, displayName: "Old name", assignments: [] }, [])
    const calls = routeFixture(snapshot, { graph: async (method, path, body, options) => {
      if (path.startsWith(`groups/${TARGET}?`)) return respond(200, { id: TARGET, securityEnabled: true, groupTypes: [] })
      if (path.startsWith(`groups/${MISSING}?`)) return respond(404)
      return restore(method, path, body, options)
    } })
    const response = await restoreBackup(request({ ...restoreRequest, confirmGroupChanges: true, groupResolutions: [
      { sourceGroupId: STATIC, action: "remap", targetGroupId: TARGET },
      { sourceGroupId: DYNAMIC, action: "remap", targetGroupId: MISSING },
    ] }))
    expect(await response.json()).toMatchObject({ success: false, details: {
      groupResults: [{ action: "remapped", targetGroupId: TARGET }, { action: "failed" }],
      results: [{ success: false, retryable: false }], restoredCount: 0, failedCount: 1,
    } })
    expect(calls.filter(call => call.method !== "GET")).toEqual([])
  })

  it("allows an intentional skip without attempting group changes", async () => {
    const snapshot = policy(STATIC)
    const assignments: Item[] = []
    const calls = routeFixture(snapshot, { graph: intuneRestore({ ...snapshot, assignments: [] }, assignments) })
    const response = await restoreBackup(request({ ...restoreRequest, groupResolutions: [{ sourceGroupId: STATIC, action: "skip" }] }))
    expect(await response.json()).toMatchObject({ success: true, details: { groupResults: [{ action: "skipped" }] } })
    expect(calls.some(call => call.path.startsWith("groups"))).toBe(false)
    expect(assignments).toEqual([{ assignments: [assignment(STATIC)] }])
  })

  it.each([
    { kind: "legacy", legacy: true, ok: true },
    { kind: "healthy", ok: true },
    { kind: "missing", groupFile: null, ok: false },
    { kind: "altered", groupFile: fileBody + " ", ok: false },
    { kind: "invalid schema", groupFile: "{}", manifest: { ...groupManifest, sha256: sha256("{}") }, ok: false },
    { kind: "wrong count", manifest: { ...groupManifest, count: 0 }, ok: false },
    { kind: "missing hash", manifest: { ...groupManifest, sha256: undefined }, ok: false },
    { kind: "missing file name", manifest: { ...groupManifest, file: undefined }, ok: false },
  ])("checks the assigned groups file during a dry run ($kind)", async options => {
    const calls = routeFixture(policy(STATIC), { ...options, graph: async () => respond(500) })
    const response = await validateRestore(request(credentials))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      ok: options.ok, manifest: { ok: options.ok, ...(!options.ok ? { detail: expect.stringMatching(/assigned groups/i) } : {}) },
      items: [{ path: POLICY_PATH, ok: true }],
    })
    expect(calls).toEqual([])
  })

  it("authenticates the assigned group file before using it", async () => {
    const read = vi.fn(async () => new Response(fileBody))
    expect(await readAssignedGroups(read, BACKUP, null)).toBeNull()
    expect(read).not.toHaveBeenCalled()
    expect(await readAssignedGroups(read, BACKUP, { AssignedGroups: groupManifest })).toMatchObject({ version: 2 })
    expect(read).toHaveBeenCalledWith(`${BACKUP}/${BACKUP_ASSIGNED_GROUPS_FILE}`)
    await expect(readAssignedGroups(read, BACKUP, { AssignedGroups: { ...groupManifest, sha256: "wrong" } })).rejects.toThrow("does not match")
  })
})

describe("membership admission and ordering", () => {
  it("reports unavailable targeting on the first preview", async () => {
    const graph: GraphCall = async (_, path) => path.startsWith("groups?") ? respond(200, { value: [] }) : respond(path.startsWith("identity/") ? 403 : 404)
    const preview = await previewAssignedGroups(graph, [policy(STATIC)], file, undefined, TENANT)
    expect(preview.groups[0]).toMatchObject({ canRecreate: false, blocker: expect.stringContaining("Policy.Read.All") })
  })

  it.each(["group", "other"] as const)("refuses a failed nested remap even when an older journal binding is live (%s)", async type => {
    const groups = { ...file, groups: { [STATIC]: { ...staticGroup, members: [{ id: NESTED, type }] } } }
    saveWrite({ key: "prior", tenant: TENANT, method: "POST", path: "groups", at: new Date().toISOString(), state: "complete", sourceId: NESTED, objectId: LIVE })
    const graph = vi.fn<GraphCall>(async (_, path, body) => {
      if (path === "groups") return respond(201, { id: CREATED })
      if (path.startsWith("identity/conditionalAccess/policies")) return respond(200, { value: [] })
      if (path === "directoryObjects/getByIds") return byIds(LIVE, ...(type === "other" ? [NESTED] : []))(body)
      return respond(404)
    })
    const { results } = await applyGroupResolutions(graph, [{ sourceGroupId: STATIC, action: "recreate" },
      { sourceGroupId: NESTED, action: "remap", targetGroupId: TARGET }], groups, undefined, TENANT)
    expect(results.map(r => r.action)).toEqual(["failed", "failed"])
    expect(graph.mock.calls.some(([, path]) => path.endsWith("members/$ref"))).toBe(false)
  })

  it.each(["excluded", "included", "unreadable", "incomplete", "approved", "inherited", "parentsDenied", "parentCount", "policyCount", "duplicateParents", "pagedParents"])("checks Conditional Access on group reuse (%s)", async state => {
    saveWrite({ key: "prior", tenant: TENANT, method: "POST", path: "groups", at: new Date().toISOString(), state: "complete", sourceId: STATIC, objectId: CREATED })
    const graph = vi.fn<GraphCall>(async (_method, path, body) => {
      if (path.startsWith("identity/conditionalAccess/policies")) {
        if (state === "unreadable") return respond(403)
        if (state === "policyCount") return respond(200, { "@odata.count": 1, value: [] })
        if (state === "incomplete") return respond(200, { value: [{ conditions: { users: { includeGroups: [] } } }] })
        return respond(200, { value: [{ id: LIVE, conditions: { users: { includeGroups: [CREATED], excludeGroups: state === "excluded" ? [CREATED] : [TARGET] } } }] })
      }
      if (path.startsWith(`groups/${CREATED}?`)) return respond(200, { id: CREATED, displayName: staticGroup.displayName })
      if (path.includes("/transitiveMemberOf?")) {
        if (state === "parentsDenied") return respond(403)
        if (state === "parentCount") return respond(200, { "@odata.count": 1, value: [] })
        if (state === "duplicateParents") return respond(200, { "@odata.count": 2, value: [{ id: STATIC }, { id: STATIC }] })
        if (state === "pagedParents") return path.includes("skiptoken") ? respond(200, { value: [{ id: NESTED }] })
          : respond(200, { "@odata.count": 2, value: [{ id: STATIC }], "@odata.nextLink": `https://graph.microsoft.com/v1.0/${path}&$skiptoken=next` })
        return respond(200, { value: state === "inherited" ? [{ id: TARGET }] : [] })
      }
      if (path === "directoryObjects/getByIds") return byIds(USER, DEVICE, NESTED)(body)
      if (path.endsWith("members/$ref")) return respond(204)
      return respond(404)
    })
    const approval = { kind: "ca-referenced-group" as const, targetGroupId: state === "included" ? TARGET : CREATED }
    const applied = await applyGroupResolutions(graph, [{ sourceGroupId: STATIC, action: "recreate", approval }], file, undefined, TENANT)
    const allowed = state === "approved" || state === "pagedParents"
    expect(applied.results[0]?.action).toBe(allowed ? "reused" : "failed")
    expect(graph.mock.calls.filter(([, path]) => path.endsWith("members/$ref"))).toHaveLength(allowed ? 3 : 0)
  })

  it.each(["parent-first", "child-first", "remap", "other"])("restores nested groups after destination resolution (%s)", async order => {
    const groups = { ...file, groups: {
      [STATIC]: { ...staticGroup, members: [{ id: NESTED, type: order === "other" ? "other" as const : "group" as const }] },
      [NESTED]: { ...staticGroup, id: NESTED, displayName: "Child", members: [] },
    } }
    const graph = vi.fn<GraphCall>(async (_method, path, body) => {
      if (path === "groups") return respond(201, { id: body?.displayName === "Child" ? TARGET : CREATED })
      if (path.startsWith(`groups/${TARGET}?`)) return respond(200, { id: TARGET, securityEnabled: true, groupTypes: [] })
      if (path.startsWith("identity/conditionalAccess/policies")) return respond(200, { value: [] })
      if (path === "directoryObjects/getByIds") return byIds(TARGET, ...(order === "other" ? [NESTED] : []))(body)
      if (path.endsWith("members/$ref")) return respond(204)
      return respond(404)
    })
    const parent = { sourceGroupId: STATIC, action: "recreate" as const }
    const child = order === "remap" || order === "other" ? { sourceGroupId: NESTED, action: "remap" as const, targetGroupId: TARGET }
      : { sourceGroupId: NESTED, action: "recreate" as const }
    const applied = await applyGroupResolutions(graph, order === "child-first" ? [child, parent] : [parent, child], groups, undefined, TENANT)
    expect(applied.results.find(r => r.sourceGroupId === STATIC)).toMatchObject({ addedMembers: 1, missingMembers: [] })
    expect(graph).toHaveBeenCalledWith("POST", `groups/${CREATED}/members/$ref`, memberRef(TARGET), V1)
  })
})
