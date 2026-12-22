import { discoverAzureResources } from "../../shared/azure-discovery"
import type { ArmCaller } from "./arm"

/** Where a storage account is in Azure. */
export interface AccountLocation { subscriptionId: string; resourceGroupName: string }

/**
 * How many days the time policy of a whole blob container protects a blob after its creation. "missing" when
 * the account is not at this location, undefined when Azure did not say, for example without the Reader role.
 * Azure answers for a container without a policy with the state "Deleted" and 0 days.
 */
async function policyDaysAt(arm: ArmCaller, location: AccountLocation, account: string, container: string, signal?: AbortSignal): Promise<number | "missing" | undefined> {
  const [subscription, group, name] = [location.subscriptionId, location.resourceGroupName, account].map(encodeURIComponent)
  const response = await arm({
    method: "GET",
    path: `/subscriptions/${subscription}/resourceGroups/${group}/providers/Microsoft.Storage/storageAccounts/${name}/blobServices/default/containers/${encodeURIComponent(container)}/immutabilityPolicies/default?api-version=2023-05-01`,
    signal,
  })
  if (response.status === 404) return "missing"
  if (response.status !== 200) return undefined
  const { immutabilityPeriodSinceCreationInDays: days, state } = (response.body as { properties?: { immutabilityPeriodSinceCreationInDays?: unknown; state?: unknown } } | null)?.properties ?? {}
  return (state === "Locked" || state === "Unlocked") && typeof days === "number" && Number.isSafeInteger(days) && days > 0 ? days : undefined
}

/** Finds a storage account by its name, which is unique in Azure. */
export async function findStorageAccount(fetchImpl: typeof fetch, token: string, account: string): Promise<AccountLocation | undefined> {
  const found = (await discoverAzureResources(fetchImpl, token))?.storageAccounts.find(({ name }) => name.toLowerCase() === account.toLowerCase())
  return found?.resourceGroup ? { subscriptionId: found.subscriptionId, resourceGroupName: found.resourceGroup } : undefined
}

/** Reads the length of container policies. An account that moved, or that a profile only knows by name, is looked up once. */
export class ContainerPolicies {
  private readonly found = new Map<string, AccountLocation>()

  async days(request: {
    arm: ArmCaller
    account: string
    container: string
    /** The location in the tenant's profile. */
    saved?: AccountLocation
    find: () => Promise<AccountLocation | undefined>
    signal?: AbortSignal
  }): Promise<number | undefined> {
    const { arm, account, container, find, signal } = request
    const known = this.found.get(account) ?? request.saved
    const days = known ? await policyDaysAt(arm, known, account, container, signal) : "missing"
    if (days !== "missing") return days
    this.found.delete(account)
    const location = await find()
    if (!location) return undefined
    const again = await policyDaysAt(arm, location, account, container, signal)
    if (again === "missing") return undefined
    this.found.set(account, location)
    return again
  }
}
