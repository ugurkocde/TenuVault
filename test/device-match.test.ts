vi.hoisted(() => vi.stubGlobal("__TV_LAB_EXPANDED_ENTRA__", true))

import { createHash } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import { confirmDeviceMatch, matchDevice, type DeviceRead, type SavedDevice } from "../src/main/restore/device-match"
import { DirectoryPrincipalMappings } from "../src/main/restore/directory-principal-mappings"
import { directoryAdmission } from "../src/main/restore/directory-9a-io"
import { DirectoryRestoreService } from "../src/main/restore/directory-service"
import { directoryMappingKey } from "../src/main/restore/directory-object-state"
import { DirectoryReadDeferredError } from "../src/main/restore/directory-retry"
import { setObjectIdMapStore } from "../src/main/restore/object-id-map"
import { RecoveryAccounts } from "../src/main/restore/safety-resolvers"
import { restoreFingerprint, type GuardedStep } from "../src/main/restore/guarded-run"
import { ModuleSettings } from "../src/main/services/settings"
import { restoreMatrixRow } from "../src/shared/intune/restore-matrix"
import { typeForFolder, type Item } from "../src/shared/intune/registry"
import { graphNotFound, unsetGroupFields } from "./fixtures/directory-response"

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const TENANT = uuid(1), APP = uuid(2), ADMIN = uuid(3)
const OLD = uuid(10), NEW = uuid(11), OTHER = uuid(12)
const GROUP_A = uuid(20), GROUP_B = uuid(21), GROUP_B_NEW = uuid(22), GROUP_C = uuid(23)
const LAB = "Device membership restore waits for live lab evidence."
const device = (id: string, name = "CONTOSO-LT-042") => ({ id, deviceId: uuid(99), displayName: name, operatingSystem: "Windows", registrationDateTime: "2026-12-01T08:00:00Z" })
const saved: SavedDevice = { id: OLD, displayName: "CONTOSO-LT-042", physicalIds: ["[ZTDID]:zt-1"], intuneKeys: { serialNumber: "SN-1", manufacturer: "Contoso", model: "Laptop 7" } }

/** A read that answers by decoded path. Anything unrouted is a refused read. */
function reader(routes: Array<[RegExp, (path: string) => Item | null]>) {
  const calls: Array<{ path: string; headers?: Record<string, string> }> = []
  const read: DeviceRead = async (path, headers) => {
    const decoded = decodeURIComponent(path)
    calls.push({ path: decoded, headers })
    for (const [pattern, answer] of routes) if (pattern.test(decoded)) return answer(decoded)
    throw new Error("refused")
  }
  return { read, calls }
}
const gone: [RegExp, () => null] = [new RegExp(`^devices/${OLD}\\?`), () => null]
const list = (...value: Item[]) => ({ value })

