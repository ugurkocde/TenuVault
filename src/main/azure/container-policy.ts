import { discoverAzureResources } from "../../shared/azure-discovery"
import type { ArmCaller } from "./arm"

/** Where a storage account is in Azure. */
export interface AccountLocation { subscriptionId: string; resourceGroupName: string }

/**
 * How many days the time policy of a whole blob container protects a blob after its creation. "elsewhere" when
 * the account may be at another location: Azure answers for a moved one with 404, or with 403 where the admin
 * has no role. Undefined when Azure did not say.
 * Azure answers for a container without a policy with the state "Deleted" and 0 days.
 */
async function policyDaysAt(arm: ArmCaller, location: AccountLocation, account: string, container: string, signal?: AbortSignal): Promise<number | "elsewhere" | undefined> {
  const [subscription, group, name] = [location.subscriptionId, location.resourceGroupName, account].map(encodeURIComponent)
  const response = await arm({
    method: "GET",
    path: `/subscriptions/${subscription}/resourceGroups/${group}/providers/Microsoft.Storage/storageAccounts/${name}/blobServices/default/containers/${encodeURIComponent(container)}/immutabilityPolicies/default?api-version=2023-05-01`,
    signal,
  })
  if (response.status === 404 || response.status === 403) return "elsewhere"
  if (response.status !== 200) return undefined
  const { immutabilityPeriodSinceCreationInDays: days, state } = (response.body as { properties?: { immutabilityPeriodSinceCreationInDays?: unknown; state?: unknown } } | null)?.properties ?? {}
  return (state === "Locked" || state === "Unlocked") && typeof days === "number" && Number.isSafeInteger(days) && days > 0 ? days : undefined
}

/** Finds a storage account by its name, which is unique in Azure. */
export async function findStorageAccount(fetchImpl: typeof fetch, token: string, account: string): Promise<AccountLocation | undefined> {
  const found = (await discoverAzureResources(fetchImpl, token))?.storageAccounts.find(({ name }) => name.toLowerCase() === account.toLowerCase())
  return found?.resourceGroup ? { subscriptionId: found.subscriptionId, resourceGroupName: found.resourceGroup } : undefined
}

const SEARCH_AGAIN_AFTER_MS = 10 * 60_000

/** Reads the length of container policies. An account that moved, or that a profile only knows by name, is looked up once. */
export class ContainerPolicies {
  private readonly found = new Map<string, AccountLocation>()
  /** When a search last did not help, so that not every backup of a cleanup repeats it. */
  private readonly failed = new Map<string, number>()

  constructor(private readonly now: () => number = Date.now) {}

  async days(request: {
    arm: ArmCaller
    /** Who asks. What one admin cannot read, another one may. */
    identity: string
    account: string
    container: string
    /** The location in the tenant's profile. */
    saved?: AccountLocation
    find: () => Promise<AccountLocation | undefined>
    signal?: AbortSignal
  }): Promise<number | undefined> {
    const { arm, identity, account, container, find, signal } = request
    const known = this.found.get(account) ?? request.saved
    const days = known ? await policyDaysAt(arm, known, account, container, signal) : "elsewhere"
    if (days !== "elsewhere") return days
    const search = JSON.stringify([identity, account, container])
    if (this.now() - (this.failed.get(search) ?? -Infinity) < SEARCH_AGAIN_AFTER_MS) return undefined
    const location = await find()
    const moved = location && !(known && location.subscriptionId.toLowerCase() === known.subscriptionId.toLowerCase() && location.resourceGroupName.toLowerCase() === known.resourceGroupName.toLowerCase())
    // The account is there, whatever Azure says about this one container.
    if (moved) this.found.set(account, location)
    const again = moved ? await policyDaysAt(arm, location, account, container, signal) : "elsewhere"
    if (again !== "elsewhere") return again
    this.failed.set(search, this.now())
    return undefined
  }
}
