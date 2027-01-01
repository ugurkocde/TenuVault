import { expect, it, vi } from "vitest"
import { memoryStore } from "./helpers"
import { documentLanguage, nativeText } from "../src/main/language"
import { configurationPayload } from "../src/main/restore/entra-configuration"
import { directoryMappingKey } from "../src/main/restore/directory-object-state"
import { setObjectIdMapStore } from "../src/main/restore/object-id-map"
import { GuardedRunJournal } from "../src/main/restore/guarded-run"
import { RecoveryAccounts } from "../src/main/restore/safety-resolvers"
import { IdentityRestoreService } from "../src/main/restore/service"
import { restoreMatrixRow } from "../src/shared/intune/restore-matrix"
import type { Item } from "../src/shared/intune/registry"

const guid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`
const [tenant, clientId, userId, id, a, b, old] = [guid(1), guid(2), guid(3), guid(4), guid(5), guid(6), guid(7)] as const
const mdm = "MdmEnrollmentPolicies", mam = "MamEnrollmentPolicies"
const selected = (ids: string[]) => ({ appliesTo: "selected", includedGroups: ids })
function world(folder = mdm, scope = "selected", app = false, permission = "Policy.ReadWrite.MobilityManagement") {
  const store = memoryStore()
  store.set(directoryMappingKey(tenant, "Groups", old), b)
  setObjectIdMapStore(store)
  const base = `https://graph.microsoft.com/beta/${restoreMatrixRow(folder)!.readPath}/${id}`
  const policy: Item = { id, appliesTo: scope, discoveryUrl: "original", displayName: "Example", isValid: true }
  const groups = new Set(scope === "selected" ? [a] : [])
  const writes: unknown[] = []
  const flags = { missing: false, unreadable: false, losePause: false, offlineAfterPause: false, refuseAdd: false, refuseDelete: false, duplicate: false, disjoint: false, lost: false, unansweredAdd: false, offlineOnGroup: "" }
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const method = init!.method!, body = init?.body && JSON.parse(String(init.body))
    if (url === "https://graph.microsoft.com/beta/directoryObjects/getByIds") {
      if (flags.unreadable) return new Response(null, { status: 403 })
      return Response.json({ value: body.ids.filter((key: string) => [a, b].includes(key)).map((id: string) => ({ id, "@odata.type": "#microsoft.graph.group" })) })
    }
    if (method === "GET") {
      if (url === base) return flags.missing ? new Response(null, { status: 404 }) : Response.json({ value: policy })
      if (url === base + "/includedGroups") return Response.json({ value: [...groups].map(id => ({ id })) })
      if (String(url).includes("/transitiveMembers?")) return Response.json({ value: flags.disjoint ? [{ id: String(url).includes(a) ? userId : clientId }] : [] })
      throw new Error("Unexpected read")
    }
    writes.push([method, String(url).slice(base.length), body])
    policy["@odata.etag"] = String(writes.length)
    if (method === "PATCH") {
      Object.assign(policy, body)
      if (flags.offlineAfterPause) { flags.unreadable = true; throw new Error("Offline") }
      if (flags.losePause) throw new Error("Response lost")
    }
    if (method === "POST") {
      if (flags.refuseAdd) return new Response(null, { status: 403 })
      if (flags.offlineOnGroup === body["@odata.id"].split("/").at(-1)) { flags.unreadable = true; throw new Error("Offline") }
      if (flags.unansweredAdd) return new Response(null, { status: 503 })
      policy.appliesTo = "selected"; groups.add(body["@odata.id"].split("/").at(-1))
      if (flags.duplicate) return new Response(null, { status: 400 })
      if (flags.lost) throw new Error("Answer lost")
    }
    if (method === "DELETE") {
      if (flags.refuseDelete) return new Response(null, { status: 403 })
      groups.delete(a)
    }
    return new Response(null, { status: 204 })
  })
  const token = `h.${Buffer.from(JSON.stringify({ tid: tenant, oid: userId, appid: clientId, ...app ? { roles: [permission] } : { scp: permission } })).toString("base64url")}.s`
  const journal = new GuardedRunJournal(store)
  const service = new IdentityRestoreService(journal, new RecoveryAccounts(store), async () => ({ token, tenantId: tenant, userId, clientId }), fetcher)
  async function restore(snapshot: Item, allowRemoval = true, confirm = true) {
    const request = { path: `backup/${folder}/Policy.json`, snapshot: { id, ...snapshot }, origin: "restore" as const }
    const run = await service.prepare(tenant, request, "update", undefined, allowRemoval)
    const review = await service.review(tenant, run.id)
    if (confirm) await service.confirm(tenant, run.id, review.fingerprint)
    const result = await service.restore(tenant, { ...request, runId: run.id })
    return { ...result, resultWarnings: result.warnings, changes: review.changes, warnings: review.warnings }
  }
  return { flags, restore, writes, fetcher, service, journal, policy, groups }
}