describe("matchDevice", () => {
  it("matches one other live device by ZTDID with a consistent count read", async () => {
    const { read, calls } = reader([gone, [/physicalIds\/any/, () => list(device(NEW))]])
    expect(await matchDevice(read, saved)).toEqual({ status: "matched", via: "ztdid", candidate: { id: NEW, displayName: "CONTOSO-LT-042", operatingSystem: "Windows", registrationDateTime: "2026-12-01T08:00:00Z" } })
    const query = calls.find(call => call.path.includes("physicalIds"))!
    expect(query.path).toBe("devices?$filter=physicalIds/any(p:p eq '[ZTDID]:zt-1')&$count=true&$select=id,deviceId,displayName,operatingSystem,registrationDateTime")
    expect(query.headers).toEqual({ ConsistencyLevel: "eventual" })
  })

  it("never offers the saved ID and reports more than one other device as ambiguous", async () => {
    expect((await matchDevice(reader([gone, [/physicalIds/, () => list(device(OLD), device(NEW))]]).read, saved)).status).toBe("matched")
    expect(await matchDevice(reader([gone, [/physicalIds/, () => list(device(NEW), device(OTHER))]]).read, saved)).toEqual({ status: "ambiguous" })
  })

  it("matches by serial number, comparing manufacturer and model case-insensitively", async () => {
    const { read, calls } = reader([gone, [/physicalIds/, () => list()],
      [/managedDevices/, () => list({ azureADDeviceId: uuid(99), serialNumber: "SN-1", manufacturer: "CONTOSO", model: "laptop 7" })],
      [/deviceId eq/, () => list(device(NEW))]])
    expect(await matchDevice(read, { ...saved, physicalIds: [] })).toMatchObject({ status: "matched", via: "serial", candidate: { id: NEW } })
    expect(calls.map(call => call.path)).toContain("deviceManagement/managedDevices?$filter=serialNumber eq 'SN-1'&$select=azureADDeviceId,serialNumber,manufacturer,model")
    expect(calls.map(call => call.path)).toContain(`devices?$filter=deviceId eq '${uuid(99)}'&$select=id,deviceId,displayName,operatingSystem,registrationDateTime`)
  })

  it.each(["Defaultstring", "default string", "To Be Filled By O.E.M.", "None", "N/A", "0", "00000000", "   "])("skips the serial step for the placeholder %j and never queries managed devices", async serialNumber => {
    // Two unrelated machines of the same model both report the placeholder, so a match here would be wrong.
    const { read, calls } = reader([gone, [/managedDevices/, () => list({ azureADDeviceId: uuid(99), serialNumber, manufacturer: "Contoso", model: "Laptop 7" })], [/deviceId eq/, () => list(device(NEW))]])
    expect(await matchDevice(read, { id: OLD, intuneKeys: { serialNumber, manufacturer: "Contoso", model: "Laptop 7" } })).toEqual({ status: "none" })
    expect(calls.map(call => call.path).some(path => path.includes("managedDevices"))).toBe(false)
  })

  it("falls through a placeholder serial to the name suggestion", async () => {
    const { read, calls } = reader([gone, [/managedDevices/, () => list({ azureADDeviceId: uuid(99), serialNumber: "Defaultstring" })], [/displayName eq/, () => list(device(NEW))]])
    expect(await matchDevice(read, { id: OLD, displayName: "CONTOSO-LT-042", intuneKeys: { serialNumber: "Defaultstring" } })).toMatchObject({ status: "suggested", candidates: [{ id: NEW }] })
    expect(calls.map(call => call.path).some(path => path.includes("managedDevices"))).toBe(false)
  })

  it("still matches a real serial number that only looks similar to a placeholder", async () => {
    const { read } = reader([gone, [/managedDevices/, () => list({ azureADDeviceId: uuid(99), serialNumber: "0123456780", manufacturer: "Contoso", model: "Laptop 7" })], [/deviceId eq/, () => list(device(NEW))]])
    expect(await matchDevice(read, { id: OLD, intuneKeys: { serialNumber: "0123456780", manufacturer: "Contoso", model: "Laptop 7" } })).toMatchObject({ status: "matched", via: "serial" })
  })

  it("ignores a serial row from other hardware", async () => {
    const { read } = reader([gone, [/managedDevices/, () => list({ azureADDeviceId: uuid(99), serialNumber: "SN-1", manufacturer: "Fabrikam", model: "Laptop 7" })]])
    expect(await matchDevice(read, { id: OLD, intuneKeys: saved.intuneKeys })).toEqual({ status: "none" })
  })

  it("treats a duplicate serial number as ambiguous", async () => {
    const { read } = reader([gone, [/managedDevices/, () => list({ azureADDeviceId: uuid(99), manufacturer: "Contoso", model: "Laptop 7" }, { azureADDeviceId: uuid(98), manufacturer: "Contoso", model: "Laptop 7" })]])
    expect(await matchDevice(read, { id: OLD, intuneKeys: saved.intuneKeys })).toEqual({ status: "ambiguous" })
  })

  it("only suggests devices that share the name, at most five", async () => {
    const { read, calls } = reader([gone, [/displayName eq/, () => list(...Array.from({ length: 7 }, (_, n) => device(uuid(200 + n))), device(OLD))]])
    const match = await matchDevice(read, { id: OLD, displayName: "CONTOSO-LT-042" })
    expect(match.status).toBe("suggested")
    expect(match.status === "suggested" && match.candidates).toHaveLength(5)
    expect(JSON.stringify(match)).not.toContain(OLD)
    expect(calls.at(-1)!.path).toContain("&$top=5")
  })

  it("reports none, and the saved ID as unchanged when it is still live", async () => {
    expect(await matchDevice(reader([gone, [/displayName eq/, () => list()]]).read, { id: OLD, displayName: "x" })).toEqual({ status: "none" })
    expect(await matchDevice(reader([[new RegExp(`^devices/${OLD}\\?`), () => ({ id: OLD })]]).read, saved)).toEqual({ status: "same" })
  })

  it("is unverified when any read is refused or incomplete", async () => {
    expect(await matchDevice(reader([gone]).read, saved)).toEqual({ status: "unverified" })
    expect(await matchDevice(reader([gone, [/physicalIds/, () => list(device(NEW))], [/./, () => { throw new Error("403") }]]).read, { id: OLD, physicalIds: [] , intuneKeys: saved.intuneKeys })).toEqual({ status: "unverified" })
    expect(await matchDevice(reader([gone, [/physicalIds/, () => ({ value: [device(NEW)], "@odata.nextLink": "https://graph.microsoft.com/v1.0/x" })]]).read, saved)).toEqual({ status: "unverified" })
  })

  it("escapes quotes in every filter", async () => {
    const { read, calls } = reader([gone, [/physicalIds/, () => list()], [/managedDevices/, () => list()], [/displayName eq/, () => list()]])
    await matchDevice(read, { id: OLD, displayName: "Bob's PC", physicalIds: ["[ZTDID]:a'b"], intuneKeys: { serialNumber: "S'N" } })
    const paths = calls.map(call => call.path).join("\n")
    expect(paths).toContain("p eq '[ZTDID]:a''b'")
    expect(paths).toContain("serialNumber eq 'S''N'")
    expect(paths).toContain("displayName eq 'Bob''s PC'")
  })
})

