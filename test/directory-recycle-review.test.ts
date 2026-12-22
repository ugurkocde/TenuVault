vi.hoisted(() => vi.stubGlobal("__TV_LAB_EXPANDED_ENTRA__", true))

import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { approveDirectory } from "../src/main/restore/directory-9a"
import { directory9aIO, directoryAdmission } from "../src/main/restore/directory-9a-io"
import { DirectoryReadDeferredError } from "../src/main/restore/directory-retry"
import { restoreFingerprint, type GuardedRun, type GuardedStep } from "../src/main/restore/guarded-run"
import * as reviewFolders from "../src/shared/intune/directory-review-folders"
import { restoreMatrixRow } from "../src/shared/intune/restore-matrix"
import { typeForFolder, type Item } from "../src/shared/intune/registry"
import { graphNotFound } from "./fixtures/directory-response"

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const actor = { tenantId: uuid(1), userId: uuid(2), clientId: uuid(3), applicationObjectId: uuid(4), servicePrincipalId: uuid(5), recoveryAccountIds: [uuid(6)] }
const token = `header.${Buffer.from(JSON.stringify({ tid: actor.tenantId, oid: actor.userId, appid: actor.clientId, scp: "User.DeleteRestore.All RoleManagement.Read.Directory User.Read.All" })).toString("base64url")}.signature`
const upn = "avery.chen@contoso.com"
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()
const deletedUser = (extra: Item = {}): Item => ({ "@odata.type": "#microsoft.graph.user", id: uuid(10), displayName: "Avery Chen", userPrincipalName: upn, mailNickname: "avery.chen", userType: "Member", accountEnabled: true, deletedDateTime: "2026-12-03T08:00:00Z", ...extra })
const step: GuardedStep = { key: "recycle", folder: "Users", sourceId: uuid(10), targetId: uuid(10), operation: "update", directory: { action: "recycle" }, desired: { restored: true }, properties: ["restored"], requires: [], preview: restoreFingerprint(null) }
const refs = async () => ({ complete: true, principals: [], applications: [], remainingAdministrators: { global: [uuid(100)], privilegedRole: [uuid(101)] } })

interface Graph { deleted?: Item; holder?: Item; assignments?: Item[]; eligibility?: Item[]; roleStatus?: number; restore?: () => Response }
/** A fake Graph with the deleted user in the recycle bin. Every request is recorded. */
function graph(options: Graph = {}) {
  const requests: Array<{ method: string; path: string; query: string; body?: string }> = []
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)), path = url.pathname.replace(/^\/(?:v1\.0|beta)\//, "")
    requests.push({ method: init?.method ?? "GET", path, query: decodeURIComponent(url.search), ...(init?.body ? { body: String(init.body) } : {}) })
    if (init?.method === "POST") return options.restore?.() ?? Response.json({ id: uuid(10) })
    if (path === `directory/deletedItems/${uuid(10)}`) return Response.json(options.deleted ?? deletedUser())
    if (path === `users/${uuid(10)}`) return graphNotFound()
    if (path === "users") return Response.json({ value: options.holder ? [options.holder] : [] })
    if (path.startsWith("roleManagement/directory/")) {
      if (options.roleStatus) return Response.json({ error: { code: "Authorization_RequestDenied", message: "Insufficient privileges." } }, { status: options.roleStatus })
      return Response.json({ value: (path.endsWith("roleAssignments") ? options.assignments : options.eligibility) ?? [] })
    }
    return graphNotFound()
  })
  return { fetcher, requests, io: directory9aIO(token, actor, refs, fetcher) }
}
const review = (options?: Graph) => graph(options).io.review(step)
const run = (target: GuardedStep): GuardedRun => ({ version: 1, id: "run", tenant: actor.tenantId, actor, origin: "restore", source: { path: "backup/source", fingerprint: "native" }, entries: [{ step: target, state: "pending" }], mappings: [] })
/** Removes the recorded recycle evidence in memory only, to prove the step is blocked without it. */
async function withoutEvidence<T>(fn: () => Promise<T>): Promise<T> {
  const evidence = restoreMatrixRow("Users")!.directoryRestore!.evidence!, saved = evidence.recycle
  delete evidence.recycle
  try { return await fn() } finally { if (saved) evidence.recycle = saved }
}
/** Evidence for the other admission tests. It also overrides the recorded date, so a missing record cannot hide a failure. */
async function withEvidence<T>(fn: () => Promise<T>): Promise<T> {
  const type = typeForFolder("Users")!, row = restoreMatrixRow("Users")!, contract = row.directoryRestore!
  const saved = { restore: type.restore, phase: contract.phase, evidence: contract.evidence }
  type.restore = "create"; contract.phase = "enabled"; contract.evidence = { ...contract.evidence, recycle: { date: "test-only", result: "round-trip-matched" } }
  try { return await fn() } finally { type.restore = saved.restore; contract.phase = saved.phase; if (saved.evidence) contract.evidence = saved.evidence; else delete contract.evidence }
}

