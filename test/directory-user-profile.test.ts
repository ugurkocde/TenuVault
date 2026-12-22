vi.hoisted(() => vi.stubGlobal("__TV_LAB_EXPANDED_ENTRA__", true))

import { describe, expect, it, vi } from "vitest"
import { approveDirectory, directoryReview, PROFILE_SELECT, profilePayload } from "../src/main/restore/directory-9a"
import { directory9aIO, directoryAdmission, directoryPermissions } from "../src/main/restore/directory-9a-io"
import { directoryRelationshipSteps } from "../src/main/restore/directory-9a-plan"
import { restoreFingerprint, type GuardedRun, type GuardedStep } from "../src/main/restore/guarded-run"
import { restoreMatrixRow } from "../src/shared/intune/restore-matrix"
import { typeForFolder, type Item } from "../src/shared/intune/registry"
import { graphNotFound, unsetUserFields } from "./fixtures/directory-response"

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const actor = { tenantId: uuid(1), userId: uuid(2), clientId: uuid(3), applicationObjectId: uuid(4), servicePrincipalId: uuid(5), recoveryAccountIds: [uuid(6)] }
const tokenFor = (scp: string) => `header.${Buffer.from(JSON.stringify({ tid: actor.tenantId, oid: actor.userId, appid: actor.clientId, scp })).toString("base64url")}.signature`
const source = uuid(10), target = uuid(11), manager = uuid(12)
const BLOCKER = "Profile restore waits for live lab evidence."
const refs = async () => ({ complete: true, principals: [], applications: [], remainingAdministrators: { global: [uuid(100)], privilegedRole: [uuid(101)] } })

const snapshot: Item = {
  id: source, displayName: "Avery Chen", userPrincipalName: "avery.chen@contoso.com", mailNickname: "avery.chen", userType: "Member", accountEnabled: true,
  givenName: "Avery", surname: "Chen", jobTitle: "Analyst", department: "Finance", companyName: "Contoso", officeLocation: "Berlin", businessPhones: ["+49 30 555 0100"], mobilePhone: "+49 151 555 0100", faxNumber: null,
  streetAddress: "1 Main St", city: "Berlin", state: "BE", postalCode: "10115", country: "Germany", usageLocation: "DE", preferredLanguage: "en-US", otherMails: ["avery@example.test"],
  employeeId: "E-1001", employeeType: "Employee", employeeHireDate: "2024-03-01T00:00:00Z", employeeOrgData: { division: "Finance", costCenter: "CC-42" },
  onPremisesExtensionAttributes: { extensionAttribute1: "alpha", extensionAttribute2: null, extensionAttribute3: "gamma" },
  mail: "avery.chen@contoso.com", proxyAddresses: ["SMTP:avery.chen@contoso.com"], identities: [{ signInType: "userPrincipalName", issuer: "contoso.onmicrosoft.com", issuerAssignedId: "avery.chen@contoso.com" }],
  manager: { id: manager, complete: true }, assignedLicenses: [{ skuId: uuid(30), disabledPlans: [] }],
}
const expected: Item = {
  givenName: "Avery", surname: "Chen", jobTitle: "Analyst", department: "Finance", companyName: "Contoso", officeLocation: "Berlin", businessPhones: ["+49 30 555 0100"], mobilePhone: "+49 151 555 0100",
  streetAddress: "1 Main St", city: "Berlin", state: "BE", postalCode: "10115", country: "Germany", usageLocation: "DE", preferredLanguage: "en-US",
  employeeId: "E-1001", employeeType: "Employee", employeeHireDate: "2024-03-01T00:00:00Z", employeeOrgData: { division: "Finance", costCenter: "CC-42" },
  onPremisesExtensionAttributes: { extensionAttribute1: "alpha", extensionAttribute3: "gamma" },
}

