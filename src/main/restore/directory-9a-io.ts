import { executionMetadata, type ExecutionMetadata } from "../api/execution-metadata"
import { rejectProxyAuthResponses } from "../api/network-error"
import { DIRECTORY_RETRIES, DirectoryReadDeferredError, DirectoryRoleDeferredError, DirectoryThrottledError, directoryThrottleError, directoryRetryAt, retryDirectoryWrite, waitForDirectoryRetry } from "./directory-retry"
import { typeForFolder, restoreCapability, type Item } from "../../shared/intune/registry"
import { restoreMatrixRow } from "../../shared/intune/restore-matrix"
import { RestoreSafetyError, RestoreWriteDeferredError, RestoreWriteRefusedError, guardRestoreItem, type RestoreActor } from "../../shared/intune/restore-guards"
import { isGuid } from "../../shared/security"
import { privilegedRestoreEnabled } from "../../shared/intune/directory-review-folders"
import { directoryContinuation } from "./directory-read-shape"
import { DirectoryRequiredObjectAbsentError, directoryWriteAuthorization, directoryWriteReplication, directoryWriteResponse, directoryWriteNotFound } from "./directory-write-response"
import { directoryPermissionBlocker } from "./directory-permissions"
import { directoryReadAbsent, directoryReadShape, directoryWorkloadOnly } from "./directory-read-shape"
import { requireRestoreActor, type RestoreAuthorization } from "./restore-actor"
import { PROFILE_SELECT, directoryPayload, directoryReview, disabledUserBody, profilePayload, requireDirectoryApprovals, cloudObject, withoutProfileFields, DIRECTORY_9A_BLOCKER } from "./directory-9a"
import { isRestorePersistenceError, guardedProtections, restoreFingerprint, type GuardedIO, type GuardedStep } from "./guarded-run"

