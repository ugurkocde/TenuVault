import { describe, expect, it, vi } from "vitest"
import { ContainerPolicies, findStorageAccount } from "../src/main/azure/container-policy"
import type { ArmCaller } from "../src/main/azure/arm"

const id = "22222222-2222-4222-8222-222222222222"
const saved = { subscriptionId: id, resourceGroupName: "rg-tenuvault (test)" }, moved = { subscriptionId: id, resourceGroupName: "rg-new" }
const reply = (status: number, properties?: unknown) => ({ status, body: properties === undefined ? null : { properties }, retryAfterSeconds: null })
const answer = (status: number, properties?: unknown) => vi.fn<ArmCaller>(async () => reply(status, properties))
const ask = (arm: ArmCaller, more: Partial<Parameters<ContainerPolicies["days"]>[0]> = {}, policies = new ContainerPolicies()) =>
  policies.days({ arm, account: "contoso", container: "intune-backups", saved, find: async () => undefined, ...more })

describe("the length of a container's time policy", () => {
  it("is read at the saved location", async () => {
    const arm = answer(200, { immutabilityPeriodSinceCreationInDays: 45, state: "Locked" }), find = vi.fn(async () => moved)
    expect(await ask(arm, { find })).toBe(45)
    expect(arm.mock.calls[0]![0]).toMatchObject({
      method: "GET",
      path: `/subscriptions/${id}/resourceGroups/rg-tenuvault%20(test)/providers/Microsoft.Storage/storageAccounts/contoso/blobServices/default/containers/intune-backups/immutabilityPolicies/default?api-version=2023-05-01`,
    })
    expect(await ask(answer(200, { immutabilityPeriodSinceCreationInDays: 1, state: "Unlocked" }))).toBe(1)
    expect(find).not.toHaveBeenCalled()
  })

  it.each([
    ["a container without a policy, as Azure answered on 2026-12-22", answer(200, { immutabilityPeriodSinceCreationInDays: 0, state: "Deleted" })],
    ["a removed policy", answer(200, { immutabilityPeriodSinceCreationInDays: 30, state: "Deleted" })],
    ["an answer without days", answer(200, { state: "Locked" })],
    ["a missing role", answer(403)],
    ["an empty answer", answer(200)],
  ])("is unknown after %s, without a search for the account", async (_name, arm) => {
    const find = vi.fn(async () => moved)
    expect(await ask(arm, { find })).toBeUndefined()
    expect(find).not.toHaveBeenCalled()
  })

  it.each([["moved to another resource group", saved], ["is only known by name", undefined]])("is found once when the account %s", async (_name, location) => {
    const arm = vi.fn<ArmCaller>(async ({ path }) => path.includes("/rg-new/") ? reply(200, { immutabilityPeriodSinceCreationInDays: 45, state: "Locked" }) : reply(404))
    const find = vi.fn(async () => moved), policies = new ContainerPolicies()
    expect(await ask(arm, { find, saved: location }, policies)).toBe(45)
    expect(await ask(arm, { find, saved: location, container: "intune-backups-large" }, policies)).toBe(45)
    expect(find).toHaveBeenCalledTimes(1)
  })

  it("is unknown when the account cannot be found, and is searched again next time", async () => {
    const find = vi.fn(async () => undefined), policies = new ContainerPolicies()
    expect(await ask(answer(404), { find }, policies)).toBeUndefined()
    expect(await ask(answer(404), { find }, policies)).toBeUndefined()
    expect(find).toHaveBeenCalledTimes(2)
  })
})

it("finds the location of an account that a profile only knows by name", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async (url) => Response.json(String(url).includes("/storageAccounts")
    ? { value: [{ id: `/subscriptions/${id}/resourceGroups/rg-other/providers/Microsoft.Storage/storageAccounts/other`, name: "other" }, { id: `/subscriptions/${id}/resourceGroups/rg-backup/providers/Microsoft.Storage/storageAccounts/contoso`, name: "contoso" }] }
    : { value: [{ subscriptionId: id, displayName: "Contoso" }] }))
  expect(await findStorageAccount(fetchImpl, "token", "contoso")).toEqual({ subscriptionId: id, resourceGroupName: "rg-backup" })
  expect(await findStorageAccount(fetchImpl, "token", "missing")).toBeUndefined()
  expect(await findStorageAccount(vi.fn<typeof fetch>(async () => new Response(null, { status: 403 })), "token", "contoso")).toBeUndefined()
})
