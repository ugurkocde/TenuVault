import { backupStoragePath } from "../../../../shared/backup-storage"
import { recoveryReadiness, type RecoveryReadiness } from "../../../../shared/intune/recovery"
import { type NextRequest, NextResponse } from "next/server"
import { previewAssignedGroups, readAssignedGroups } from "~/lib/policies/group-restore"
import { identityRestoreBlocker } from "~/lib/policies/identity-order"
import { mapLimit } from "../../../../shared/map-limit"
import { validPolicyPath } from "~/lib/policies/restore"
import { readOwnedBackup, UNTAGGED_BACKUP } from "~/lib/policies/backup-owner"
import { graphCaller, resolveReplacement, Restorer } from "~/lib/policies/graph-restore"
import { hasGroupReadPermission } from "../../../../shared/group-access"
import { enrollmentPlan } from "../../../../shared/intune/apple-enrollment"
import { extractAssignmentGroupIds } from "../../../../shared/intune/assigned-groups"
import { itemName, typeForFolder, type Item, type ReviewChange, type Step } from "../../../../shared/intune/registry"
import { enrollmentPolicy } from "../../../../shared/intune/entra-scope"
import { backupOnlyRestoreMessage } from "../../../../shared/intune/restore-availability"
import { restoreCapabilities } from "../../../../shared/intune/restore-plan"
import { sameSnapshot } from "../../../../shared/intune/compare"
import { assignmentsUnread } from "../../../../shared/intune/read"
import { checksRestorePermission, restorePermissionBlocker } from "../../../../shared/services/modules"
import { grantedPermissions } from "../../../../shared/services/token"
import { LOCAL_STORAGE_PREFIX } from "../../../../shared/constants"
import { isLegacySealedError } from "../../../../shared/legacy-sealed"

const MAX_ITEMS = 2000
const CONCURRENCY = 6

export interface PreviewItem {
  path: string
  folder: string
  name?: string
  /** Why the item cannot be recreated from the backup, when it cannot. */
  blocker?: string
  replaceBlocker?: string
  readiness?: RecoveryReadiness
  snapshot?: Item
  /** The item in the tenant now, when `live` was requested: deleted, identical, or changed since the backup. */
  live?: "missing" | "same" | "changed" | "error"
  /** Only the assignments differ from the backup. */
  assignmentsOnly?: boolean
  liveName?: string
  liveId?: string
  /** For types that describe it (IntuneType.review): what replacing the live item changes, setting by setting. */
  changes?: ReviewChange[]
  error?: string
}

async function token(tenantId: string, appId: string, clientSecret: string, scope: string, forceRefresh = false): Promise<string> {
  const response = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: appId, client_secret: clientSecret, scope, force_refresh: String(forceRefresh), grant_type: "client_credentials" }),
  })
  if (!response.ok) throw new Error("Failed to get access token")
  return (await response.json()).access_token as string
}

/**
 * What restoring items from a backup would do, without changing anything:
 *   POST /api/restore-preview { tenantId, appId, clientSecret, storageAccountName, backupId, paths, live?, assignments? }
 * Reads each snapshot for its name and restore blockers and, with `live`, the object in the tenant.
 */
