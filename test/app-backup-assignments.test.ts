import { describe, expect, it, vi } from "vitest"
import { assignmentDeviceId, assignmentMacSerial, assignmentUserIdFromSid } from "../src/main/app-backup/assignment-device"
import { assignmentReader } from "../src/main/app-backup/assignment-graph"
import { checkAppAssignments, evaluateAssignments, type AssignmentFacts, type AssignmentObservation } from "../src/main/app-backup/assignments"
import { AppSourceService, type AppSourceHost } from "../src/main/app-sources/service"

const tenant = "11111111-1111-1111-1111-111111111111", app = "22222222-2222-2222-2222-222222222222", device = "33333333-3333-3333-3333-333333333333", group = "44444444-4444-4444-4444-444444444444", filter = "55555555-5555-5555-5555-555555555555"
const row = (overrides: Partial<AssignmentObservation> = {}): AssignmentObservation => ({ id: "assignment", intent: "required", type: "allDevicesAssignmentTarget", groupId: null, filterId: null, filterMode: "none", ...overrides })
const facts = (overrides: Partial<AssignmentFacts> = {}): AssignmentFacts => ({ deviceKnown: true, memberships: new Map(), groups: new Map([[group, { name: "Capture PCs", hidden: false }]]), filters: new Map([[filter, { name: "Windows pilot", rule: '(device.deviceName -eq "Pilot")' }]]), warnings: [], ...overrides })
const evaluate = (rows: AssignmentObservation[], value = facts()) => evaluateAssignments(app, rows, value)
const raw = (overrides: Record<string, unknown> = {}) => ({ id: "assignment", intent: "required", target: { "@odata.type": "#microsoft.graph.allDevicesAssignmentTarget", deviceAndAppManagementAssignmentFilterType: "none", ...overrides } })
const adminNote = "You are signed in as an administrator only to read Intune, so your own account does not need this assignment."

it("tells a group named like a built-in target from the built-in target", () => {
  const row = (type: string, groupId?: string) => ({ id: type, type, groupId, intent: "required", filterId: null, filterMode: "none" }) as unknown as AssignmentObservation
  const named = facts({ groups: new Map([[group, { name: "All users", hidden: false }]]) })
  expect(evaluate([row("groupAssignmentTarget", group), row("allDevicesAssignmentTarget")], named).assignments.map(({ target, targetNamed }) => [target, targetNamed])).toEqual([["All users", true], ["All devices", undefined]])
})

