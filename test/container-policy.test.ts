import { expect, it, vi } from "vitest"
import { containerPolicyDays, findStorageAccount } from "../src/main/azure/container-policy"
import type { ArmCaller } from "../src/main/azure/arm"

const account = { subscriptionId: "22222222-2222-4222-8222-222222222222", resourceGroupName: "rg-tenuvault (test)", storageAccountName: "contoso" }
const answer = (status: number, properties?: unknown) => vi.fn<ArmCaller>(async () => ({ status, body: properties === undefined ? null : { properties }, retryAfterSeconds: null }))

it("reads the days of a container's time policy", async () => {
  const arm = answer(200, { immutabilityPeriodSinceCreationInDays: 45, state: "Locked" })
  expect(await containerPolicyDays(arm, account, "intune-backups")).toBe(45)
  expect(arm.mock.calls[0]![0]).toMatchObject({
    method: "GET",
    path: "/subscriptions/22222222-2222-4222-8222-222222222222/resourceGroups/rg-tenuvault%20(test)/providers/Microsoft.Storage/storageAccounts/contoso/blobServices/default/containers/intune-backups/immutabilityPolicies/default?api-version=2023-05-01",
  })
  expect(await containerPolicyDays(answer(200, { immutabilityPeriodSinceCreationInDays: 1, state: "Unlocked" }), account, "intune-backups")).toBe(1)
})

it.each([
  ["a container without a policy, as Azure answered on 2026-12-22", answer(200, { immutabilityPeriodSinceCreationInDays: 0, state: "Deleted" })],
  ["a removed policy", answer(200, { immutabilityPeriodSinceCreationInDays: 30, state: "Deleted" })],
  ["an answer without days", answer(200, { state: "Locked" })],
  ["a missing role", answer(403)],
  ["an empty answer", answer(200)],
])("does not know the days after %s", async (_name, arm) => {
  expect(await containerPolicyDays(arm, account, "intune-backups")).toBeUndefined()
})

it("finds the location of an account that a profile only knows by name", async () => {
  const id = account.subscriptionId
  const fetchImpl = vi.fn<typeof fetch>(async (url) => Response.json(String(url).includes("/storageAccounts")
    ? { value: [{ id: `/subscriptions/${id}/resourceGroups/rg-other/providers/Microsoft.Storage/storageAccounts/other`, name: "other" }, { id: `/subscriptions/${id}/resourceGroups/rg-backup/providers/Microsoft.Storage/storageAccounts/contoso`, name: "contoso" }] }
    : { value: [{ subscriptionId: id, displayName: "Contoso" }] }))
  expect(await findStorageAccount(fetchImpl, "token", "contoso")).toEqual({ subscriptionId: id, resourceGroupName: "rg-backup" })
  expect(await findStorageAccount(fetchImpl, "token", "missing")).toBeUndefined()
  expect(await findStorageAccount(vi.fn<typeof fetch>(async () => new Response(null, { status: 403 })), "token", "contoso")).toBeUndefined()
})