export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
  const { tenantId, appId, clientSecret, storageAccountName, backupId, paths, live, assignments } = body as {
    tenantId?: string; appId?: string; clientSecret?: string; storageAccountName?: string; backupId?: string; paths?: unknown; live?: unknown; assignments?: boolean
  }
  const local = typeof storageAccountName === "string" && storageAccountName.startsWith(LOCAL_STORAGE_PREFIX)
  if (!tenantId || (!local && (!appId || !clientSecret)) || !storageAccountName || !backupId || !/^[a-zA-Z0-9_-]+$/.test(backupId)) {
    return NextResponse.json({ error: "Missing required parameters" }, { status: 400 })
  }
  if (!Array.isArray(paths) || paths.length > MAX_ITEMS || !paths.every((path) => validPolicyPath(path, backupId))) {
    return NextResponse.json({ error: "Select items from the chosen backup" }, { status: 400 })
  }

  try {
    const client = appId ?? ""
    const secret = clientSecret ?? ""
    const reviewable = paths.filter(path => !backupOnlyRestoreMessage(String(path).split("/")[1] ?? ""))
    const [storageToken, graphToken] = await Promise.all([
      token(tenantId, client, secret, "https://storage.azure.com/.default"),
      // Check the app registration's permissions for these folders even without a live comparison.
      (live === true || assignments === true) && reviewable.length > 0 && client && secret
        ? token(tenantId, client, secret, "https://graph.microsoft.com/.default")
        : client && secret && reviewable.some((path) => checksRestorePermission(String(path).split("/")[1] ?? ""))
          // Without the token the restore still checks the permission before its first write.
          ? token(tenantId, client, secret, "https://graph.microsoft.com/.default").catch(() => "")
          : Promise.resolve(""),
    ])
    // With app sign-in the app may read this preview. It can never restore, so its permissions say
    // nothing about the admin who will, whose token the restore checks before its first write.
    const permissions = grantedPermissions(graphToken)
    const granted = permissions?.kind === "application" ? undefined : permissions
    const readBlob = (name: string) => fetch(`https://${storageAccountName}.blob.core.windows.net/${backupStoragePath(name)}`, {
      headers: { "x-ms-version": "2021-12-02", Authorization: `Bearer ${storageToken}` },
    })
    const owned = await readOwnedBackup(readBlob, backupId, tenantId, storageAccountName)
    if (!owned.ok) return NextResponse.json({ error: owned.error }, { status: owned.status })
    // A backup that records no tenant cannot change live policies; it can still be restored as a copy.
    const ownership = owned.owned ? undefined : UNTAGGED_BACKUP
    const graph = graphCaller(graphToken, fetch, { tenant: tenantId, refreshToken: () => token(tenantId, client, secret, "https://graph.microsoft.com/.default", true) })
    const enrollmentSteps = new Map<string, Step[]>()

    const preview = async (path: string): Promise<PreviewItem> => {
      const folder = path.split("/")[1] ?? ""
      const type = typeForFolder(folder === "DeviceCompliancePolicies" ? "CompliancePolicies" : folder)
      const fallbackName = (path.split("/")[2] ?? "").replace(/\.json$/, "")
      const backupOnly = backupOnlyRestoreMessage(folder)
      if (backupOnly && type?.volume !== "large") return { path, folder: type?.folder ?? folder, name: fallbackName, blocker: backupOnly, replaceBlocker: backupOnly }
      if (!type) return { path, folder, name: fallbackName, blocker: "This backup file is not an Intune type TenuVault can restore.", replaceBlocker: "This type cannot be replaced." }
      if (type.volume === "large") {
        const blocker = backupOnly ?? type.limitation ?? "This inventory cannot be restored."
        return { path, folder: type.folder, blocker, replaceBlocker: blocker }
      }
      const response = await readBlob(path)
      if (!response.ok) return { path, folder: type.folder, name: fallbackName, live: "error", error: "The backup file could not be read.", blocker: "The backup file could not be read.", replaceBlocker: "The backup file could not be read." }
      const snapshot = (await response.json()) as Item
      if (type.folder === "AppleAutomatedEnrollment" && Array.isArray(snapshot.enrollmentProfiles)) {
        for (const profile of snapshot.enrollmentProfiles) {
          if (profile && typeof profile === "object" && !Array.isArray(profile)) delete profile.adminAccountPassword
        }
      }
      const details = { path, folder: type.folder, name: itemName(type, snapshot), snapshot, readiness: recoveryReadiness(type, snapshot) }
      const item: PreviewItem = { ...details, ...restoreCapabilities(type, snapshot) }
      if (ownership) item.replaceBlocker = ownership
      if (live !== true || typeof snapshot.id !== "string") return item
      try {
        // An object added again under a new ID (such as an Autopilot device imported again) is found by the type's locateBy property.
        const resolved = await resolveReplacement(graph, type, snapshot, !ownership)
        if (!resolved) return { ...item, live: "missing" }
        const current = resolved.object
        item.liveId = resolved.id
        Object.assign(item, restoreCapabilities(type, resolved.profileSource ?? snapshot, current))
        if (ownership) item.replaceBlocker = ownership
        const name = current[type.nameKey] ?? current.displayName ?? current.name
        // A device found again under a new ID compares by its properties, as the restore does.
        const { assignments: _a, ...wanted } = typeof current.id === "string" ? { ...snapshot, id: current.id } : snapshot
        const { assignments: _b, ...now } = current
        const profilePlan = resolved.profileSource && enrollmentPlan(resolved.profileSource, current)
        if (profilePlan?.steps.length && !item.replaceBlocker) enrollmentSteps.set(path, profilePlan.steps)
        const profileChanges = profilePlan?.changes
        const settingsSame = profileChanges ? !profileChanges.length : sameSnapshot(wanted, now)
        // A snapshot without assignments and an item with none mean the same. A backup that could not read
        // the assignments says nothing about them, and restore leaves them alone.
        const same = settingsSame && (assignmentsUnread(type, snapshot) || sameSnapshot(snapshot.assignments ?? [], current.assignments ?? []))
        const changes = profileChanges ?? (!settingsSame ? type.review?.(snapshot, current) : undefined)
        return { ...item, live: same ? "same" : "changed", ...(settingsSame && !same ? { assignmentsOnly: true } : {}), ...(changes ? { changes } : {}), liveName: typeof name === "string" ? name : undefined }
      } catch (error) {
        return { ...item, live: "error", error: error instanceof Error ? error.message : String(error) }
      }
    }

    const items = await mapLimit(paths as string[], CONCURRENCY, async (path): Promise<PreviewItem> => {
      try { return withPermission(await preview(path), granted, client) }
      catch (error) {
        // A backup sealed by an earlier version says which key it needs.
        const sealed = isLegacySealedError(error) ? (error as Error).message : null
        return { path, folder: path.split("/")[1] ?? "", name: path.split("/").pop() ?? path, live: "error", error: sealed ?? "This snapshot could not be read or assessed.", blocker: sealed ?? "This snapshot could not be assessed.", replaceBlocker: sealed ?? "This snapshot could not be assessed." }
      }
    })
    let groupFile: ReturnType<typeof readAssignedGroups> | undefined
    const assignedGroups = () => groupFile ??= readAssignedGroups(readBlob, backupId, owned.metadata)
    const groupPreview = assignments === true && graphToken && owned.owned
      ? await previewAssignedGroups(graph, items.flatMap(item => item.snapshot ? [item.snapshot] : []), await assignedGroups(), granted, tenantId)
      : undefined
    if (enrollmentSteps.size) {
      const checker = new Restorer(graph, { mode: "replace", assignments: false })
      // Only missing groups offered in the review can be resolved before the profile write.
      const offered = new Set(groupPreview?.groups.filter(group => group.status !== "exists").map(group => group.sourceGroupId))
      await mapLimit(items.filter(item => enrollmentSteps.has(item.path) && !item.replaceBlocker), CONCURRENCY, async item => {
        const saved = extractAssignmentGroupIds(item.snapshot)
        const remappable = new Set(saved.filter(id => offered.has(id)))
        for (const { body } of enrollmentSteps.get(item.path)!) {
          const issue = await checker.unverifiedEnrollmentGroup(body, remappable)
          if (!issue) continue
          if (issue === "invalid") {
            item.replaceBlocker = "An enrollment group ID is invalid. Check the profile in Intune and choose a valid backup."
            return
          }
          // A legacy backup (null) still supports remapping. Never use names from a failed manifest check.
          const file = await assignedGroups().catch(() => undefined)
          const id = issue.id.toLowerCase()
          const name = file?.groups[id]?.displayName.trim() || issue.id
          const canRemap = assignments !== true && file !== undefined && hasGroupReadPermission(granted) !== false && saved.includes(id)
          item.replaceBlocker = issue.missing
            ? `Enrollment group "${name}" was not found. Restore it in Entra${canRemap ? " or turn on Restore assignments to choose an existing group and confirm the remap" : ""}.`
            : `Could not verify enrollment group "${name}". Check GroupMember.Read.All access in Entra and preview again.`
          return
        }
      })
    }
    if (groupPreview?.groups.some(group => group.status === "remap" || group.status === "recreate")) {
      const identityWarning = await identityRestoreBlocker(tenantId)
      if (identityWarning) groupPreview.identityWarning = identityWarning
    }
    return NextResponse.json({ backupId, items, ...(groupPreview ? { groupPreview } : {}) })
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "The restore preview failed." }, { status: 500 })
  }
}

/** Adds connection guidance to actions the snapshot can support. */
function withPermission(item: PreviewItem, granted: ReturnType<typeof grantedPermissions>, appId: string): PreviewItem {
  const blocker = restorePermissionBlocker(item.folder, granted, appId)
  if (enrollmentPolicy(item.folder) && item.snapshot) {
    const reason = blocker ?? "Review this policy separately to restore its automatic enrollment scope."
    return { ...item, blocker: reason, replaceBlocker: reason, readiness: item.readiness && { ...item.readiness, manualActions: [reason] } }
  }
  return blocker ? { ...item, blocker: item.blocker ?? blocker, replaceBlocker: item.replaceBlocker ?? blocker } : item
}
