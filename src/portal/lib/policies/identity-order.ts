import { directoryRestoreUnfinished } from "../../../main/restore/directory-dispatch"
import { IDENTITY_CHECK_FAILED_MESSAGE, IDENTITY_FIRST_MESSAGE } from "../../../shared/intune/assigned-groups"
import { expandedEntraScope } from "../../../shared/intune/entra-scope"

const IDENTITY_FOLDERS = new Set(["users", "entradevices"])

/**
 * Lab only. Group members come back under their restored IDs, so unfinished user or device restores
 * must settle first. Returns the message to show, or undefined when groups may proceed. A check that
 * cannot run counts as blocked.
 */
export async function identityRestoreBlocker(tenant: string): Promise<string | undefined> {
  if (!expandedEntraScope) return undefined
  try {
    const { pages } = await directoryRestoreUnfinished(tenant)
    return pages.some(page => IDENTITY_FOLDERS.has((page.path.split("/")[1] ?? "").toLowerCase())) ? IDENTITY_FIRST_MESSAGE : undefined
  } catch {
    return IDENTITY_CHECK_FAILED_MESSAGE
  }
}
