import { expect, it, vi } from "vitest"
import { memoryStore } from "./helpers"
import { configurationPayload } from "../src/main/restore/entra-configuration"
import { directoryMappingKey } from "../src/main/restore/directory-object-state"
import { setObjectIdMapStore } from "../src/main/restore/object-id-map"
import { GuardedRunJournal } from "../src/main/restore/guarded-run"
import { RecoveryAccounts } from "../src/main/restore/safety-resolvers"
import { IdentityRestoreService } from "../src/main/restore/service"
import { restoreMatrixRow } from "../src/shared/intune/restore-matrix"
import type { Item } from "../src/shared/intune/registry"

vi.hoisted(() => vi.stubGlobal("__TV_LAB_EXPANDED_ENTRA__", true))

const guid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`
const [tenant, clientId, userId, id, a, b, old] = [guid(1), guid(2), guid(3), guid(4), guid(5), guid(6), guid(7)] as const
const mdm = "MdmEnrollmentPolicies", mam = "MamEnrollmentPolicies"
const selected = (ids: string[]) => ({ appliesTo: "selected", includedGroups: ids })
function world(folder = mdm, scope = "selected", app = false) {
  const store = memoryStore()
  store.set(directoryMappingKey(tenant, "Groups", old), b)
  setObjectIdMapStore(store)
  const base = `https://graph.microsoft.com/beta/${restoreMatrixRow(folder)!.readPath}/${id}`
  const policy: Item = { id, appliesTo: scope, discoveryUrl: "original", displayName: "Example", isValid: true }
  const groups = new Set(scope === "selected" ? [a] : [])
  const writes: unknown[] = []
  const flags = { missing: false, unreadable: false, refuseDelete: false, duplicate: false, disjoint: false, lost: false }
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
    if (method === "PATCH") Object.assign(policy, body)
    if (method === "POST") {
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
  const permission = "Policy.ReadWrite.MobilityManagement"
  const token = `h.${Buffer.from(JSON.stringify({ tid: tenant, oid: userId, appid: clientId, ...app ? { roles: [permission] } : { scp: permission } })).toString("base64url")}.s`
  const service = new IdentityRestoreService(new GuardedRunJournal(store), new RecoveryAccounts(store), async () => ({ token, tenantId: tenant, userId, clientId }), fetcher)
  async function restore(snapshot: Item, allowRemoval = true) {
    const request = { path: `backup/${folder}/Policy.json`, snapshot: { id, ...snapshot }, origin: "restore" as const }
    const run = await service.prepare(tenant, request, "update", undefined, allowRemoval)
    const review = await service.review(tenant, run.id)
    await service.confirm(tenant, run.id, review.fingerprint)
    const result = await service.restore(tenant, { ...request, runId: run.id })
    return { ...result, warnings: review.warnings }
  }
  return { flags, restore, writes, fetcher, service }
}

it.each([mdm, mam])("%s separates scalar and scope changes and reviews widening", async folder => {
  const { restore, writes } = world(folder, "none")
  const properties = { complianceUrl: "https://example.test", ...(folder === mdm && { isMdmEnrollmentDuringRegistrationDisabled: true }) }
  expect(await restore({ ...properties, discoveryUrl: "original", appliesTo: "all", includedGroups: [] })).toMatchObject({ success: true, warnings: [expect.stringContaining("more users")] })
  expect(writes).toEqual([["PATCH", "", properties], ["PATCH", "", { appliesTo: "all" }]])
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
it.each(["missing", "unreadable", "disjoint"] as const)("blocks %s before the property update", async flag => {
  const { restore, flags, writes } = world()
  flags[flag] = true
  await expect(restore({ ...selected([b]), discoveryUrl: "changed" })).rejects.toThrow(/does not exist|verified|temporarily let more users/)
  expect(writes).toEqual([])
})
it("refuses unsupported and incomplete targets, unknown groups, and all to selected", async () => {
  const { restore, writes } = world(mam, "all")
  for (const snapshot of [selected([]), { appliesTo: "selected" }, selected([b]), selected([guid(9)]), { ...selected([b]), isMdmEnrollmentDuringRegistrationDisabled: true }]) await expect(restore(snapshot)).rejects.toThrow()
  expect(() => configurationPayload(mdm, "create", selected([a]))).toThrow("existing, valid enrollment policy")
  expect(writes).toEqual([])
})
it("rejects app-only before any read", async () => {
  const { restore, fetcher } = world(mdm, "none", true)
  await expect(restore(selected([b]))).rejects.toThrow("signed-in admin")
  expect(fetcher).not.toHaveBeenCalled()
})