describe("recycle safety review of a deleted user", () => {
  it("shows the deletion date and the days left in the 30 day window", async () => {
    const result = await review({ deleted: deletedUser({ deletedDateTime: daysAgo(6) }) })
    expect(result.notices).toContain(`Deleted on ${daysAgo(6).slice(0, 10)}. 24 days left in the recycle bin.`)
    expect(result.blocker).toBeUndefined()
  })

  it.each([[daysAgo(31)], [undefined], [null], ["not a date"]])("blocks a user whose deletion date is %s", async (deletedDateTime) => {
    const result = await review({ deleted: deletedUser({ deletedDateTime } as Item) })
    expect(result.blocker).toBe("This user is no longer in the recycle bin. It can only be recreated.")
  })

  it("blocks when the user principal name now belongs to a live user", async () => {
    const { io, requests } = graph({ holder: { id: uuid(50), displayName: "Jordan Lee" } })
    expect((await io.review(step)).blocker).toBe(`The user principal name ${upn} now belongs to Jordan Lee (${uuid(50)}). Resolve it in Entra first.`)
    expect(requests.find(request => request.path === "users")?.query).toBe(`?$filter=userPrincipalName eq '${upn}'&$select=id,displayName`)
  })

  it("does not treat the same object as a conflict, and escapes quotes in the name", async () => {
    expect((await review({ holder: { id: uuid(10), displayName: "Avery Chen" } })).blocker).toBeUndefined()
    const { io, requests } = graph({ deleted: deletedUser({ userPrincipalName: "o'brien@contoso.com" }) })
    await io.review(step)
    expect(requests.find(request => request.path === "users")?.query).toContain("userPrincipalName eq 'o''brien@contoso.com'")
  })

  it.each([[true, "enabled"], [false, "disabled"]])("shows that an account with accountEnabled %s comes back %s", async (accountEnabled, word) => {
    expect((await review({ deleted: deletedUser({ accountEnabled }) })).notices).toContain(`The account comes back ${word}.`)
  })

  it.each([["an active role assignment", { assignments: [{ id: uuid(60) }] }], ["a PIM eligibility", { eligibility: [{ id: uuid(61) }] }]])("blocks a user with %s while privileged restore is off", async (_name, roles) => {
    expect((await review(roles)).blocker).toBe("This user held a directory role. Restore it in Microsoft Entra.")
  })

  it("reads both role collections for this user with the minimal fields", async () => {
    const { io, requests } = graph()
    await io.review(step)
    const reads = requests.filter(request => request.path.startsWith("roleManagement/directory/"))
    expect(reads.map(request => `${request.path}${request.query}`)).toEqual([
      `roleManagement/directory/roleAssignments?$filter=principalId eq '${uuid(10)}'&$select=id`,
      `roleManagement/directory/roleEligibilitySchedules?$filter=principalId eq '${uuid(10)}'&$select=id`,
    ])
  })

  it("fails closed and names RoleManagement.Read.Directory when the role read is refused", async () => {
    expect((await review({ roleStatus: 403 })).blocker).toContain("RoleManagement.Read.Directory")
  })

  it("defers recycle review when the role assignments read fails temporarily", async () => {
    const { io, requests } = graph({ roleStatus: 503 })
    await expect(io.review(step)).rejects.toBeInstanceOf(DirectoryReadDeferredError)
    expect(requests.at(-1)).toMatchObject({ method: "GET", path: "roleManagement/directory/roleAssignments" })
    expect(requests.every(request => request.method === "GET")).toBe(true)
  })

  it("requires a separate write approval in privileged mode only if the user held a role", async () => {
    const flag = vi.spyOn(reviewFolders, "privilegedRestoreEnabled", "get").mockReturnValue(true)
    try {
      expect((await review()).approvals).not.toContain("restored-directory-role")
      expect((await review({ eligibility: [{ id: uuid(61) }] })).approvals).toContain("restored-directory-role")
      const { io, requests } = graph({ assignments: [{ id: uuid(60) }] })
      const target = { ...step, preview: restoreFingerprint(await io.read(step, step.targetId)) }
      const result = await io.review(target)
      expect(result.blocker).toBeUndefined()
      expect(result.approvals).toContain("restored-directory-role")
      const active = run(target)
      for (const kind of result.approvals.filter(kind => kind !== "restored-directory-role")) approveDirectory(target, active, kind)
      await expect(io.write(target, target.desired, target.targetId, vi.fn(), active)).rejects.toThrow("Approve each directory relationship")
      expect(requests.every(request => request.method === "GET")).toBe(true)
      approveDirectory(target, active, "restored-directory-role")
      await expect(io.write(target, target.desired, target.targetId, vi.fn(), active)).resolves.toEqual({ id: uuid(10) })
    } finally { flag.mockRestore() }
  })

  it("adds only the approvals and notices for a clean user, and never writes", async () => {
    const { io, requests } = graph()
    const result = await io.review(step)
    expect(result.blocker).toBeUndefined()
    expect(result.approvals).toEqual(["directory-item", "security-response", "recycle-relationships"])
    expect(result.notices).toHaveLength(3)
    expect(requests.every(request => request.method === "GET")).toBe(true)
  })
})

