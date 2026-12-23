import { MODULES, type ModuleId } from "../../shared/services/modules"
import { isPackWriteScope, missingPackScopes, servicePack, type PermissionPack } from "../../shared/services/permission-packs"
import type { PackConsentPlan } from "../../shared/pack-consent"
import { TENUVAULT_CLIENT_ID, type TenantConnection } from "../../shared/tenant-connection"
import type { ModuleSettings } from "../services/settings"
import type { TenantConnections } from "./tenant-connections"

type PackAccount = { tenantId: string; clientId: string; homeAccountId: string }

export interface SilentPackProof extends PackAccount {
  scopes: ReadonlySet<string>
}

interface RestorePackVerificationDeps {
  connections: Pick<TenantConnections, "get" | "addVerifiedGraphScopes">
  accounts: { get: (tenant: string) => PackAccount | null }
  moduleSettings: Pick<ModuleSettings, "get" | "restoreAccessEntries">
  checkLicense: () => Promise<boolean>
  licenseEnabled: () => boolean
  silentPackCheck: (account: PackAccount, pack: PermissionPack) => Promise<SilentPackProof>
}

const RECENT_WINDOW = 10 * 60_000
const restoreServices = new Map(MODULES.map(({ id }) => [`${id}-restore`, id]))

export function buildPackReviewPlan(
  packs: PermissionPack[],
  connection: TenantConnection | null,
  packForService: (service: ModuleId) => PermissionPack | null,
): PackConsentPlan {
  if (connection?.method !== "tenuvaultApp") return { packs }
  const granted = new Set(connection.graphScopes)
  const restore = MODULES.flatMap(({ id, label }) => {
    const pack = packForService(id)
    if (!pack?.scopes.some(isPackWriteScope)) return []
    return [{ service: id, label, pack, granted: missingPackScopes(pack.scopes, granted).length === 0 }]
  })
  return { packs, restore }
}

export function createRestorePackVerification(deps: RestorePackVerificationDeps, now = Date.now) {
  const { connections, accounts, moduleSettings } = deps
  const verifiedAt = new Map<string, { at: number; account: string }>()
  const packForService = (tenant: string, id: ModuleId) => {
    const setting = moduleSettings.get(tenant)[id]
    return setting.enabled ? servicePack(id, "restore", Object.keys(setting.areas).filter(area => setting.areas[area])) : null
  }
  const matchesPack = (tenant: string, id: ModuleId, pack: PermissionPack) =>
    JSON.stringify(packForService(tenant, id)) === JSON.stringify(pack)

  const save = (tenant: string, id: ModuleId, record: TenantConnection, account: string, pack: PermissionPack) => {
    const currentAccount = accounts.get(tenant)
    if (!matchesPack(tenant, id, pack) ||
      currentAccount?.homeAccountId !== account || currentAccount.clientId !== TENUVAULT_CLIENT_ID ||
      !deps.licenseEnabled() ||
      !connections.addVerifiedGraphScopes(tenant, record, pack.scopes, moduleSettings.restoreAccessEntries(tenant, id))) return false
    verifiedAt.set(tenant, { at: now(), account })
    return true
  }

  const verify = async (tenant: string, pack: PermissionPack) => {
    const id = restoreServices.get(pack.id)
    if (!id || !await deps.checkLicense()) return false
    const record = connections.get(tenant)
    const account = accounts.get(tenant)
    if (record?.method !== "tenuvaultApp" || account?.clientId !== TENUVAULT_CLIENT_ID ||
      !matchesPack(tenant, id, pack)) return false
    const proof = await deps.silentPackCheck(account, pack)
    if (proof.tenantId !== tenant || proof.clientId !== TENUVAULT_CLIENT_ID ||
      proof.homeAccountId !== account.homeAccountId || missingPackScopes(pack.scopes, proof.scopes).length) return false
    return save(tenant, id, record, account.homeAccountId, pack)
  }

  const recentlyVerified = (tenant: string) => {
    tenant = tenant.toLowerCase()
    const verified = verifiedAt.get(tenant)
    return Boolean(verified && now() - verified.at < RECENT_WINDOW &&
      connections.get(tenant)?.method === "tenuvaultApp" && accounts.get(tenant)?.homeAccountId === verified.account)
  }

  return { packForService, save, verify, recentlyVerified }
}

const RETRY_DELAY = 60_000

/** Share checks for a tenant and pause failed packs before attempting them again. */
export function createRestoreAccessRefresh(
  packsToVerify: (tenant: string) => readonly PermissionPack[],
  verify: (tenant: string, pack: PermissionPack) => Promise<boolean>,
  now = Date.now,
): (tenant: string) => Promise<void> {
  const running = new Map<string, Promise<void>>()
  const retryAfter = new Map<string, number>()

  return tenant => {
    const existing = running.get(tenant)
    if (existing) return existing
    const refresh = Promise.resolve().then(async () => {
      for (const [key, until] of retryAfter) if (until <= now()) retryAfter.delete(key)
      // Verify sequentially so each pack can use the current connection record for its save.
      for (const pack of packsToVerify(tenant)) {
        const key = `${tenant}:${pack.id}`
        if ((retryAfter.get(key) ?? 0) > now()) continue
        if (!await verify(tenant, pack).catch(() => false)) retryAfter.set(key, now() + RETRY_DELAY)
      }
    }).catch(() => undefined).finally(() => { running.delete(tenant) })
    running.set(tenant, refresh)
    return refresh
  }
}