describe("device mappings in principal records", () => {
  const memory = () => {
    const data = new Map<string, string>()
    return { data, store: { get: (key: string) => data.get(key) ?? null, set: (key: string, value: string) => { data.set(key, value) }, delete: (key: string) => { data.delete(key) } } }
  }
  const step = (principalId: string): GuardedStep => ({ key: "k", folder: "Groups", sourceId: GROUP_A, targetId: GROUP_A, operation: "update", directory: { action: "member", principalId }, desired: { principalId, present: true }, properties: [], requires: [], preview: "" })

  it("captures and validates the device slot, with user and group mappings first", () => {
    const { data, store } = memory()
    data.set(directoryMappingKey(TENANT, "EntraDevices", OLD), NEW)
    const mappings = new DirectoryPrincipalMappings(store, TENANT, "inventory")
    expect(mappings.capture(OLD, true)).toBe(NEW)
    data.set(directoryMappingKey(TENANT, "Users", OTHER), uuid(30)); data.set(directoryMappingKey(TENANT, "EntraDevices", OTHER), uuid(31))
    expect(mappings.capture(OTHER)).toBe(uuid(30))
    const expected = mappings.finish()
    const check = () => new DirectoryPrincipalMappings(store, TENANT, "inventory").validate(expected, step(OLD))
    expect(check).not.toThrow()
    data.set(directoryMappingKey(TENANT, "EntraDevices", OLD), uuid(40))
    expect(check).toThrow("A principal mapping changed")
  })

  it("still reads a record saved before the device slot", () => {
    const { data, store } = memory()
    const legacy = [[OLD, null, null, true]]
    data.set(`restore.directory.principals.${TENANT}.inventory.0`, JSON.stringify(legacy))
    const fingerprint = createHash("sha256").update(JSON.stringify(legacy[0]) + "\n").digest("hex")
    expect(() => new DirectoryPrincipalMappings(store, TENANT, "inventory").validate({ parts: 1, fingerprint }, step(OLD))).not.toThrow()
    data.set(directoryMappingKey(TENANT, "EntraDevices", OLD), NEW)
    expect(() => new DirectoryPrincipalMappings(store, TENANT, "inventory").validate({ parts: 1, fingerprint }, step(OLD))).toThrow("A principal mapping changed")
  })
})

