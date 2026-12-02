import type { PermissionPack } from "../../shared/services/permission-packs"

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