/** A refused restore keeps its refusal status and names the reason. */
class RecycleConflictError extends RestoreWriteRefusedError {
  constructor() { super(400); this.message = "Microsoft Graph refused the restore (400): the user principal name or an email alias is already in use. Resolve the conflict in Entra, then preview this item again." }
}
const root = "https://graph.microsoft.com/beta/"
const deletedItems = "https://graph.microsoft.com/beta/directory/deletedItems/"
const identity = (id: unknown): string => {
  if (!isGuid(id)) throw new RestoreSafetyError("A directory object ID could not be resolved.")
  return id
}
/** Least privilege by operation. Blocked operations contribute no product setup permission. */
export function directoryAdmission(step: GuardedStep): string | undefined {
  const contract = restoreMatrixRow(step.folder)?.directoryRestore
  const action = step.directory?.action
  const kinds = [action ?? "missing", ...(step.folder === "Groups" && action === "update" && (step.desired.description === null || step.desired.description === "") ? ["clear description"] : []), ...(step.folder === "Users" && step.desired.accountEnabled !== undefined && action === "update" ? ["account state"] : []), ...(action === "owner" && step.desired.present === false ? ["owner remove"] : []), ...(action === "member" && step.directory?.principalType === "device" ? ["device member"] : []), ...(step.desired.membershipRule !== undefined ? ["dynamic rule"] : []), ...(step.desired.isAssignableToRole === true ? ["role-assignable creation"] : [])]
  if (contract?.phase !== "enabled" || kinds.some(kind => contract.evidence?.[kind]?.result !== "round-trip-matched")) return contract?.contracts?.find(row => row.action === kinds.find(kind => !contract.evidence?.[kind]))?.blocker || DIRECTORY_9A_BLOCKER
}
export function directoryPermissions(step: GuardedStep): string[] {
  const action = step.directory?.action
  if (action === "member") return ["GroupMember.ReadWrite.All"]
  if (action === "owner") return ["Group.ReadWrite.All"]
  if (action === "profile") return ["User.ReadUpdate.All"]
  if (action === "manager") return ["User.ReadWrite.All"]
  if (action === "license") return ["LicenseAssignment.ReadWrite.All"]
  if (action === "invite") return ["User.Invite.All"]
  if (action === "recycle") return [step.folder === "Users" ? "User.DeleteRestore.All" : "Group.ReadWrite.All"]
  if (step.folder === "Groups") return ["Group.ReadWrite.All"]
  return action === "create" ? ["User.Create"] : ["User.ReadUpdate.All", ...(step.desired.accountEnabled !== undefined ? ["User.EnableDisableAccount.All", "User.Read.All"] : [])]
}
/** The same operation evidence gates the preview and the final transport. */
export function directory9aIO(token: string, actor: RestoreActor, safety: GuardedIO["references"], fetchImpl: typeof fetch = fetch, scan?: GuardedIO["replacedReferences"], wait?: (ms: number) => Promise<void>, signal?: AbortSignal, retryReads = true, onReadThrottled?: (retryAt: number) => void, authorization?: RestoreAuthorization): GuardedIO & { review: (step: GuardedStep, preimage?: Item | null) => Promise<ReturnType<typeof directoryReview>>; ids: (id: string, kind: "members" | "owners") => AsyncIterable<string>; locate: (folder: "Users" | "Groups", sourceId: string) => Promise<{ action: "update" | "recycle" | "create"; current: Item | null }> } {
  requireRestoreActor(token, actor, authorization)
  const fetchRequest = rejectProxyAuthResponses(fetchImpl)
  // Preview inventories can retry individual reads. Journalled execution uses raw
  // reads so every throttle reaches its durable entry or restarts the whole writer.
  const request = async (path: string, method = "GET", body?: Item, validateSend?: () => Promise<"user" | "group" | undefined>, beforeSend?: () => void | Promise<void>): Promise<Item | null> => {
    for (let attempt = 0; ; attempt++) {
      const url = new URL(path.startsWith("https://") ? path : root + path)
      if (method === "GET" && /^(users|groups)\/[0-9a-f-]+$/i.test(path)) url.searchParams.set("$select", path.startsWith("users/") ? "id,displayName,userPrincipalName,mailNickname,userType,accountEnabled,givenName,surname,jobTitle,department,officeLocation,usageLocation,assignedLicenses,onPremisesSyncEnabled,onPremisesImmutableId,onPremisesLastSyncDateTime" : "id,displayName,description,mailNickname,groupTypes,mailEnabled,securityEnabled,isAssignableToRole,membershipRule,membershipRuleProcessingState,onPremisesSyncEnabled")
      let recycleType: "user" | "group" | undefined
      if (method !== "GET") {
        try {
          signal?.throwIfAborted()
          recycleType = await validateSend?.()
          signal?.throwIfAborted()
        } catch (error) {
          if (isRestorePersistenceError(error)) throw error
          if (!(error instanceof DirectoryThrottledError) && signal?.aborted) throw new RestoreWriteDeferredError("The directory write was cancelled before sending.")
          throw error
        }
      } else if (signal?.aborted) throw new RestoreWriteDeferredError("The directory read was cancelled before sending a write.")
      const requestSignal = method === "GET" && signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000)
      await beforeSend?.()
      if (method !== "GET" && signal?.aborted) throw new RestoreWriteDeferredError("The directory write was cancelled before sending.")
      const send = () => fetchRequest(url.href, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(method === "GET" && (url.searchParams.has("$count") || url.pathname.includes("/transitiveMemberOf/")) ? { ConsistencyLevel: "eventual" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: requestSignal })
      const recycle: ExecutionMetadata["directoryRecycle"] = recycleType && { path: url.pathname, type: recycleType }
      const response = await (recycle
        ? executionMetadata.run({ ...executionMetadata.getStore(), directoryRecycle: recycle }, send)
        : send()).catch(error => {
        if (isRestorePersistenceError(error)) throw error
        if (method === "GET" && signal?.aborted) throw new RestoreWriteDeferredError("The directory read was cancelled before sending a write.")
        if (method === "GET") throw new DirectoryReadDeferredError()
        throw error
      })
      if (response.status === 429) {
        const retryAt = directoryRetryAt(response, attempt)
        if (method === "GET") onReadThrottled?.(retryAt)
        if (method !== "GET" || !retryReads) throw await directoryThrottleError(response, method === "GET")
        try {
          if (attempt >= DIRECTORY_RETRIES) throw new DirectoryThrottledError(response)
          await waitForDirectoryRetry(retryAt, signal, wait)
        } catch { throw new RestoreWriteDeferredError("The throttled directory read was not applied. Resume after Retry-After.", retryAt, "throttle") }
        continue
      }
      if (method === "GET" && response.status === 404) return directoryReadAbsent(response, url)
      await directoryWriteAuthorization(response, method === "GET")
      await directoryWriteReplication(response, method, url)
      if (method !== "GET") await directoryWriteNotFound(response)
      if (method === "POST" && recycleType === "user" && response.status === 400) {
        const reason = await response.clone().text().catch(() => "")
        if (/proxyAddress|userPrincipalName|ObjectConflict/i.test(reason)) throw new RecycleConflictError()
      }
      if (method !== "GET" && response.status >= 400 && response.status < 500 && response.status !== 408) throw new RestoreWriteRefusedError(response.status)
      if (method === "GET" && (response.status === 408 || response.status >= 500)) throw new DirectoryReadDeferredError()
      if (method === "GET" && response.ok && response.status !== 200) throw new DirectoryReadDeferredError()
      if (!response.ok) throw new Error("Directory request was not confirmed. No response body is retained.")
      if (method !== "GET" && (method !== "POST" || /^(?:users|groups)$|\/\$ref$/.test(url.pathname.replace(/^\/beta\//, "")))) return directoryWriteResponse(response, method, url, body)
      if (method === "GET" && !/^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(response.headers.get("Content-Type") ?? "")) throw new DirectoryReadDeferredError()
      if (response.status === 204) {
        if (method === "GET") throw new DirectoryReadDeferredError()
        return {}
      }
      const text = await response.text().catch(error => {
        if (isRestorePersistenceError(error)) throw error
        if (method === "GET" && signal?.aborted) throw new RestoreWriteDeferredError("The directory read was cancelled before sending a write.")
        if (method === "GET") throw new DirectoryReadDeferredError()
        throw error
      })
      try {
        const value: unknown = JSON.parse(text)
        return method === "GET" ? directoryReadShape(value, url) : value as Item
      }
      catch (error) {
        if (method === "GET" && !(error instanceof RestoreSafetyError)) throw new DirectoryReadDeferredError()
        throw error
      }
    }
  }
  const permissionBlocker = (step: GuardedStep, roleAssignable = false) => directoryPermissionBlocker(token, [...directoryPermissions(step), ...(roleAssignable && ["create", "member"].includes(step.directory!.action) ? ["RoleManagement.ReadWrite.Directory"] : [])], actor.clientId, authorization?.scopes)
  const requirePermissions = (step: GuardedStep, roleAssignable = false) => {
    const blocker = permissionBlocker(step, roleAssignable)
    if (blocker) throw new RestoreWriteDeferredError(blocker)
  }
  const ids = async function* (id: string, kind: "members" | "owners"): AsyncGenerator<string> {
    const start = `${root}groups/${identity(id)}/${kind}?$select=id&$top=999`
    let next: string | undefined = start
    const seen = new Set<string>()
    while (next) {
      const page = await request(directoryContinuation(start, next, seen))
      if (!Array.isArray(page?.value)) throw new RestoreSafetyError("Invalid relationship collection.")
      for (const item of page.value as Item[]) yield identity(item?.id)
      if (page["@odata.nextLink"] !== undefined && typeof page["@odata.nextLink"] !== "string") throw new RestoreSafetyError("Invalid relationship continuation.")
      next = page["@odata.nextLink"] as string | undefined
    }
  }
  const list = async function* (path: string): AsyncGenerator<Item> {
    const start = root + path, seen = new Set<string>()
    let next: string | undefined = start
    while (next) {
      const page = await request(directoryContinuation(start, next, seen).slice(root.length))
      if (!Array.isArray(page?.value)) throw new RestoreSafetyError("A directory collection was incomplete.")
      for (const item of page.value) {
        if (!item || typeof item !== "object" || Array.isArray(item)) throw new RestoreSafetyError("A directory collection was malformed.")
        yield item as Item
      }
      if (page["@odata.nextLink"] !== undefined && typeof page["@odata.nextLink"] !== "string") throw new RestoreSafetyError("Invalid directory continuation.")
      next = page["@odata.nextLink"] as string | undefined
    }
  }
  const folderPath = (step: GuardedStep) => step.folder === "Users" ? "users" : step.folder === "Groups" ? "groups" : (() => { throw new RestoreSafetyError("Outside directory restore scope.") })()
  const target = (step: GuardedStep, id?: string) => `${folderPath(step)}/${identity(id ?? step.targetId ?? step.sourceId)}`
  const find = async (step: GuardedStep): Promise<Item[]> => {
    const body = step.desired
    // Group aliases are not unique. An unanswered group create remains uncertain without its returned ID.
    if (step.folder === "Groups") return []
    const field = step.directory?.action === "invite" ? "mail" : "userPrincipalName"
    const value = step.directory?.action === "invite" ? body.invitedUserEmailAddress : body.userPrincipalName
    if (typeof value !== "string") throw new RestoreSafetyError("A unique user create key is required.")
    const matches: Item[] = []
    for await (const user of list(`users?$select=id,displayName,userPrincipalName,mailNickname,accountEnabled,userType&$filter=${encodeURIComponent(`${field} eq '${value.replaceAll("'", "''")}'`)}`)) { matches.push(user); if (matches.length > 1) break }
    return matches
  }
  const resolvePrincipal = async (id: string, device = false): Promise<Item | null> => {
    if (device) {
      const found = await request(`devices/${identity(id)}?$select=id,displayName`)
      if (found !== null && String(found.id).toLowerCase() !== id.toLowerCase()) throw new RestoreSafetyError("The device identity did not match its reference.")
      return found ? { ...found, "@odata.type": "#microsoft.graph.device" } : null
    }
    const user = await request(`users/${identity(id)}`)
    if (user) {
      if (String(user.id).toLowerCase() !== id.toLowerCase()) throw new RestoreSafetyError("The user identity did not match its reference.")
      return { ...user, "@odata.type": "#microsoft.graph.user" }
    }
    const group = await request(`groups/${identity(id)}`)
    if (group !== null && String(group.id).toLowerCase() !== id.toLowerCase()) throw new RestoreSafetyError("The group identity did not match its reference.")
    return group ? { ...group, "@odata.type": "#microsoft.graph.group" } : null
  }
  /** A reviewed principal that no longer resolves may still be replicating after our own create. */
  const reviewBlocker = (step: GuardedStep, result: { blocker?: string; principal: unknown }) => {
    if (!result.blocker) return
    if (step.directory?.principalId && result.principal === null) throw new DirectoryRequiredObjectAbsentError(result.blocker, step.directory.principalId)
    throw new RestoreSafetyError(result.blocker)
  }
  const read = async (step: GuardedStep, id?: string): Promise<Item | null> => {
    const intent = step.directory
    if (!intent) throw new RestoreSafetyError("A directory intent is required.")
    if (step.operation === "create" && !id && !step.targetId) {
      const existing = await request(target(step))
      if (existing) return existing
      if (await request(`directory/deletedItems/${identity(step.sourceId)}`)) throw new RestoreSafetyError("Restore this object from the recycle bin first.")
      const matches = await find(step)
      if (matches.length > 1) throw new RestoreSafetyError("The user identity is ambiguous.")
      return matches[0] ?? null
    }
    const path = target(step, id)
    if (["member", "owner"].includes(intent.action)) {
      const principalId = identity(intent.principalId)
      const resource = await request(path)
      if (!resource) throw new DirectoryRequiredObjectAbsentError("The relationship resource is missing.", identity(id ?? step.targetId ?? step.sourceId))
      const current = await request(`${path}/${intent.action === "member" ? "members" : "owners"}/${principalId}`)
      const principal = await resolvePrincipal(principalId, intent.principalType === "device")
      return { id: resource.id!, present: current !== null, principalId, resource, principal }
    }
    if (intent.action === "manager") {
      const user = await request(path)
      if (!user) throw new DirectoryRequiredObjectAbsentError("The managed user is missing.", identity(id ?? step.targetId ?? step.sourceId))
      const manager = await request(`${path}/manager`)
      return { id: user.id!, principalId: manager?.id ?? null, resource: withoutProfileFields(user), principal: intent.principalId ? await resolvePrincipal(intent.principalId, intent.principalType === "device") : null }
    }
    if (intent.action === "recycle") {
      const live = await request(path)
      if (live) return { id: live.id!, restored: true }
      const deleted = await request(deletedItems + identity(step.targetId ?? step.sourceId))
      return deleted ? { ...deleted, restored: false } : null
    }
    if (intent.action === "profile") return request(`${path}?$select=${PROFILE_SELECT}`)
    if (intent.action === "license") {
      const user = await request(path)
      return user ? { ...withoutProfileFields(user), assignedLicenses: Array.isArray(user.assignedLicenses) ? user.assignedLicenses.filter(license => (license as Item).skuId === ((step.desired.assignedLicenses as Item[] | undefined)?.[0]?.skuId)) : [] } : null
    }
    return request(path)
  }
  const review = async (step: GuardedStep, preimage?: Item | null) => {
    const intent = step.directory
    if (!intent) throw new RestoreSafetyError("A directory intent is required.")
    let resource = preimage !== undefined ? (preimage?.resource as Item | undefined) ?? preimage : step.operation === "create" ? null : await request(target(step))
    if (!resource && intent.action === "recycle") resource = await request(`directory/deletedItems/${identity(step.targetId ?? step.sourceId)}`)
    if (resource) { cloudObject(resource); if (step.folder === "Groups") directoryPayload("Groups", "update", resource) }
    if (step.folder === "Groups" && intent.action === "create") {
      const values = ["mailNickname", "displayName"].map(field => {
        const value = step.desired[field]
        if (typeof value !== "string" || !value.trim()) throw new RestoreSafetyError("A group create needs a reviewed alias and display name.")
        return `${field} eq '${value.replaceAll("'", "''")}'`
      })
      const matches: Item[] = []
      for await (const group of list(`groups?$select=id,displayName,mailNickname&$count=true&$filter=${encodeURIComponent(values.join(" or "))}`)) matches.push(group)
      if (matches.length) return { ...directoryReview(step, resource, null, actor, false), blocker: `Existing groups match the reviewed alias or display name: ${matches.map(group => `${String(group.displayName ?? group.mailNickname ?? group.id)} (${String(group.id)})`).join(", ")}. Review them in Microsoft Entra before restoring.` }
    }
    // Delegated non-admin group creation implicitly adds the caller as an owner.
    // A fresh tenant-wide Groups Administrator or Global Administrator assignment
    // establishes the documented security-group exception without restoring ownership.
    if (step.folder === "Groups" && intent.action === "create") {
      const assignedAdmin = async (principalId: string) => {
        for await (const assignment of list(`roleManagement/directory/roleAssignments?$filter=${encodeURIComponent(`principalId eq '${principalId}'`)}`)) {
          if (typeof assignment.principalId !== "string" || assignment.principalId.toLowerCase() !== principalId.toLowerCase() || assignment.directoryScopeId !== "/" || assignment.appScopeId != null) continue
          const definition = await request(`roleManagement/directory/roleDefinitions/${identity(assignment.roleDefinitionId)}?$select=id,templateId`)
          if (["fdd7a751-b60b-444a-984c-02652fe8fa1c", "62e90394-69f5-4237-9190-012177145e10"].includes(String(definition?.templateId))) return true
        }
        return false
      }
      let admin = await assignedAdmin(actor.userId)
      if (!admin) for await (const group of list("me/transitiveMemberOf/microsoft.graph.group?$select=id,isAssignableToRole&$filter=isAssignableToRole%20eq%20true&$count=true")) {
        if (!isGuid(group.id) || group.isAssignableToRole !== true) throw new DirectoryReadDeferredError()
        if (await assignedAdmin(group.id)) { admin = true; break }
      }
      if (!admin) throw new DirectoryRoleDeferredError("Security-group creation requires a current tenant-wide Groups Administrator or Global Administrator assignment. Non-admin creation can implicitly make the restoring account an owner.")
    }
    const principal = preimage !== undefined && preimage?.principal !== undefined ? preimage.principal as Item | null : intent.principalId ? await resolvePrincipal(intent.principalId, intent.principalType === "device") : null
    let excluded = false, included = false, inherited = false, indirectUserChange = false, targetingUnknown = false
    const deviceMember = intent.action === "member" && intent.principalId !== undefined && intent.principalType === "device"
    if (step.folder === "Users" && (intent.action === "manager" || (intent.action === "update" && step.desired.displayName !== undefined && step.desired.displayName !== resource?.displayName))) {
      for await (const policy of list("identity/conditionalAccess/policies?$select=id,conditions")) {
        if (directoryWorkloadOnly(policy)) continue
        const users = (policy.conditions as Item | undefined)?.users as Item | undefined
        if (!users || !Array.isArray(users.includeGroups) || !Array.isArray(users.excludeGroups) || users.includeGroups.length || users.excludeGroups.length) indirectUserChange = true
      }
    }
    if (step.folder === "Groups" && (["member", "owner"].includes(intent.action) || (intent.action === "update" && (step.desired.membershipRule !== undefined || step.desired.membershipRuleProcessingState !== undefined)))) {
      if (!resource || (typeof resource.isAssignableToRole !== "boolean" && resource.isAssignableToRole !== null)) throw new RestoreSafetyError("The group's privilege could not be resolved.")
      if (["member", "owner"].includes(intent.action)) for await (const parent of list(`groups/${identity(step.targetId ?? step.sourceId)}/memberOf?$select=id`)) { if (parent) { inherited = true; break } }
      try {
        for await (const policy of list("identity/conditionalAccess/policies?$select=id,conditions")) {
          if (directoryWorkloadOnly(policy)) continue
          const users = (policy.conditions as Item | undefined)?.users as Item | undefined
          if (!users || !Array.isArray(users.includeGroups) || !Array.isArray(users.excludeGroups) || [...users.includeGroups, ...users.excludeGroups].some(id => !isGuid(id))) throw new DirectoryReadDeferredError()
          if (users.excludeGroups.some(id => String(id).toLowerCase() === (step.targetId ?? step.sourceId).toLowerCase())) excluded = true
          if (users.includeGroups.some(id => String(id).toLowerCase() === (step.targetId ?? step.sourceId).toLowerCase())) included = true
        }
      } catch (error) {
        if (isRestorePersistenceError(error)) throw error
        if (error instanceof DirectoryReadDeferredError) throw error
        // Other unreadable policy lists block device adds. Throttling still defers.
        if (deviceMember && !signal?.aborted && !(error instanceof RestoreWriteDeferredError && error.retryAt !== undefined)) targetingUnknown = true
        else {
          if (intent.action !== "member" || step.desired.present !== false) throw error
          // Keep the row visible while refusing removal if any policy page is unreadable.
          if (error instanceof RestoreWriteDeferredError) throw new RestoreWriteDeferredError("Conditional Access group targeting could not be determined. TenuVault cannot remove this member. Review the policies and remove the member in Microsoft Entra. " + error.message, error.retryAt, error.deferralCause)
          targetingUnknown = true
        }
      }
    }
    const recycleSafety = async (result: ReturnType<typeof directoryReview>) => {
      const id = identity(step.targetId ?? step.sourceId), upn = typeof resource?.userPrincipalName === "string" ? resource.userPrincipalName : ""
      // The restore body stays empty: autoReconcileProxyConflict is never sent, so a conflict refuses the write.
      if (!upn) result.blocker ??= "The deleted user's principal name could not be read, so a name conflict cannot be ruled out."
      else for await (const holder of list(`users?$filter=${encodeURIComponent(`userPrincipalName eq '${upn.replaceAll("'", "''")}'`)}&$select=id,displayName`)) {
        if (String(holder.id).toLowerCase() === id.toLowerCase()) continue
        result.blocker ??= `The user principal name ${upn} now belongs to ${String(holder.displayName ?? "another user")} (${String(holder.id)}). Resolve it in Entra first.`
        break
      }
      const held = async (kind: string) => { for await (const row of list(`roleManagement/directory/${kind}?$filter=${encodeURIComponent(`principalId eq '${id}'`)}&$select=id`)) return Boolean(row); return false }
      try {
        if (await held("roleAssignments") || await held("roleEligibilitySchedules")) {
          if (privilegedRestoreEnabled) {
            result.notices.push("This user held a directory role. Review the roles after the restore.")
            result.approvals.push("restored-directory-role")
          } else result.blocker ??= "This user held a directory role. Restore it in Microsoft Entra."
        }
      } catch (error) {
        // Temporary read failures, throttling and cancellation can be checked again on resume.
        if (isRestorePersistenceError(error) || error instanceof DirectoryReadDeferredError || signal?.aborted || (error instanceof RestoreWriteDeferredError && error.retryAt !== undefined)) throw error
        result.blocker ??= "The user's directory roles could not be read. This restore needs RoleManagement.Read.Directory."
      }
    }
    const compared = ["member", "owner", "manager", "license", "profile"].includes(intent.action) ? { ...resource, ...(preimage === undefined ? await read(step, step.targetId) : preimage) } : resource
    const result = directoryReview(step, compared, principal, actor, excluded, deviceMember && (excluded || included))
    if (step.folder === "Users" && intent.action === "recycle") await recycleSafety(result)
    // The optional flag is explicitly null on ordinary lab groups, and true on role-assignable fixtures.
    // An omitted or malformed selected field still fails closed.
    if (resource && step.folder === "Groups" && (typeof resource.isAssignableToRole !== "boolean" && resource.isAssignableToRole !== null)) result.blocker ??= "The group's role-assignable state could not be resolved."
    if (deviceMember && targetingUnknown) result.blocker ??= "Conditional Access group usage could not be determined. TenuVault cannot add this device. Review the policies in Microsoft Entra."
    if (principal && ["member", "owner", "manager"].includes(intent.action) && principal["@odata.type"] !== "#microsoft.graph.user" && !(deviceMember && principal["@odata.type"] === "#microsoft.graph.device")) result.blocker ??= "Only user principals have an admitted relationship contract."
    if (indirectUserChange) result.blocker ??= "User name and manager changes need a verified dynamic-membership review while Conditional Access group targeting or exclusions are present or unreadable."
    if (inherited) result.blocker ??= "This group has directory memberships. Its inherited beneficiaries and scoped access need a verified review before restoring links."
    const evidence = restoreMatrixRow(step.folder)?.directoryRestore?.evidence ?? {}
    const requireEvidence = (kind: string, reason: string) => { if (!evidence[kind]) result.blocker ??= reason }
    if (resource?.isAssignableToRole === true || step.desired.isAssignableToRole === true) requireEvidence("role-assignable", "Role-assignable groups remain blocked: privileged restore and delegated safety resolution are not admitted.")
    if (Array.isArray(resource?.groupTypes ?? step.desired.groupTypes)) {
      const types = (resource?.groupTypes ?? step.desired.groupTypes) as string[]
      if (types.includes("Unified")) requireEvidence("microsoft365", "Microsoft 365 group restore has no matched complete live lifecycle.")
      if (types.includes("DynamicMembership")) requireEvidence("dynamic rule", "Dynamic rule restore remains blocked: paused fixture evidence does not establish safe future beneficiaries.")
    }
    if (intent.action === "member" && step.desired.present === false) {
      if (targetingUnknown) result.blocker = "Conditional Access group targeting could not be determined. TenuVault cannot remove this member. Review the policies and remove the member in Microsoft Entra."
      else if (included || excluded) result.blocker = "TenuVault does not remove members from Conditional Access targeted groups because membership changes can affect policy enforcement. Remove the member in Microsoft Entra."
    }
    if (excluded) requireEvidence("privileged-links", "Conditional Access excluded groups remain blocked: indirect security-response recovery is not admitted.")
    if (principal?.["@odata.type"] === "#microsoft.graph.group") requireEvidence("nested-links", "Nested group relationships have no live round trip or admitted indirect-beneficiary guard.")
    const missingPermission = permissionBlocker(step, result.roleAssignable)
    if (missingPermission) result.blocker ??= missingPermission
    return result
  }
  return {
    ids,
    token, authorization, type: folder => typeForFolder(folder)!, ...(scan ? { replacedReferences: scan } : {}), review,
    read: (step, id, readSignal) => retryReads || (readSignal && readSignal !== signal) ? directory9aIO(token, actor, safety, fetchImpl, scan, wait, readSignal ?? signal, false, onReadThrottled, authorization).read(step, id, readSignal) : read(step, id),
    locate: async (folder, sourceId) => {
      const path = `${folder === "Users" ? "users" : "groups"}/${identity(sourceId)}`
      const current = await request(path)
      if (current) { cloudObject(current); return { action: "update", current } }
      const deleted = await request(`directory/deletedItems/${identity(sourceId)}`)
      return deleted ? { action: "recycle", current: { ...deleted, restored: false } } : { action: "create", current: null }
    },
    findCreated: async (step, sent, readSignal) => {
      if (retryReads || (readSignal && readSignal !== signal)) return directory9aIO(token, actor, safety, fetchImpl, scan, wait, readSignal ?? signal, false, onReadThrottled, authorization).findCreated(step, sent, readSignal)
      if (step.directory?.action === "license") return []
      return (await find(step)).map(item => step.directory?.action === "invite" ? { id: item.id!, ...sent } : item)
    },
    references: async (step, current, desired, readSignal) => {
      if (retryReads || (readSignal && readSignal !== signal)) return directory9aIO(token, actor, safety, fetchImpl, scan, wait, readSignal ?? signal, false, onReadThrottled, authorization).references(step, current, desired, readSignal)
      requirePermissions(step)
      const result = await review(step)
      requirePermissions(step, result.roleAssignable)
      reviewBlocker(step, result)
      const refs = await safety(step, current, desired)
      if (step.directory?.principalId) refs.principals = [...refs.principals, step.directory.principalId]
      return refs
    },
    write: async (step, body, targetId, beforeSend, run, writeSignal, onUnapplied) => {
      if (retryReads || (writeSignal && writeSignal !== signal)) return directory9aIO(token, actor, safety, fetchImpl, scan, wait, writeSignal ?? signal, false, onReadThrottled, authorization).write(step, body, targetId, beforeSend, run, writeSignal, onUnapplied)
      return retryDirectoryWrite(async () => {
        if (signal?.aborted) throw new RestoreWriteDeferredError("The directory write was cancelled before sending.")
        requireRestoreActor(token, actor, authorization)
        if (restoreFingerprint(body) !== restoreFingerprint(step.desired)) throw new RestoreSafetyError("The directory write no longer matches its approved difference.")
        const type = typeForFolder(step.folder), row = restoreMatrixRow(step.folder)
        if (!type || restoreCapability(type) === "none" || !row || directoryAdmission(step)) throw new RestoreSafetyError(directoryAdmission(step) ?? DIRECTORY_9A_BLOCKER)
        requirePermissions(step)
        const result = await review(step)
        requirePermissions(step, result.roleAssignable)
        reviewBlocker(step, result)
        requireDirectoryApprovals(step, run, result.approvals)
        const admittedFields = step.folder === "Users" ? (step.directory?.action === "create" ? ["displayName", "mailNickname", "userPrincipalName", "accountEnabled"] : ["displayName"]) : ["description"]
        if (["create", "update"].includes(step.directory!.action) && !(step.folder === "Groups" && step.directory?.action === "create") && Object.keys(body).some(name => !admittedFields.includes(name))) throw new RestoreSafetyError("Only the live-verified directory metadata subset can be restored.")
        const action = step.directory!.action
        const path = target(step, targetId)
        let method = "PATCH", writePath = path, payload: Item | undefined = body
        if (action === "create" || action === "update") {
          let live: Item | null = null
          if (step.folder === "Groups" && action === "update") {
            live = await request(path)
            // A group that no longer resolves may still be replicating after our own create.
            if (!live) throw new DirectoryRequiredObjectAbsentError("The group is missing.", identity(targetId ?? step.targetId ?? step.sourceId))
          }
          const rebuilt = directoryPayload(step.folder, action, { ...live, ...body })
          // Only the projected supported properties may reach Graph.
          if (Object.keys(body).some(key => !(key in rebuilt) || JSON.stringify(body[key]) !== JSON.stringify(rebuilt[key]))) throw new RestoreSafetyError("Unsupported directory write property.")
          if (action === "create") { method = "POST"; writePath = folderPath(step); payload = step.folder === "Users" ? disabledUserBody(body) : body }
        } else if (action === "profile") {
          // Only the closed profile subset reaches Graph, and only for a user this tenant recreated.
          const allowed = profilePayload(body)
          if (step.folder !== "Users" || !Object.keys(body).length || Object.keys(body).some(key => JSON.stringify(body[key]) !== JSON.stringify(allowed[key]))) throw new RestoreSafetyError("Unsupported profile property.")
        } else if (action === "recycle") { method = "POST"; writePath = `${deletedItems}${identity(targetId ?? step.sourceId)}/restore`; payload = {} }
        else if (action === "invite") {
          if (body.sendInvitationMessage !== false || typeof body.invitedUserEmailAddress !== "string" || typeof body.inviteRedirectUrl !== "string") throw new RestoreSafetyError("A guest invitation needs its own reviewed address and redirect, without automatic email.")
          method = "POST"; writePath = "invitations"
        } else if (["member", "owner"].includes(action)) {
          const relation = action === "member" ? "members" : "owners", principalId = identity(step.directory!.principalId)
          if (body.principalId !== principalId || typeof body.present !== "boolean") throw new RestoreSafetyError("The relationship no longer matches its preview.")
          method = body.present ? "POST" : "DELETE"
          writePath = `${path}/${relation}/${body.present ? "" : principalId + "/"}$ref`
          payload = body.present ? { "@odata.id": root + "directoryObjects/" + principalId } : undefined
        } else if (action === "manager") {
          const principalId = identity(step.directory!.principalId)
          if (body.principalId !== principalId) throw new RestoreSafetyError("The manager no longer matches its preview.")
          method = "PUT"; writePath = `${path}/manager/$ref`; payload = { "@odata.id": root + "users/" + principalId }
        } else if (action === "license") {
          if (!Array.isArray(body.assignedLicenses) || body.assignedLicenses.length !== 1) throw new RestoreSafetyError("Review one license assignment per user and SKU.")
          const license = body.assignedLicenses[0] as Item
          identity(license?.skuId)
          if (!Array.isArray(license.disabledPlans) || license.disabledPlans.some(plan => !isGuid(plan))) throw new RestoreSafetyError("Invalid disabled license plans.")
          method = "POST"; writePath = `${path}/assignLicense`; payload = { addLicenses: [license], removeLicenses: [] }
        } else throw new RestoreSafetyError("Unsupported directory intent.")
        const response = await request(writePath, method, payload, async () => {
          const current = await read(step, targetId)
          if (restoreFingerprint(current) !== step.preview) {
            // A reviewed principal that no longer resolves may still be replicating after our own create.
            if (step.directory?.principalId && current?.principal === null) throw new DirectoryRequiredObjectAbsentError("The tenant changed before sending. Preview this item again.", step.directory.principalId)
            // An update target that no longer resolves may still be replicating after our own create.
            if (current === null && step.operation === "update" && targetId) throw new DirectoryRequiredObjectAbsentError("The tenant changed before sending. Preview this item again.", targetId)
            throw new RestoreSafetyError("The tenant changed before sending. Preview this item again.")
          }
          const fresh = await review(step, current)
          if (fresh.blocker) throw new RestoreSafetyError(fresh.blocker)
          requireDirectoryApprovals(step, run, fresh.approvals)
          const references = await safety(step, current, body)
          if (step.directory?.principalId) references.principals = [...references.principals, step.directory.principalId]
          guardRestoreItem(actor, step.folder, targetId, references, step.allowRemoval === true, guardedProtections(step))
          if (action !== "recycle" || current?.restored !== false) return
          const expected = step.folder === "Users" ? "user" : step.folder === "Groups" ? "group" : undefined
          if (expected && current["@odata.type"] === `#microsoft.graph.${expected}`) return expected
        }, beforeSend)
        const id = action === "invite" ? (response?.invitedUser as Item | undefined)?.id : response?.id ?? targetId
        return { id: identity(id) }
      }, onUnapplied, signal, wait)
    },
  }
}