describe("confirmDeviceMatch", () => {
  const matchedPreview = { status: "matched" as const, via: "ztdid" as const, candidate: { id: NEW, displayName: "x", operatingSystem: null, registrationDateTime: null } }
  const live = () => reader([gone, [/physicalIds/, () => list(device(NEW))]]).read
  const memory = (initial: Record<string, string> = {}) => { const data = new Map(Object.entries(initial)); return { data, set: vi.fn((key: string, value: string) => { data.set(key, value) }), get: (key: string) => data.get(key) ?? null, delete: (key: string) => { data.delete(key) } } }
  const key = directoryMappingKey(TENANT, "EntraDevices", OLD)

  it("writes the mapping only after a live re-check with the approval", async () => {
    const store = memory()
    await expect(confirmDeviceMatch({ read: live(), saved, tenant: TENANT, store, previewed: matchedPreview, approved: [] })).rejects.toThrow("Confirm that this is the same device")
    expect(store.set).not.toHaveBeenCalled()
    expect(await confirmDeviceMatch({ read: live(), saved, tenant: TENANT, store, previewed: matchedPreview, approved: ["device-match"] })).toEqual({ sourceId: OLD, targetId: NEW, via: "ztdid" })
    expect(store.data.get(key)).toBe(NEW)
  })

  it("refuses when the live match is no longer the reviewed candidate", async () => {
    const store = memory()
    const changed = reader([gone, [/physicalIds/, () => list(device(OTHER))]]).read
    await expect(confirmDeviceMatch({ read: changed, saved, tenant: TENANT, store, previewed: matchedPreview, approved: ["device-match"] })).rejects.toThrow("changed")
    const unverified = reader([gone]).read
    await expect(confirmDeviceMatch({ read: unverified, saved, tenant: TENANT, store, previewed: matchedPreview, approved: ["device-match"] })).rejects.toThrow("could not be completed")
    expect(store.set).not.toHaveBeenCalled()
  })

  it("refuses to replace a mapping to a different device", async () => {
    const store = memory({ [key]: OTHER })
    await expect(confirmDeviceMatch({ read: live(), saved, tenant: TENANT, store, previewed: matchedPreview, approved: ["device-match"] })).rejects.toThrow("already confirmed")
    expect(store.data.get(key)).toBe(OTHER)
  })

  it("needs an explicit candidate and the name-only approval for a suggestion", async () => {
    const suggest = reader([gone, [/physicalIds/, () => list()], [/displayName eq/, () => list(device(NEW), device(OTHER))]]).read
    const previewed = { status: "suggested" as const, candidates: [matchedPreview.candidate, { ...matchedPreview.candidate, id: OTHER }] }
    const store = memory()
    const base = { read: suggest, saved: { id: OLD, displayName: "CONTOSO-LT-042" }, tenant: TENANT, store, previewed }
    await expect(confirmDeviceMatch({ ...base, approved: ["device-match", "device-name-only"] })).rejects.toThrow("Choose one")
    await expect(confirmDeviceMatch({ ...base, candidateId: NEW, approved: ["device-match"] })).rejects.toThrow("name only")
    await expect(confirmDeviceMatch({ ...base, candidateId: uuid(77), approved: ["device-match", "device-name-only"] })).rejects.toThrow("Choose one")
    expect(store.set).not.toHaveBeenCalled()
    expect(await confirmDeviceMatch({ ...base, candidateId: OTHER, approved: ["device-match", "device-name-only"] })).toMatchObject({ targetId: OTHER, via: "name" })
  })
})