describe("admission of the recycle step", () => {
  it("is admitted by the recorded lab evidence", () => {
    expect(restoreMatrixRow("Users")!.directoryRestore!.evidence).toHaveProperty("recycle", { date: "2026-12-09", result: "round-trip-matched" })
    expect(directoryAdmission(step)).toBeUndefined()
  })

  it("is blocked without lab evidence and never reaches Graph", async () => withoutEvidence(async () => {
    expect(restoreMatrixRow("Users")!.directoryRestore!.evidence).not.toHaveProperty("recycle")
    expect(directoryAdmission(step)).toBeTruthy()
    const { io, fetcher } = graph()
    await expect(io.write(step, step.desired, step.targetId, vi.fn(), run(step))).rejects.toThrow(directoryAdmission(step)!)
    expect(fetcher).not.toHaveBeenCalled()
  }))

  it("is admitted with injected evidence, shows the new review and sends an empty body", async () => withEvidence(async () => {
    expect(directoryAdmission(step)).toBeUndefined()
    const { io, requests } = graph({ deleted: deletedUser({ deletedDateTime: "2026-12-03T08:00:00Z" }) })
    const target = { ...step, preview: restoreFingerprint(await io.read(step, step.targetId)) }
    const reviewed = await io.review(target)
    expect(reviewed.blocker).toBeUndefined()
    expect(reviewed.notices.some(notice => notice.startsWith("Deleted on 2026-12-03."))).toBe(true)
    expect(reviewed.notices).toContain("The account comes back enabled.")
    const active = run(target)
    for (const kind of reviewed.approvals) approveDirectory(target, active, kind)
    await expect(io.write(target, target.desired, target.targetId, vi.fn(), active)).resolves.toEqual({ id: uuid(10) })
    const writes = requests.filter(request => request.method !== "GET")
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({ method: "POST", path: `directory/deletedItems/${uuid(10)}/restore`, body: "{}" })
  }))

  it("still blocks an admitted step when the user principal name is taken", async () => withEvidence(async () => {
    const { io } = graph({ holder: { id: uuid(50), displayName: "Jordan Lee" } })
    const target = { ...step, preview: restoreFingerprint(await io.read(step, step.targetId)) }
    const active = run(target)
    for (const kind of (await io.review(target)).approvals) approveDirectory(target, active, kind)
    await expect(io.write(target, target.desired, target.targetId, vi.fn(), active)).rejects.toThrow("Jordan Lee")
  }))

  it("surfaces a 400 proxy or UPN conflict from the restore", async () => withEvidence(async () => {
    const restore = () => Response.json({ error: { code: "Request_BadRequest", message: "Another object with the same value for property userPrincipalName already exists." } }, { status: 400 })
    const { io, requests } = graph({ restore })
    const target = { ...step, preview: restoreFingerprint(await io.read(step, step.targetId)) }
    const active = run(target)
    for (const kind of (await io.review(target)).approvals) approveDirectory(target, active, kind)
    await expect(io.write(target, target.desired, target.targetId, vi.fn(), active)).rejects.toThrow("user principal name or an email alias is already in use")
    expect(requests.filter(request => request.method === "POST").map(request => request.body)).toEqual(["{}"])
  }))
})