/** The recreated user as Graph returns it for the profile select: every selected field present, unset ones null. */
const liveUser = (extra: Item = {}): Item => ({
  ...unsetUserFields, ...Object.fromEntries(PROFILE_SELECT.split(",").map(field => [field, null])), businessPhones: [], otherMails: [], assignedLicenses: [],
  id: target, displayName: "Avery Chen", userType: "Member", accountEnabled: false, ...extra,
})
function graph(live: Item = liveUser(), scope = "User.ReadUpdate.All User.ReadWrite.All User.Read.All") {
  const requests: Array<{ method: string; path: string; query: string; body?: string }> = []
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)), path = url.pathname.replace(/^\/(?:v1\.0|beta)\//, "")
    requests.push({ method: init?.method ?? "GET", path, query: decodeURIComponent(url.search), ...(init?.body ? { body: String(init.body) } : {}) })
    if (init?.method === "PATCH") return new Response(null, { status: 204 })
    if (path === `users/${target}`) return Response.json(live)
    if (path.startsWith("identity/conditionalAccess/")) return Response.json({ value: [] })
    return graphNotFound()
  })
  return { fetcher, requests, io: directory9aIO(tokenFor(scope), actor, refs, fetcher) }
}
const plan = async (io: ReturnType<typeof graph>["io"], from: Item = snapshot, profile = true): Promise<GuardedStep[]> => {
  const steps: GuardedStep[] = []
  for await (const step of directoryRelationshipSteps("Users", source, target, from, io, undefined, true, profile)) steps.push(step)
  return steps
}
const run = (step: GuardedStep): GuardedRun => ({ version: 1, id: "run", tenant: actor.tenantId, actor, origin: "restore", source: { path: "backup/source", fingerprint: "native" }, entries: [{ step, state: "pending" }], mappings: [] })
/** Test-only evidence. The shipped matrix never carries it until a lab run records it. */
async function withEvidence<T>(fn: () => Promise<T>): Promise<T> {
  const type = typeForFolder("Users")!, contract = restoreMatrixRow("Users")!.directoryRestore!
  const saved = { restore: type.restore, phase: contract.phase, evidence: contract.evidence }
  type.restore = "create"; contract.phase = "enabled"; contract.evidence = { ...contract.evidence, profile: { date: "test-only", result: "round-trip-matched" } }
  try { return await fn() } finally { type.restore = saved.restore; contract.phase = saved.phase; if (saved.evidence) contract.evidence = saved.evidence; else delete contract.evidence }
}

describe("profile step of a recreated user", () => {
  it("keeps the manager and license previews valid after the profile step writes in the same run", async () => {
    const steps = await plan(graph().io)
    const after = graph(liveUser(expected)).io
    for (const action of ["manager", "license"]) {
      const step = steps.find(entry => entry.directory?.action === action)!
      expect(restoreFingerprint(await after.read(step, target)), action).toBe(step.preview)
    }
  })

  it("is the first relationship step and carries only the agreed profile fields", async () => {
    const steps = await plan(graph().io)
    expect(steps.map(step => step.directory?.action)).toEqual(["profile", "manager", "license"])
    const [profile] = steps
    expect(profile).toMatchObject({ folder: "Users", sourceId: source, targetId: target, operation: "update", desired: expected })
    expect([...profile!.properties].sort()).toEqual(Object.keys(expected).sort())
    const text = JSON.stringify(profile)
    for (const excluded of ["\"mail\"", "proxyAddresses", "identities", "accountEnabled", "manager", "assignedLicenses", "passwordProfile", "password", "userPrincipalName", "faxNumber", "extensionAttribute2"]) expect(text, excluded).not.toContain(excluded)
  })

  it("is not offered for a user that was not recreated", async () => {
    expect((await plan(graph().io, snapshot, false)).map(step => step.directory?.action)).toEqual(["manager", "license"])
  })

  it("is skipped when nothing differs and keeps only the differing properties otherwise", async () => {
    const equal = liveUser({ ...expected, onPremisesExtensionAttributes: { extensionAttribute1: "alpha", extensionAttribute2: null, extensionAttribute3: "gamma" } })
    expect((await plan(graph(equal).io)).map(step => step.directory?.action)).toEqual(["manager", "license"])
    const partial = liveUser({ ...expected, jobTitle: "Intern", onPremisesExtensionAttributes: { extensionAttribute1: "alpha", extensionAttribute3: "old" } })
    expect((await plan(graph(partial).io))[0]!.desired).toEqual({ jobTitle: "Analyst", onPremisesExtensionAttributes: { extensionAttribute3: "gamma" } })
  })

  it("reads the live user with the profile select only", async () => {
    const { io, requests } = graph()
    await plan(io, Object.fromEntries(Object.entries(snapshot).filter(([key]) => !["manager", "assignedLicenses"].includes(key))))
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ method: "GET", path: `users/${target}`, query: `?$select=${PROFILE_SELECT}` })
  })

  it("validates types", () => {
    expect(() => profilePayload({ ...snapshot, jobTitle: 7 })).toThrow("unsupported value")
    expect(() => profilePayload({ ...snapshot, businessPhones: ["1", 2] })).toThrow("only text")
    expect(() => profilePayload({ ...snapshot, businessPhones: "123" })).toThrow("only text")
    expect(() => profilePayload({ ...snapshot, onPremisesExtensionAttributes: { extensionAttribute1: 5 } })).toThrow("unsupported value")
    expect(() => profilePayload({ ...snapshot, employeeOrgData: "Finance" })).toThrow("unsupported value")
    expect(() => profilePayload({ ...snapshot, userType: "Guest" })).toThrow("invitation")
    expect(profilePayload({ id: source, displayName: "Only Name" })).toEqual({})
  })

  it("omits otherMails from the profile payload", () => {
    expect(profilePayload(snapshot)).not.toHaveProperty("otherMails")
  })

  it.each([[{ onPremisesSyncEnabled: true }], [{ onPremisesSyncEnabled: false }], [{ onPremisesImmutableId: "abc" }], [{ onPremisesLastSyncDateTime: "2026-12-01T00:00:00Z" }]])("refuses a synced user (%j)", async synced => {
    expect(() => profilePayload({ ...snapshot, ...synced })).toThrow("source directory owns")
    await expect(plan(graph().io, { ...snapshot, ...synced })).rejects.toThrow("source directory owns")
    const [step] = await plan(graph().io)
    await expect(graph().io.review(step!, liveUser(synced))).rejects.toThrow("source directory owns")
  })
})