/** The Graph tenant: the saved device re-registered as NEW; GROUP_B was recreated as GROUP_B_NEW. */
function world(options: { conditionalAccess?: "none" | "includes-a" | "excludes-a" | "fails" | "refused" | "malformed"; ztdidResult?: Item[] } = {}) {
  const data = new Map<string, string>(), requests: string[] = []
  const store = { partitioned: true as const, keys: () => [...data.keys()], get: (key: string) => data.get(key) ?? null, set: (key: string, value: string) => { data.set(key, value) }, delete: (key: string) => { data.delete(key) } }
  setObjectIdMapStore(store)
  const settings = new ModuleSettings(store)
  settings.setChoice(TENANT, { entra: { access: "restore", areas: ["usersAndDevices", "groups"] } })
  data.set(directoryMappingKey(TENANT, "Groups", GROUP_B), GROUP_B_NEW)
  let ztdid = options.ztdidResult ?? [device(NEW)]
  const members = new Set<string>(), groupIds = new Set([GROUP_A, GROUP_B_NEW, GROUP_C])
  const groupBody = (id: string) => ({ ...unsetGroupFields, id, displayName: `Group ${id.slice(-2)}`, mailNickname: "g", groupTypes: [], mailEnabled: false, securityEnabled: true, isAssignableToRole: false })
  const token = `h.${Buffer.from(JSON.stringify({ tid: TENANT, oid: ADMIN, appid: APP, scp: "Device.Read.All DeviceManagementManagedDevices.Read.All Group.Read.All GroupMember.ReadWrite.All Policy.Read.All Application.Read.All" })).toString("base64url")}.s`
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)), path = url.pathname.replace(/^\/(v1\.0|beta)\//, ""), method = init?.method ?? "GET"
    requests.push(`${method} ${path}`)
    if (method === "POST" && path === "directoryObjects/getByIds") {
      const ids = (JSON.parse(String(init?.body)).ids as string[])
      return Response.json({ value: ids.filter(id => id === NEW || groupIds.has(id)).map(id => ({ id })) })
    }
    const add = path.match(/^groups\/([^/]+)\/members\/\$ref$/)
    if (method === "POST" && add) { members.add(`${add[1]}/${JSON.parse(String(init?.body))["@odata.id"].split("/").at(-1)}`); return new Response(null, { status: 204 }) }
    if (method !== "GET") return new Response(null, { status: 500 })
    if (path === "applications" || path === "servicePrincipals") return Response.json({ value: [{ id: uuid(path === "applications" ? 4 : 5), appId: APP }] })
    if (path === `devices/${OLD}`) return graphNotFound()
    if (path === "devices" && url.searchParams.get("$filter")?.includes("physicalIds")) return Response.json({ value: ztdid })
    if (path === `devices/${NEW}`) return Response.json(device(NEW))
    if (path === "identity/conditionalAccess/policies") {
      if (options.conditionalAccess === "fails") return new Response(null, { status: 503 })
      if (options.conditionalAccess === "refused") return Response.json({ error: { code: "AccessDenied", message: "Forbidden" } }, { status: 403 })
      if (options.conditionalAccess === "malformed") return Response.json({ value: [{ id: uuid(60), conditions: { users: {} } }] })
      return Response.json({ value: options.conditionalAccess === "includes-a" ? [{ id: uuid(60), conditions: { users: { includeGroups: [GROUP_A], excludeGroups: [] } } }] : options.conditionalAccess === "excludes-a" ? [{ id: uuid(60), conditions: { users: { includeGroups: [], excludeGroups: [GROUP_A] } } }] : [] })
    }
    const group = path.match(/^groups\/([^/]+)(?:\/(memberOf|members\/([^/]+)))?$/)
    if (group && groupIds.has(group[1]!)) {
      if (!group[2]) return Response.json(groupBody(group[1]!))
      if (group[2] === "memberOf") return Response.json({ value: [] })
      return group[1] === GROUP_C || members.has(`${group[1]}/${group[3]}`) ? Response.json({ id: group[3] }) : graphNotFound()
    }
    return graphNotFound()
  })
  const connection = async () => ({ token, tenantId: TENANT, clientId: APP, userId: ADMIN })
  const service = new DirectoryRestoreService(store, new RecoveryAccounts(store), connection, connection, fetcher, () => [], settings)
  const sourceCheck = (member: Item[]) => ({ declaration: { format: "sorted-id-shards-v1", count: member.length, shards: 1, complete: true, hash: createHash("sha256").update(member.map(id => JSON.stringify(id) + "\n").join("")).digest("hex") } })
  const assigned = (id: string, name: string) => ({ id, displayName: name, description: null, mailNickname: "g", securityEnabled: true, mailEnabled: false, groupTypes: [], members: [{ id: OLD, type: "device" }, { id: uuid(300), type: "user" }] })
  const files: Record<string, unknown> = {
    "backup/assigned-groups.json": { version: 2, capturedAt: "2026-12-01T00:00:00Z", groups: { [GROUP_A]: assigned(GROUP_A, "Sales Devices"), [GROUP_B]: assigned(GROUP_B, "Pilot Devices") } },
    "backup/metadata.json": { LargeItems: { Groups: { version: 1, count: 2, shards: 1, complete: true } } },
    "backup/_index/Groups/000000.json": [GROUP_A, GROUP_C].map(id => ({ id, file: `${id}.json`, hash: "AAAAAAAAAAAAAAAAAAAAAA" })),
    [`backup/Groups/${GROUP_C}.json`]: { ...groupBody(GROUP_C), members: sourceCheck([OLD] as never).declaration },
    [`backup/Groups/${GROUP_A}.json`]: { ...groupBody(GROUP_A), members: sourceCheck([OLD] as never).declaration },
    [`backup/_relations/Groups/${GROUP_C}/members/000000.json`]: [OLD],
    [`backup/_relations/Groups/${GROUP_A}/members/000000.json`]: [OLD],
  }
  const read = vi.fn(async (name: string) => { if (!(name in files)) throw new Error("missing"); return files[name] })
  const snapshot: Item = { id: OLD, displayName: "CONTOSO-LT-042", operatingSystem: "Windows", physicalIds: ["[ZTDID]:zt-1"] }
  const request = { path: `backup/EntraDevices/${OLD}.json`, snapshot, origin: "restore" as const }
  return { service, store, data, fetcher, requests, read, request, setZtdid: (value: Item[]) => { ztdid = value }, nonRead: () => requests.filter(call => call.startsWith("POST") && !call.endsWith("getByIds")) }
}
const stage = (value: "object" | "relationships") => ({ stage: value, exactMembers: false, exactOwners: false })
/** Test-only evidence in the in-memory matrix row. The shipped matrix never carries it. */
async function withEvidence<T>(fn: () => Promise<T>): Promise<T> {
  const contract = restoreMatrixRow("Groups")!.directoryRestore!, type = typeForFolder("Groups")!
  const before = { evidence: contract.evidence, restore: type.restore }
  contract.evidence = { ...contract.evidence, "device member": { date: "test-only", result: "round-trip-matched" } }
  try { return await fn() } finally { contract.evidence = before.evidence; type.restore = before.restore }
}