/** The lab found `directory/deletedItems/microsoft.graph.user/{id}` answers 404 for a user in the recycle bin. Only the untyped path finds it. */
describe("locating a deleted user", () => {
  const untyped = `directory/deletedItems/${uuid(10)}`

  it("reads the recycle bin by the untyped path in every locate, review and write", async () => withEvidence(async () => {
    const { io, requests } = graph()
    const create: GuardedStep = { ...step, operation: "create", directory: { action: "create" }, desired: { displayName: "Avery Chen" }, properties: ["displayName"] }
    delete create.targetId
    await expect(io.read(create)).rejects.toThrow("Restore this object from the recycle bin first.")
    const located = await io.read(step, step.targetId)
    expect(located).toMatchObject({ restored: false, userPrincipalName: upn })
    const target = { ...step, preview: restoreFingerprint(located) }
    expect((await io.review(target)).notices.some(notice => notice.startsWith("Deleted on 2026-12-03."))).toBe(true)
    expect((await io.review(step)).blocker).toBeUndefined()
    const active = run(target)
    for (const kind of (await io.review(target)).approvals) approveDirectory(target, active, kind)
    await io.write(target, target.desired, target.targetId, vi.fn(), active)
    const paths = requests.map(request => request.path)
    expect(paths).toContain(untyped)
    expect(paths.filter(path => path.includes("deletedItems") && !path.endsWith("/restore"))).toSatisfy((list: string[]) => list.every(path => path === untyped))
    expect(paths.some(path => path.includes("microsoft.graph.user"))).toBe(false)
    expect(requests.filter(request => request.method === "POST").map(request => request.path)).toEqual([`${untyped}/restore`])
  }))

  it("has no typed deleted user path anywhere in the app code", () => {
    const root = join(__dirname, "..", "src")
    const files = (readdirSync(root, { recursive: true }) as string[]).filter(name => /\.(ts|tsx)$/.test(name))
    expect(files.length).toBeGreaterThan(100)
    const typed = files.filter(name => /deletedItems\/microsoft\.graph\.user/.test(readFileSync(join(root, name), "utf8")))
    expect(typed).toEqual([])
  })
})
