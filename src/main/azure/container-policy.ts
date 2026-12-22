import { discoverAzureResources } from "../../shared/azure-discovery"
import type { ArmCaller } from "./arm"

export interface StorageAccountLocation { subscriptionId: string; resourceGroupName: string; storageAccountName: string }

/**
 * How many days the time policy of a whole blob container protects a blob after its creation. Undefined when
 * Azure did not say, for example without the Reader role. Azure answers for a container without a policy with
 * the state "Deleted" and 0 days.
 */
export async function containerPolicyDays(arm: ArmCaller, account: StorageAccountLocation, container: string, signal?: AbortSignal): Promise<number | undefined> {
  const [subscription, group, name] = [account.subscriptionId, account.resourceGroupName, account.storageAccountName].map(encodeURIComponent)
  const response = await arm({
    method: "GET",
    path: `/subscriptions/${subscription}/resourceGroups/${group}/providers/Microsoft.Storage/storageAccounts/${name}/blobServices/default/containers/${encodeURIComponent(container)}/immutabilityPolicies/default?api-version=2023-05-01`,
    signal,
  })
  if (response.status !== 200) return undefined
  const { immutabilityPeriodSinceCreationInDays: days, state } = (response.body as { properties?: { immutabilityPeriodSinceCreationInDays?: unknown; state?: unknown } } | null)?.properties ?? {}
  return (state === "Locked" || state === "Unlocked") && typeof days === "number" && Number.isSafeInteger(days) && days > 0 ? days : undefined
}

/** Where a storage account is, for a profile that only has its name. Account names are unique in Azure. */
export async function findStorageAccount(fetchImpl: typeof fetch, token: string, account: string): Promise<Omit<StorageAccountLocation, "storageAccountName"> | undefined> {
  const found = (await discoverAzureResources(fetchImpl, token))?.storageAccounts.find(({ name }) => name.toLowerCase() === account.toLowerCase())
  return found?.resourceGroup ? { subscriptionId: found.subscriptionId, resourceGroupName: found.resourceGroup } : undefined
}
