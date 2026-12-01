import { TENUVAULT_CLIENT_ID } from "../../shared/tenant-connection"
import type { PermissionPack } from "../../shared/services/permission-packs"
import type { AuthManager } from "./msal"
import { stageConnectionCache } from "./stores"
import { ConnectionSwitchError } from "./switch-failure"

export function stagedPackActions(auth: Pick<AuthManager, "signInForPack" | "silentPackCheck">, cache: Parameters<typeof stageConnectionCache>[0]) {
  const staged = stageConnectionCache(cache, TENUVAULT_CLIENT_ID)
  let signedIn: { tenantId: string; homeAccountId: string; username: string } | undefined
  return {
    signInForPack: (tenantId: string, pack: PermissionPack, checkOnly: boolean) =>
      auth.signInForPack(tenantId, staged.plugin, pack, checkOnly, signedIn?.homeAccountId, account => { signedIn = { tenantId, ...account } }, signedIn?.username),
    recheck: async (tenantId: string, pack: PermissionPack) => {
      if (signedIn?.tenantId !== tenantId) throw new ConnectionSwitchError("sign_in_required", "Microsoft needs you to sign in. Select Sign in to continue.")
      await auth.silentPackCheck(signedIn, staged.plugin, pack)
    },
  }
}