describe("assignment PC context", () => {
  const user = "00112233-4455-6677-8899-aabbccddeeff", primary = "55555555-4444-3333-2222-111111111111"
  const admin = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", managed = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
  const userPath = (objectId: string) => `/beta/users/${objectId}/transitiveMemberOf`
  const managedPath = "/beta/deviceManagement/managedDevices"
  const allUsers = raw({ "@odata.type": "#microsoft.graph.allLicensedUsersAssignmentTarget" })
  const userGroup = raw({ "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: group })
  const exclusion = { ...raw({ "@odata.type": "#microsoft.graph.exclusionGroupAssignmentTarget", groupId: group }), id: "exclude" }
  const detected = vi.fn(async () => ({ id: user, upn: "casey@contoso.example" }))
  const missing = vi.fn(async () => null)
  const deviceProbe = vi.fn(async () => device)
  const macSerial = "TESTMAC00001"
  const options = { platform: "win32", device: deviceProbe, user: detected }

  function graph(rows: ReturnType<typeof raw>[], denied = false) {
    return vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith("/assignments")) return Response.json({ value: rows })
      if (url.pathname === `/beta/groups/${group}`) return Response.json({ id: group, displayName: "Pilot users", visibility: null })
      if (url.pathname.startsWith("/beta/devices(")) return Response.json({ value: [] })
      if (url.pathname === userPath(user)) {
        if (denied) return new Response(null, { status: 403 })
        return Response.json(url.searchParams.has("$skiptoken")
          ? { value: [{ id: group, "@odata.type": "#microsoft.graph.group" }] }
          : { value: [{ id: group, "@odata.type": "#microsoft.graph.directoryRole" }], "@odata.nextLink": `https://graph.microsoft.com${userPath(user)}?$skiptoken=second` })
      }
      if (url.pathname === userPath(primary)) return Response.json({ value: [] })
      if (url.pathname === managedPath) {
        expect([`azureADDeviceId eq '${device}'`, `serialNumber eq '${macSerial}'`]).toContain(url.searchParams.get("$filter"))
        return Response.json({ value: [{ id: managed, azureADDeviceId: device, serialNumber: macSerial, operatingSystem: "macOS", userId: primary, userPrincipalName: "morgan@contoso.example", userDisplayName: "Morgan" }] })
      }
      if (url.pathname === `${managedPath}/${managed}/users`) return Response.json({ value: [{ id: user, displayName: "Casey" }, { id: primary, displayName: "Morgan" }] })
      throw new Error("unexpected URL")
    })
  }

  function graphWithMissingUser(rows: ReturnType<typeof raw>[], ...objectIds: string[]) {
    const fetch = graph(rows)
    const respond = fetch.getMockImplementation()!
    const missingPaths = objectIds.map(userPath)
    return fetch.mockImplementation(input => missingPaths.includes(new URL(String(input)).pathname)
      ? Promise.resolve(new Response(null, { status: 404 })) : respond(input))
  }

  it("decodes four Windows SID subauthorities using GUID byte order", () => {
    expect(assignmentUserIdFromSid("S-1-12-1-1122867-1719092309-3148519816-4293844428")).toBe(user)
    expect(assignmentUserIdFromSid("S-1-12-1-4294967295-4294967295-4294967295-4294967295")).toBe("ffffffff-ffff-ffff-ffff-ffffffffffff")
    for (const sid of ["S-1-5-21-1-2-3-4", "S-1-12-1-4294967296-2-3-4", "S-1-12-1-1-2-3", "S-1-12-1-1-2-3-4-5"]) expect(assignmentUserIdFromSid(sid)).toBeNull()
  })

  it("shows an informational user match from the local SID, independently of the signed-in admin", async () => {
    const fetch = graph([userGroup])
    const output = await checkAppAssignments(tenant, app, async () => "admin-token", { ...options, fetch })
    expect(output.status).toBe("user-targeted")
    expect(output.summary).toBe("Assigned to casey on this PC. Backup will work.")
    expect(output.notes).toEqual([adminNote])
    expect(output.warnings).not.toContain(adminNote)
    expect(output.steps).not.toContain("You can start backup.")
    expect(output.assignments[0]?.match).toBe("included")
    expect(fetch.mock.calls.filter(([url]) => String(url).includes(userPath(user)))).toHaveLength(2)
    expect(fetch.mock.calls.some(([url]) => String(url).includes(admin))).toBe(false)
    expect(JSON.stringify(output)).not.toContain(user)
    expect(JSON.stringify(output)).not.toContain("casey@contoso.example")
  })

  it("keeps the admin explanation informational when device and user assignments both apply", async () => {
    const fetch = graph([{ ...raw(), id: "device" }, userGroup])
    const output = await checkAppAssignments(tenant, app, async () => "token", { ...options, fetch })
    expect(output.status).toBe("device-targeted")
    expect(output.summary).toBe("App assignments include this PC and casey.")
    expect(output.notes).toEqual([adminNote])
    expect(output.warnings).not.toContain(adminNote)
  })

  it("includes a detected user in All users and applies a user exclusion for the same intent", async () => {
    expect((await checkAppAssignments(tenant, app, async () => "token", { ...options, fetch: graph([allUsers]) })).status).toBe("user-targeted")
    const output = await checkAppAssignments(tenant, app, async () => "token", { ...options, fetch: graph([allUsers, exclusion]) })
    expect(output.status).toBe("review")
    expect(output.summary).toContain("casey")
    expect(output.assignments[1]?.match).toBe("excluded")
    expect((await checkAppAssignments(tenant, app, async () => "token", { ...options, fetch: graph([raw(), exclusion]) })).status).toBe("device-targeted")
    expect((await checkAppAssignments(tenant, app, async () => "token", { ...options, fetch: graph([allUsers, { ...exclusion, intent: "available" }]) })).status).toBe("user-targeted")
  })

  it("defaults to the Intune primary user after detection fails and accepts only offered choices", async () => {
    const fetch = graph([userGroup])
    const fallback = { ...options, user: missing, fetch }
    const output = await checkAppAssignments(tenant, app, async () => "token", fallback)
    expect(output.userContext?.label).toBe("Morgan")
    expect(output.userContext?.candidates.map(candidate => candidate.label)).toEqual(["Morgan", "Casey"])
    expect(output.status).toBe("review")
    const selection = output.userContext!.candidates[1]!.key
    expect((await checkAppAssignments(tenant, app, async () => "token", { ...fallback, selection })).status).toBe("user-targeted")
    expect((await checkAppAssignments(tenant, device, async () => "token", { ...fallback, selection })).userContext?.label).toBe("Morgan")
    fetch.mockClear()
    const invalid = await checkAppAssignments(tenant, app, async () => "token", { ...fallback, selection: admin })
    expect(invalid.userContext?.label).toBe("Morgan")
    expect(fetch.mock.calls.some(([url]) => String(url).includes(admin))).toBe(false)
  })

  it("falls back to the Intune primary user when the detected Windows user is missing", async () => {
    const fetch = graphWithMissingUser([userGroup], user)
    const output = await checkAppAssignments(tenant, app, async () => "token", { ...options, fetch })
    expect(output.userContext?.label).toBe("Morgan")
    expect(output.summary).toBe("No assignment matched the checked context.")
    expect(output.warnings).not.toContain("The selected user could not be found in this tenant. User targeting was not checked.")
    expect(fetch.mock.calls.filter(([url]) => new URL(String(url)).pathname === userPath(primary))).toHaveLength(1)
  })

  it("does not report All users for a Windows user who no longer exists", async () => {
    const output = await checkAppAssignments(tenant, app, async () => "token", { ...options, fetch: graphWithMissingUser([allUsers], user) })
    expect(output.summary).toBe("Assigned to Morgan on this PC. Backup will work.")
    expect(output.warnings).toContain("The Windows user was not found in this tenant. The Intune user of this device was checked instead, if there is one.")
    const nobody = await checkAppAssignments(tenant, app, async () => "token", { ...options, fetch: graphWithMissingUser([allUsers], user, primary) })
    expect(nobody.userContext).toBeNull()
    expect(nobody.status).toBe("review")
  })

  it("does not ask for a permission that an app assigned to All users does not need", async () => {
    const output = await checkAppAssignments(tenant, app, async () => "token", { ...options, fetch: graph([allUsers], true) })
    expect(output.status).toBe("user-targeted")
    expect(output.warnings.join()).not.toContain("denied user-group membership")
  })

  it("stops after one retry when both the Windows user and Intune primary user are missing", async () => {
    const fetch = graphWithMissingUser([userGroup], user, primary)
    const output = await checkAppAssignments(tenant, app, async () => "token", { ...options, fetch })
    expect(output.userContext).toBeNull()
    expect(output.warnings).toContain("The selected user could not be found in this tenant. User targeting was not checked.")
    expect(fetch.mock.calls.filter(([url]) => new URL(String(url)).pathname === userPath(primary))).toHaveLength(1)
  })

  it("defaults to the associated primary user when the navigation returns another user first", async () => {
    const fetch = graph([allUsers])
    const respond = fetch.getMockImplementation()!
    fetch.mockImplementation(input => new URL(String(input)).pathname === `${managedPath}/${managed}/users`
      ? Promise.resolve(Response.json({ value: [{ id: user, displayName: "Casey" }] })) : respond(input))
    const output = await checkAppAssignments(tenant, app, async () => "token", { ...options, user: missing, fetch })
    expect(output.userContext?.label).toBe("Morgan")
    expect(output.userContext?.candidates).toMatchObject([{ label: "Morgan", primary: true }, { label: "Casey", primary: false }])
  })

  it("uses and labels the associated primary user when the navigation is denied", async () => {
    const fetch = graph([allUsers])
    const respond = fetch.getMockImplementation()!
    fetch.mockImplementation(input => new URL(String(input)).pathname === `${managedPath}/${managed}/users`
      ? Promise.resolve(new Response(null, { status: 403 })) : respond(input))
    const output = await checkAppAssignments(tenant, app, async () => "token", { ...options, user: missing, fetch })
    expect(output.userContext?.label).toBe("Morgan")
    expect(output.userContext?.candidates).toMatchObject([{ label: "Morgan", primary: true }])
    expect(output.warnings.join()).toContain("DeviceManagementManagedDevices.Read.All")
  })

  it("uses the Mac's Intune users without evaluating the Windows device side", async () => {
    const fetch = graph([allUsers, raw({})].map((value, index) => ({ ...value, id: `row-${index}` })))
    const device = vi.fn(), user = vi.fn()
    const output = await checkAppAssignments(tenant, app, async () => "token", { platform: "darwin", device, user, macSerial: async () => macSerial, fetch })
    expect(output.status).toBe("user-targeted")
    expect(output.userContext?.label).toBe("Morgan")
    expect(output.warnings.join()).toContain("Device targeting was not checked on macOS")
    expect(output.assignments[1]?.match).toBe("unknown")
    expect(device).not.toHaveBeenCalled()
    expect(user).not.toHaveBeenCalled()
    expect(fetch.mock.calls.some(([url]) => String(url).includes("/beta/devices"))).toBe(false)
  })

  it("clears the Mac user context when the selected Intune user is missing", async () => {
    const fetch = graphWithMissingUser([userGroup], primary)
    const output = await checkAppAssignments(tenant, app, async () => "token", { ...options, platform: "darwin", macSerial: async () => macSerial, fetch })
    expect(output.userContext).toBeNull()
    expect(output.warnings).toContain("The selected user could not be found in this tenant. User targeting was not checked.")
    expect(output.warnings).toContain("User targeting was not checked. An Intune user could not be confirmed for this device.")
  })

  it("keeps user group targeting uncertain when delegated membership reads are denied", async () => {
    const output = await checkAppAssignments(tenant, app, async () => "token", { ...options, fetch: graph([userGroup], true) })
    expect(output.status).toBe("review")
    expect(output.assignments[0]?.match).toBe("unknown")
    expect(output.warnings.join()).toContain("GroupMember.Read.All")
  })

  it("keeps the device result when Intune user lookup is forbidden", async () => {
    const fetch = vi.fn(async (input: string | URL | Request) => new URL(String(input)).pathname === managedPath
      ? new Response(null, { status: 403 }) : Response.json({ value: [raw()] }))
    const output = await checkAppAssignments(tenant, app, async () => "token", { ...options, user: missing, fetch })
    expect(output.status).toBe("device-targeted")
    expect(output.userContext).toBeNull()
    expect(output.warnings.join()).toContain("DeviceManagementManagedDevices.Read.All")
  })

  it("declines an Intune device returned outside the exact local lookup", async () => {
    const fetch = vi.fn(async (input: string | URL | Request) => new URL(String(input)).pathname === managedPath
      ? Response.json({ value: [{ id: managed, azureADDeviceId: admin, userId: primary }] }) : Response.json({ value: [allUsers] }))
    const output = await checkAppAssignments(tenant, app, async () => "token", { ...options, user: missing, fetch })
    expect(output.status).toBe("review")
    expect(output.userContext).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})

describe("device assignment guidance", () => {
  it("recognizes All devices without claiming content authorization", () => {
    const result = evaluate([row()])
    expect(result.status).toBe("device-targeted")
    expect(result.assignments[0]?.match).toBe("included")
    expect(result.steps).toContain("You can start backup.")
    expect(JSON.stringify(result)).not.toContain(device)
  })
  it("names the include and exclusion groups and respects exclusion precedence per intent", () => {
    const data = facts({ memberships: new Map([[group, "Capture PCs"]]) })
    const included = row({ type: "groupAssignmentTarget", groupId: group })
    expect(evaluate([included], data).status).toBe("device-targeted")
    const excluded = row({ id: "exclude", type: "exclusionGroupAssignmentTarget", groupId: group })
    const result = evaluate([included, excluded], data)
    expect(result.status).toBe("review")
    expect(result.steps.join()).toContain("exclusion for “Capture PCs”")
    expect(result.steps.join()).toContain("will not override")
    expect(evaluate([included, { ...excluded, intent: "available" }], data).status).toBe("device-targeted")
  })
  it("does not substitute the signed-in admin for the device user", () => {
    const result = evaluate([row({ type: "allLicensedUsersAssignmentTarget" })])
    expect(result.status).toBe("review")
    expect(result.assignments[0]).toMatchObject({ match: "unknown", detail: "An Intune user could not be identified for this device." })
  })
  it("keeps a confirmed device match if only the user exclusion is uncertain", () => {
    const exclusion = row({ id: "exclude", type: "exclusionGroupAssignmentTarget", groupId: group })
    const result = evaluate([row(), exclusion], facts({ user: { label: "Casey", memberships: null } }))
    expect(result.status).toBe("device-targeted")
    expect(result.assignments[1]?.match).toBe("unknown")
  })
  it("gives actionable missing-assignment and membership guidance", () => {
    expect(evaluate([]).steps.join()).toContain("dedicated device group containing this PC")
    const result = evaluate([row({ type: "groupAssignmentTarget", groupId: group })])
    expect(result.summary).toBe("No device assignment was found for this PC.")
    expect(result.assignments[0]).toMatchObject({ target: "Capture PCs", match: "not-member" })
  })
  it.each(["include", "exclude", "unexpected"])("keeps a %s filter uncertain and shows the rule", filterMode => {
    const result = evaluate([row({ filterId: filter, filterMode })])
    expect(result.status).toBe("review")
    expect(result.assignments[0]).toMatchObject({ match: "unknown", filter: { name: "Windows pilot", rule: '(device.deviceName -eq "Pilot")' } })
    expect(result.steps.join()).toContain(filterMode === "include" ? "must match" : filterMode === "exclude" ? "must not match" : "unresolved filter")
  })
  it("does not let missing memberships, hidden exclusions or unsupported targets imply access", () => {
    const excluded = row({ id: "exclude", type: "exclusionGroupAssignmentTarget", groupId: group })
    expect(evaluate([row(), excluded], facts({ memberships: null })).status).toBe("review")
    expect(evaluate([row(), excluded], facts({ groups: new Map([[group, { name: "Hidden", hidden: true }]]) })).status).toBe("review")
    expect(evaluate([row(), row({ id: "unknown", type: "futureTarget" })]).status).toBe("review")
    expect(evaluate([row()], facts({ deviceKnown: false })).status).toBe("unavailable")
  })
  it("ignores a filter on a group the device is known not to belong to", () => {
    expect(evaluate([row(), row({ id: "other", type: "groupAssignmentTarget", groupId: group, filterId: filter, filterMode: "include" })]).status).toBe("device-targeted")
  })
  it("flags possible uninstall conflicts without predicting Intune's final intent", () => {
    const result = evaluate([row(), row({ id: "uninstall", intent: "uninstall" })])
    expect(result.summary).toContain("install and uninstall")
    expect(result.steps.join()).toContain("Uninstall assignment to “All devices”")
    expect(result.status).toBe("review")
  })
})

describe("local device identity", () => {
  const status = `AzureAdJoined : YES\n DeviceId : ${device}\n TenantId : ${tenant}\n`
  it("requires one tenant-bound joined-device identity", () => {
    expect(assignmentDeviceId(tenant, status)).toBe(device)
    for (const value of [status.replace("YES", "NO"), status + `TenantId : ${tenant}\n`, status.replace(tenant, app), status.replace(device, "bad"), ""]) expect(() => assignmentDeviceId(tenant, value)).toThrow()
  })
  it("takes only the Mac's single platform serial from ioreg output", () => {
    const line = '    "IOPlatformSerialNumber" = "TESTMAC00001"'
    expect(assignmentMacSerial(`${line}\n    "IOPlatformUUID" = "${device}"`)).toBe("TESTMAC00001")
    expect(assignmentMacSerial(`${line}\n${line}`)).toBeNull()
    expect(assignmentMacSerial('    "IOPlatformSerialNumber" = "bad\'input"')).toBeNull()
  })
})

describe("read-only assignment metadata", () => {
  const path = `/beta/deviceAppManagement/mobileApps/${app}/assignments`
  const managedPath = "/beta/deviceManagement/managedDevices"
  const options = { platform: "win32", device: async () => device, user: async () => null }
  it("follows assignment and transitive-group pages without trusting counts", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname === path) return Response.json(url.searchParams.has("$skiptoken") ? { value: [raw()] } : { value: [], "@odata.count": 0, "@odata.nextLink": `https://graph.microsoft.com${path}?$skiptoken=second` })
      if (url.pathname === managedPath) return Response.json({ value: [] })
      throw new Error("unexpected URL")
    })
    const output = await checkAppAssignments(tenant, app, async () => "token", { ...options, fetch: fetcher })
    expect(output.status).toBe("device-targeted")
    expect(fetcher.mock.calls.filter(([url]) => new URL(String(url)).pathname === path)).toHaveLength(2)
    expect(fetcher.mock.calls.every(call => String(call[0]).startsWith("https://graph.microsoft.com/beta/"))).toBe(true)
  })
  it("loads nested membership and names before evaluating group targeting", async () => {
    const memberPath = `/beta/devices(deviceId='${device}')/transitiveMemberOf`
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(init?.method).toBe("GET"); expect(init?.redirect).toBe("error")
      const url = new URL(String(input))
      if (url.pathname === path) return Response.json({ value: [raw({ "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: group })] })
      if (url.pathname === `/beta/groups/${group}`) return Response.json({ id: group, displayName: "Pilot PCs", visibility: null })
      if (url.pathname === memberPath) return Response.json(url.searchParams.has("$skiptoken") ? { value: [{ id: group, displayName: null, "@odata.type": "#microsoft.graph.group" }] } : { value: [], "@odata.nextLink": `https://graph.microsoft.com${memberPath}?$skiptoken=second` })
      if (url.pathname === managedPath) return Response.json({ value: [] })
      throw new Error("unexpected URL")
    })
    const output = await checkAppAssignments(tenant, app, async () => "token", { ...options, fetch: fetcher })
    expect(output.status).toBe("device-targeted")
    expect(output.assignments[0]?.target).toBe("Pilot PCs")
    expect(fetcher.mock.calls.filter(([url]) => new URL(String(url)).pathname === memberPath)).toHaveLength(2)
  })
  it.each(["https://evil.test/beta/deviceAppManagement/mobileApps", `https://graph.microsoft.com/beta/groups/${group}`, `https://graph.microsoft.com/v1.0/deviceAppManagement/mobileApps/${app}/assignments`, `https://graph.microsoft.com${path}#secret`])("refuses credential-bearing continuation to %s", async next => {
    const fetcher = vi.fn(async () => Response.json({ value: [], "@odata.nextLink": next }))
    await expect(assignmentReader("secret", fetcher).list(path, 500)).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it("rejects repeated pages, malformed bodies, oversized metadata and excessive rows", async () => {
    for (const body of [{}, { value: [null] }, { value: [], "@odata.nextLink": 1 }, { value: [], "@odata.nextLink": `https://graph.microsoft.com${path}` }, { value: [{ id: "a" }, { id: "b" }] }]) {
      await expect(assignmentReader("token", vi.fn(async () => Response.json(body))).list(path, 1)).rejects.toThrow()
    }
    await expect(assignmentReader("token", vi.fn(async () => new Response(" ".repeat(2 * 1024 ** 2 + 1)))).get(path)).rejects.toThrow()
  })
  it("rejects an Intune device continuation with a different filter", async () => {
    const initial = `${managedPath}?$filter=azureADDeviceId eq '${device}'`
    const fetcher = vi.fn(async () => Response.json({ value: [], "@odata.nextLink": `https://graph.microsoft.com${managedPath}?$filter=azureADDeviceId eq '${app}'&$skiptoken=second` }))
    await expect(assignmentReader("token", fetcher).list(initial, 50)).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledOnce()
  })
  it("refuses a partial list after a later error and explains forbidden membership reads", async () => {
    const failed = vi.fn().mockResolvedValueOnce(Response.json({ value: [raw()], "@odata.nextLink": `https://graph.microsoft.com${path}?$skiptoken=more` })).mockResolvedValueOnce(new Response("forbidden", { status: 403 }))
    const output = await checkAppAssignments(tenant, app, async () => "token", { ...options, fetch: failed })
    expect(output.status).toBe("unavailable"); expect(output.assignments).toEqual([]); expect(output.summary).toContain("403")
    const fetcher = vi.fn(async (input: string | URL | Request) => String(input).includes("/assignments?") ? Response.json({ value: [raw(), { ...raw({ "@odata.type": "#microsoft.graph.exclusionGroupAssignmentTarget", groupId: group }), id: "excluded" }] }) : new Response("forbidden", { status: 403 }))
    const denied = await checkAppAssignments(tenant, app, async () => "token", { ...options, fetch: fetcher })
    expect(denied.status).toBe("review"); expect(denied.warnings.join()).toContain("Device.Read.All")
  })
  it("retains filter details and treats a malformed filter id as unknown", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => String(input).includes("/assignments?") ? Response.json({ value: [raw({ deviceAndAppManagementAssignmentFilterId: filter, deviceAndAppManagementAssignmentFilterType: "exclude" })] }) : Response.json({ id: filter, displayName: "Pilot filter", rule: "rule" }))
    expect((await checkAppAssignments(tenant, app, async () => "token", { ...options, fetch: fetcher })).assignments[0]?.filter).toMatchObject({ name: "Pilot filter", mode: "exclude", rule: "rule" })
    const broken = vi.fn(async () => Response.json({ value: [raw({ deviceAndAppManagementAssignmentFilterId: "malformed" })] }))
    expect((await checkAppAssignments(tenant, app, async () => "token", { ...options, fetch: broken })).status).toBe("review")
  })
  it("does no Graph or device work for unsupported platforms or malformed tenant/app ids", async () => {
    const token = vi.fn(async () => "token"), probe = vi.fn(async () => device), fetcher = vi.fn()
    expect((await checkAppAssignments(tenant, app, token, { platform: "linux", device: probe, fetch: fetcher })).status).toBe("unsupported")
    await expect(checkAppAssignments("bad", app, token, { platform: "win32", device: probe, fetch: fetcher })).rejects.toThrow()
    expect(token).not.toHaveBeenCalled(); expect(probe).not.toHaveBeenCalled(); expect(fetcher).not.toHaveBeenCalled()
  })
  it("deduplicates tenant/app checks and revalidates tenant access without using entitlements", async () => {
    let resolve!: (value: ReturnType<typeof evaluate>) => void
    const pending = new Promise<ReturnType<typeof evaluate>>(done => { resolve = done })
    let known = true
    const host = { knownTenant: (id: string) => id === tenant && known, assignments: vi.fn(() => pending) } as unknown as AppSourceHost
    const service = new AppSourceService(host)
    expect(() => service.assignments(device, app)).toThrow("configured")
    expect(() => service.assignments(tenant, "bad")).toThrow()
    expect(() => service.assignments(tenant, app, device)).toThrow("available assignment options")
    const first = service.assignments(tenant, app), second = service.assignments(tenant, app)
    expect(first).toBe(second)
    await Promise.resolve(); expect(host.assignments).toHaveBeenCalledTimes(1)
    known = false; resolve(evaluate([row()]))
    await expect(first).rejects.toThrow("configured")
  })
})