it.each([mdm, mam])("%s reports skipped settings in review and results without sending them", async folder => {
  const { restore, writes } = world(folder, "none")
  const properties = { complianceUrl: "saved", discoveryUrl: "changed", termsOfUseUrl: "backup", ...(folder === mdm && { isMdmEnrollmentDuringRegistrationDisabled: true }) }
  const result = await restore({ ...properties, appliesTo: "all", includedGroups: [] })
  expect(result.success).toBe(true)
  expect(result.changes.map(change => change.property)).toEqual(["appliesTo"])
  const notices = [expect.stringContaining("current URLs"), ...(folder === mdm ? [expect.stringContaining("current setting")] : [])]
  expect(result.warnings).toEqual([...notices, expect.stringContaining("more users")])
  expect(result.resultWarnings).toEqual(notices)
  expect(writes).toEqual([["PATCH", "", { appliesTo: "all" }]])
})
it("requires confirmation before widening and leaves identical settings out of the review", async () => {
  const { restore, writes } = world(mdm, "none")
  const result = await restore({ ...selected([a]), discoveryUrl: "original" }, false, false)
  expect(result.warnings).toEqual([expect.stringContaining("more users")])
  expect(result.error).toContain("Confirm this configuration")
  expect(writes).toEqual([])
})
it.each([mdm, mam])("%s checks every group before pausing and adds groups only after None", async folder => {
  const { restore, writes } = world(folder, "all")
  await expect(restore(selected([a, guid(9)]))).rejects.toThrow("could not be verified")
  expect(writes).toEqual([])
  const result = await restore(selected([b, a]))
  expect(result.success).toBe(true)
  expect(result.warnings).toContainEqual(expect.stringMatching(/no new device.*no additional users/))
  expect(result.warnings?.join(" ")).not.toContain("more users")
  expect(writes).toEqual([["PATCH", "", { appliesTo: "none" }], ...[a, b].map(group => ["POST", "/includedGroups/$ref", { "@odata.id": "https://graph.microsoft.com/beta/groups/" + group }])])
})
it("reports enrollment is off after the first group is refused and retries from None", async () => {
  const { restore, writes, flags } = world(mdm, "all")
  flags.refuseAdd = true
  const result = await restore(selected([b]))
  expect(result.partial).toBe(true)
  expect(result.error).toMatch(/Automatic enrollment is now off.*Preview.*confirm/)
  flags.refuseAdd = false
  expect((await restore(selected([b]))).success).toBe(true)
  expect(writes).toEqual([["PATCH", "", { appliesTo: "none" }], ...Array(2).fill(["POST", "/includedGroups/$ref", { "@odata.id": "https://graph.microsoft.com/beta/groups/" + b }])])
})
it("reports enrollment still off when the retry from None gets no answer", async () => {
  const { restore, writes, flags, journal } = world(mdm, "all")
  flags.refuseAdd = true
  expect((await restore(selected([b]))).error).toContain("Automatic enrollment is now off")
  flags.refuseAdd = false
  flags.unansweredAdd = true
  const result = await restore(selected([b]))
  expect(result.error).toMatch(/1 of 1.*Automatic enrollment is currently off.*unconfirmed.*Entra/)
  expect(journal.load(tenant, result.guardedRunId!)!.entries[0]).toMatchObject({ state: "uncertain", reason: result.error })
  expect(writes).toHaveLength(3)
})
it("keeps the warning when Graph refuses the first group on a retry from None", async () => {
  const { restore, writes, flags } = world(mdm, "none")
  flags.refuseAdd = true
  expect((await restore(selected([b]))).error).toMatch(/1 of 1.*403.*\nAutomatic enrollment is now off.*Preview/)
  expect(writes).toHaveLength(1)
})
it("reports the observed pause without settling or replaying an unanswered group add", async () => {
  const { restore, writes, flags, service, journal, policy } = world(mdm, "all")
  flags.unansweredAdd = true
  const result = await restore(selected([b]))
  const runId = result.guardedRunId!
  const saved = () => journal.load(tenant, runId)!.entries[0]!
  expect(result.partial).toBe(true)
  expect(result.error).toMatch(/2 of 2.*Automatic enrollment is currently off.*unconfirmed.*scope.*groups.*Entra/)
  expect(saved()).toMatchObject({ state: "uncertain", reason: result.error, sent: selected([b]) })
  const legacy = journal.load(tenant, runId)!
  legacy.entries[0]!.reason = "Waiting for confirmation from Microsoft Graph."
  journal.save(legacy)
  await service.reconcile(tenant, runId)
  expect(saved()).toMatchObject({ state: "uncertain", reason: result.error })
  expect((await restore(selected([b]))).error).toMatch(/earlier restore.*may be off.*read back the saved outcome/)
  flags.unreadable = true
  await service.reconcile(tenant, runId)
  expect(saved().reason).toMatch(/2 of 2.*may still be off/)
  expect(saved().reason).not.toContain("currently off")
  flags.unreadable = false
  policy.appliesTo = "all"
  await service.reconcile(tenant, runId)
  expect(saved().state).toBe("uncertain")
  expect(saved().reason).not.toMatch(/is currently off|may still be off/)
  expect(saved().reason).toMatch(/2 of 2.*unconfirmed.*scope.*groups.*Entra/)
  policy.appliesTo = "none"
  await service.reconcile(tenant, runId)
  expect(saved().reason).toBe(result.error)
  expect(writes).toEqual([["PATCH", "", { appliesTo: "none" }], ["POST", "/includedGroups/$ref", { "@odata.id": "https://graph.microsoft.com/beta/groups/" + b }]])
})
it("settles only the exact pending group set, then requires a new preview for the remaining groups", async () => {
  const { restore, writes, flags, service, journal, policy, groups } = world(mam, "all")
  flags.unansweredAdd = true
  const result = await restore(selected([b, a]))
  const runId = result.guardedRunId!
  const saved = () => journal.load(tenant, runId)!.entries[0]!
  expect(result.error).toContain(`2 of 3 (Add group ${a}), 1 completed`)
  policy.appliesTo = "selected"
  groups.add(b)
  await service.reconcile(tenant, runId)
  expect(saved()).toMatchObject({ state: "uncertain", sent: selected([a]), reason: expect.stringContaining("unconfirmed") })
  groups.delete(b)
  groups.add(a)
  await service.reconcile(tenant, runId)
  expect(saved()).toMatchObject({ state: "failed", reason: expect.stringContaining("Preview again to finish") })
  expect(writes).toHaveLength(2)
  flags.unansweredAdd = false
  expect(await restore(selected([b, a]))).toMatchObject({ success: true })
  expect(writes).toHaveLength(3)
  expect(writes.at(-1)).toEqual(["POST", "/includedGroups/$ref", { "@odata.id": "https://graph.microsoft.com/beta/groups/" + b }])
})
it.each([mdm, mam])("%s preserves the risk of a lost pause across a failed read without resending the pause", async folder => {
  const { restore, flags, writes, service, journal } = world(folder, "all")
  flags.offlineAfterPause = true
  const result = await restore(selected([a]))
  const runId = result.guardedRunId!
  expect(result).toMatchObject({ success: false, partial: true, error: expect.stringMatching(/1 of 2.*may be off.*did not confirm the pause/) })
  expect(journal.load(tenant, runId)!.entries[0]).toMatchObject({ state: "uncertain", reason: result.error })
  flags.unreadable = false
  await service.reconcile(tenant, runId)
  expect(journal.load(tenant, runId)!.entries[0]).toMatchObject({ state: "failed", reason: expect.stringContaining("Automatic enrollment is now off") })
  expect(writes).toEqual([["PATCH", "", { appliesTo: "none" }]])
})
it.each(["all", "none"])("verifies a group add after a lost response when starting from %s", async scope => {
  const { restore, writes, flags } = world(mam, scope)
  flags.lost = true
  expect(await restore(selected([b]))).toMatchObject({ success: true, error: undefined })
  expect(writes).toHaveLength(scope === "all" ? 2 : 1)
})
it.each(["all", "none"])("avoids guessing the current scope when read-back is unavailable after starting from %s", async scope => {
  const { restore, flags, journal } = world(mam, scope)
  flags.offlineOnGroup = b
  const result = await restore(selected([b]))
  expect(result.error).toMatch(/Automatic enrollment was off.*unconfirmed.*Entra/)
  expect(journal.load(tenant, result.guardedRunId!)!.entries[0]).toMatchObject({ state: "uncertain", reason: result.error })
  const german = await documentLanguage("de")
  const translated = german(() => nativeText(result.error!))
  expect(translated).toContain(b)
  expect(translated).not.toMatch(/Enrollment change|Add group|was off|unconfirmed/)
})
it("does not claim enrollment is still off when a later group change gets no answer", async () => {
  const { restore, flags, writes, groups } = world(mam, "all")
  flags.offlineOnGroup = b
  const result = await restore(selected([a, b]))
  expect(result.error).toMatch(/3 of 3.*2 completed.*group change is unconfirmed/)
  expect(result.error).not.toContain("off")
  expect([...groups]).toEqual([a])
  expect(writes).toHaveLength(3)
})
it("verifies a lost pause response before telling the admin to continue", async () => {
  const { restore, writes, flags } = world(mam, "all")
  flags.losePause = true
  const result = await restore(selected([a]))
  expect(result.partial).toBe(true)
  expect(result.error).toContain("Automatic enrollment is now off")
  expect(writes).toEqual([["PATCH", "", { appliesTo: "none" }]])
  expect((await restore(selected([a]))).success).toBe(true)
  expect(writes).toHaveLength(2)
})
it("explains how to grant the manual restore permission before any read", async () => {
  const { restore, fetcher } = world(mdm, "none", false, "Policy.Read.All")
  await expect(restore(selected([b]))).rejects.toThrow(/Policy.ReadWrite.MobilityManagement.*app registration.*admin consent/)
  expect(fetcher).not.toHaveBeenCalled()
})
it("verifies mappings, adds before removal, reports partial progress and retries only the live difference", async () => {
  const { restore, writes, flags } = world()
  flags.refuseDelete = true
  const result = await restore(selected([old]))
  expect(result).toMatchObject({ partial: true, warnings: [expect.stringContaining("more users"), expect.stringContaining("no longer enroll")] })
  expect(result.error).toContain(`2 of 2 (Remove group ${a}), 1 completed`)
  flags.refuseDelete = false
  expect((await restore(selected([old]))).success).toBe(true)
  expect((await restore(selected([old]))).success).toBe(true)
  const remove = ["DELETE", `/includedGroups/${a}/$ref`, undefined]
  expect(writes).toEqual([["POST", "/includedGroups/$ref", { "@odata.id": "https://graph.microsoft.com/beta/groups/" + b }], remove, remove])
})
it("requires removal approval before narrowing to none and shows the consequence", async () => {
  const { restore, writes } = world()
  const none = { appliesTo: "none", includedGroups: [] }
  await expect(restore(none, false)).rejects.toThrow("Allow removal")
  expect(await restore(none)).toMatchObject({ success: true, warnings: [expect.stringContaining("no longer enroll")] })
  expect(writes).toEqual([["PATCH", "", { appliesTo: "none" }]])
})
it("accepts a duplicate only after live read-back", async () => {
  const { restore, flags } = world(mam, "none")
  flags.duplicate = true
  expect((await restore(selected([b]))).success).toBe(true)
})
it("reconciles an unanswered intermediate change without replaying it or claiming completion", async () => {
  const { restore, flags, writes, service } = world()
  flags.lost = true
  const result = await restore(selected([b]))
  expect(result.error).toContain("1 of 2")
  await service.reconcile(tenant, result.guardedRunId!)
  expect((await restore(selected([b]))).success).toBe(true)
  expect(writes).toHaveLength(2)
})
it.each(["missing", "unreadable", "disjoint"] as const)("blocks %s before changing scope", async flag => {
  const { restore, flags, writes } = world()
  flags[flag] = true
  await expect(restore({ ...selected([b]), discoveryUrl: "changed" })).rejects.toThrow(/does not exist|verified|temporarily let more users/)
  expect(writes).toEqual([])
})
it("refuses unsupported and incomplete targets, and unknown groups", async () => {
  const { restore, writes } = world(mam, "all")
  for (const snapshot of [selected([]), { appliesTo: "selected" }, selected([guid(9)]), { ...selected([b]), unexpected: true }]) await expect(restore(snapshot)).rejects.toThrow()
  expect(() => configurationPayload(mdm, "create", selected([a]))).toThrow("existing, valid enrollment policy")
  expect(writes).toEqual([])
})
it("rejects app-only before any read", async () => {
  const { restore, fetcher } = world(mdm, "none", true)
  await expect(restore(selected([b]))).rejects.toThrow(/signed-in admin.*App-only/)
  expect(fetcher).not.toHaveBeenCalled()
})
