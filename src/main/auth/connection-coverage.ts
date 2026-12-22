import { missingForChoice, type PermissionChoice } from "../../shared/services/manifest"
import { missingPackScopes } from "../../shared/services/permission-packs"
import { sharedTokenScopes } from "./token-identity"
import { ConnectionSwitchError } from "./switch-failure"
import type { ModuleId } from "../../shared/services/modules"
import type { SignInMethod } from "../../shared/tenant-connection"
import type { ModuleSetting } from "../services/settings"

/**
 * The permissions a new sign-in lacks for the tenant's services. With `backupOnly`, only those its
 * backups need: a switch requires these, while restore permissions are requested at the first
 * restore. The TenuVault app is checked against the packs it asked for either way.
 */
export function connectionCoverage(settings: Record<ModuleId, ModuleSetting>, method: SignInMethod, token: string, graphScopes?: string[], grantedScopes?: readonly string[], backupOnly = false): string[] {
  const permissions = sharedTokenScopes(token, grantedScopes)
  if (!permissions) return []
  if (!permissions.size) throw new ConnectionSwitchError("switch_failed", "Microsoft did not return verifiable delegated permissions. Sign in again to check coverage.")
  if (method === "tenuvaultApp" && graphScopes) return missingPackScopes(graphScopes, permissions)
  const choice = connectionChoice(settings)
  return missingForChoice(backupOnly ? backupChoice(choice) : choice, { kind: "delegated", permissions })
}

function backupChoice(choice: PermissionChoice): PermissionChoice {
  return Object.fromEntries(Object.entries(choice).map(([service, picked]) => [service, { ...picked, access: "backup" }]))
}

export function connectionChoice(settings: Record<ModuleId, ModuleSetting>): PermissionChoice {
  return Object.fromEntries(Object.entries(settings).filter(([, setting]) => setting.enabled).map(([service, setting]) => [
    service, { access: setting.access, areas: Object.keys(setting.areas).filter(area => setting.areas[area]) },
  ]))
}