describe("profile review and permission", () => {
  it("lists each property and only the names of the extension attributes", async () => {
    const [step] = await plan(graph().io)
    const review = directoryReview(step!, liveUser(), null, actor, false)
    const notice = review.notices.find(text => text.startsWith("Sets on the recreated user:"))!
    expect(notice).toContain("givenName → Avery")
    expect(notice).toContain("businessPhones → +49 30 555 0100")
    expect(notice).toContain("employeeOrgData → division: Finance, costCenter: CC-42")
    expect(notice).toContain("onPremisesExtensionAttributes → extensionAttribute1, extensionAttribute3")
    expect(notice).not.toContain("alpha")
    expect(review.changes.map(change => change.property).sort()).toEqual(Object.keys(expected).sort())
    expect(review.approvals).toEqual(["directory-item"])
  })

  it("needs User.ReadUpdate.All and names it when missing", async () => {
    const [step] = await plan(graph().io)
    expect(directoryPermissions(step!)).toEqual(["User.ReadUpdate.All"])
    const contract = restoreMatrixRow("Users")!.directoryRestore!
    expect(contract.actions).toContain("profile")
    expect(contract.contracts!.find(row => row.action === "profile")).toEqual({
      action: "profile", method: "PATCH", path: "users/{id}", delegated: ["User.ReadUpdate.All"], application: ["User.ReadUpdate.All"],
      documentation: "https://learn.microsoft.com/en-us/graph/api/user-update?view=graph-rest-1.0", blocker: BLOCKER,
    })
    const { io } = graph(liveUser(), "User.Read.All")
    expect((await io.review(step!, liveUser())).blocker).toContain("User.ReadUpdate.All")
  })
})

describe("admission of the profile step", () => {
  it("is blocked without lab evidence with the exact blocker and never reaches Graph", async () => {
    expect(restoreMatrixRow("Users")!.directoryRestore!.evidence).not.toHaveProperty("profile")
    const { io, fetcher } = graph()
    const [step] = await plan(io)
    fetcher.mockClear()
    expect(directoryAdmission(step!)).toBe(BLOCKER)
    await expect(io.write(step!, step!.desired, target, vi.fn(), run(step!))).rejects.toThrow(BLOCKER)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it("is admitted with injected evidence and sends exactly the allowed fields in one PATCH", async () => withEvidence(async () => {
    const { io, requests } = graph()
    const [step] = await plan(io)
    expect(directoryAdmission(step!)).toBeUndefined()
    const reviewed = await io.review(step!, liveUser())
    expect(reviewed.blocker).toBeUndefined()
    const active = run(step!)
    for (const kind of reviewed.approvals) approveDirectory(step!, active, kind)
    await expect(io.write(step!, step!.desired, target, vi.fn(), active)).resolves.toEqual({ id: target })
    const writes = requests.filter(request => request.method !== "GET")
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({ method: "PATCH", path: `users/${target}` })
    expect(JSON.parse(writes[0]!.body!)).toEqual(expected)
  }))

  it("still refuses a body with a property outside the profile subset", async () => withEvidence(async () => {
    const { io, requests } = graph()
    const [planned] = await plan(io)
    const step = { ...planned!, desired: { ...planned!.desired, mail: "other@contoso.com" } }
    const active = run(step)
    for (const kind of (await io.review(step, liveUser())).approvals) approveDirectory(step, active, kind)
    await expect(io.write(step, step.desired, target, vi.fn(), active)).rejects.toThrow("Unsupported profile property")
    expect(requests.filter(request => request.method !== "GET")).toEqual([])
  }))
})