describe("device review through the directory service", () => {
  it("previews one match row, saves the mapping on confirm and sends no Graph write", async () => {
    const env = world()
    const preview = await env.service.prepare(TENANT, env.request, stage("object"), env.read)
    const row = preview.rows[0]!.review
    expect(row).toMatchObject({ privilege: "device match", approvals: ["device-match"], deviceMatch: { status: "matched", via: "ztdid", candidates: [{ id: NEW, displayName: "CONTOSO-LT-042", operatingSystem: "Windows" }] } })
    expect(row.blocker).toBeUndefined()
    const key = directoryMappingKey(TENANT, "EntraDevices", OLD)
    const confirm = (approved: string[]) => env.service.confirmDevice(TENANT, { ...env.request, runId: preview.runId }, undefined, { [preview.rows[0]!.key]: approved }, preview.fingerprint)
    await expect(confirm([])).rejects.toThrow("same device")
    expect(env.data.has(key)).toBe(false)
    expect(await confirm(["device-match"])).toMatchObject({ confirmed: true, sourceId: OLD, targetId: NEW })
    expect(env.data.get(key)).toBe(NEW)
    expect(env.nonRead()).toEqual([])
    await expect(env.service.execute(TENANT, { ...env.request, runId: preview.runId }, preview.fingerprint, { [preview.rows[0]!.key]: ["device-match"] })).rejects.toThrow("Devices are never written")
  })

  it("refuses to confirm when the tenant changed after the preview", async () => {
    const env = world()
    const preview = await env.service.prepare(TENANT, env.request, stage("object"), env.read)
    env.setZtdid([device(OTHER)])
    await expect(env.service.confirmDevice(TENANT, { ...env.request, runId: preview.runId }, undefined, { [preview.rows[0]!.key]: ["device-match"] }, preview.fingerprint)).rejects.toThrow("changed")
    expect(env.data.has(directoryMappingKey(TENANT, "EntraDevices", OLD))).toBe(false)
  })

  it("lists each group once with a recreated group at its new ID, and skips groups the device is already in", async () => {
    const env = world({ conditionalAccess: "includes-a" })
    env.data.set(directoryMappingKey(TENANT, "EntraDevices", OLD), NEW)
    const preview = await env.service.prepare(TENANT, env.request, stage("relationships"), env.read)
    expect(preview.rows.map(row => [row.review.resource.id, row.review.principal])).toEqual([
      [GROUP_A, { id: NEW, name: "CONTOSO-LT-042", type: "device" }],
      [GROUP_B_NEW, { id: NEW, name: "CONTOSO-LT-042", type: "device" }],
    ])
    expect(preview.rows.map(row => row.review.blocker)).toEqual([LAB, LAB])
    expect(preview.rows[0]!.review.approvals).toContain("ca-referenced-group")
    expect(preview.rows[0]!.review.notices.join(" ")).toContain("Conditional Access")
    expect(preview.rows[1]!.review.approvals).not.toContain("ca-referenced-group")
    expect(env.nonRead()).toEqual([])
  })

  it("needs a saved match before listing groups", async () => {
    const env = world()
    await expect(env.service.prepare(TENANT, env.request, stage("relationships"), env.read)).rejects.toThrow("Confirm which live device")
  })

  it.each(["fails", "malformed"] as const)("defers device add review when the Conditional Access policy read %s", async conditionalAccess => {
    const env = world({ conditionalAccess })
    env.data.set(directoryMappingKey(TENANT, "EntraDevices", OLD), NEW)
    await expect(env.service.prepare(TENANT, env.request, stage("relationships"), env.read)).rejects.toBeInstanceOf(DirectoryReadDeferredError)
    expect(env.nonRead()).toEqual([])
  })

  it("blocks a device add when the Conditional Access policy read is refused", async () => {
    const env = world({ conditionalAccess: "refused" })
    env.data.set(directoryMappingKey(TENANT, "EntraDevices", OLD), NEW)
    const preview = await env.service.prepare(TENANT, env.request, stage("relationships"), env.read)
    expect(preview.rows.map(row => row.review.blocker)).toEqual([expect.stringContaining("Conditional Access group usage could not be determined"), expect.stringContaining("Conditional Access group usage could not be determined")])
  })

  it("defers approved device adds when the final Conditional Access read returns 503", async () => withEvidence(async () => {
    const options: Parameters<typeof world>[0] = {}
    const env = world(options)
    env.data.set(directoryMappingKey(TENANT, "EntraDevices", OLD), NEW)
    const preview = await env.service.prepare(TENANT, env.request, stage("relationships"), env.read)
    expect(preview.rows.map(row => row.review.blocker)).toEqual([undefined, undefined])
    const approvals = Object.fromEntries(preview.rows.map(row => [row.key, row.review.approvals]))
    options.conditionalAccess = "fails"
    const result = await env.service.execute(TENANT, { ...env.request, runId: preview.runId }, preview.fingerprint, approvals)
    expect(result.outcomes.map(outcome => outcome.state)).toEqual(["deferred", "deferred"])
    expect(env.nonRead()).toEqual([])
  }))

  it("admits the add only with evidence and posts the device target", async () => {
    await withEvidence(async () => {
      const env = world({ conditionalAccess: "includes-a" })
      env.data.set(directoryMappingKey(TENANT, "EntraDevices", OLD), NEW)
      const preview = await env.service.prepare(TENANT, env.request, stage("relationships"), env.read)
      expect(preview.rows.map(row => row.review.blocker)).toEqual([undefined, undefined])
      expect(preview.rows[0]!.review.approvals).toContain("ca-referenced-group")
      expect(preview.rows[1]!.review.approvals).not.toContain("ca-referenced-group")
      const approvals = Object.fromEntries(preview.rows.map(row => [row.key, row.review.approvals]))
      const result = await env.service.execute(TENANT, { ...env.request, runId: preview.runId }, preview.fingerprint, approvals)
      expect(result.outcomes.map(outcome => outcome.state)).toEqual(["applied", "applied"])
      const posts = env.fetcher.mock.calls.filter(([, init]) => init?.method === "POST" && String(init.body).includes("@odata.id"))
      expect(posts.map(([url]) => new URL(String(url)).pathname.replace(/^\/(?:v1\.0|beta)\//, ""))).toContain(`groups/${GROUP_A}/members/$ref`)
      expect(posts.map(([url]) => new URL(String(url)).pathname.replace(/^\/(?:v1\.0|beta)\//, ""))).toContain(`groups/${GROUP_B_NEW}/members/$ref`)
      for (const [, init] of posts) expect(JSON.parse(String(init!.body))).toEqual({ "@odata.id": `https://graph.microsoft.com/beta/directoryObjects/${NEW}` })
    })
  })

  it("keeps a Conditional Access excluded group blocked for devices even with device member evidence", async () => {
    await withEvidence(async () => {
      const env = world({ conditionalAccess: "excludes-a" })
      env.data.set(directoryMappingKey(TENANT, "EntraDevices", OLD), NEW)
      const preview = await env.service.prepare(TENANT, env.request, stage("relationships"), env.read)
      expect(preview.rows[0]!.review.blocker).toContain("Conditional Access excluded groups remain blocked")
      expect(preview.rows[0]!.review.approvals).toContain("ca-referenced-group")
      expect(preview.rows[1]!.review.blocker).toBeUndefined()
    })
  })

  it("is blocked with the lab text in the shipped matrix", () => {
    const step: GuardedStep = { key: "k", folder: "Groups", sourceId: GROUP_A, operation: "update", directory: { action: "member", principalId: NEW, principalType: "device" }, desired: { principalId: NEW, present: true }, properties: [], requires: [], preview: restoreFingerprint({}) }
    expect(directoryAdmission(step)).toBe(LAB)
    expect(restoreMatrixRow("Groups")!.directoryRestore!.evidence).not.toHaveProperty("device member")
    expect(restoreMatrixRow("Groups")!.directoryRestore!.contracts).toContainEqual(expect.objectContaining({ action: "device member", method: "POST", path: "groups/{id}/members/$ref", delegated: ["GroupMember.ReadWrite.All"], application: ["GroupMember.ReadWrite.All"], blocker: LAB }))
  })
})
