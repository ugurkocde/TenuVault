import { INTUNE_TYPES, type IntuneType, type Item } from "../../shared/intune/registry"
import { graphVersion, readObject, listPath } from "../../shared/intune/read"
import { graphContinuation } from "../../shared/graph-continuation"
import { replacedReferenceReport, type RestoreMapping, type ReplacedReference } from "../../shared/intune/restore-references"
import { safetyReader } from "./safety-reader"
import { DEFAULT_SELECTION, disabledFolders, type ServiceSelection } from "../../shared/services/modules"

export const REFERENCE_SCAN_BUDGET = { requests: 500, milliseconds: 30_000, bytes: 16 * 1024 * 1024 } as const
// These policy payloads can embed directory IDs in settings or configuration values. Other
// policies need only their targeting and scope fields, never scripts, images or secret sub-reads.
const configuration = new Set(["DeviceConfigurations", "ConfigurationPolicies", "GroupPolicyConfigurations", "ReusablePolicySettings", "CompliancePolicies", "ComplianceSettingsPolicies", "EndpointSecurityIntents", "AppConfigurationPolicies", "ManagedAppConfigurations", "AppProtectionIOS", "AppProtectionAndroid", "AppProtectionWindows", "PolicySets", "EnrollmentConfigurations", "ConditionalAccessPolicies"])
// These resources contain location ranges, method combinations, labels, token metadata or
// notification text rather than references to restorable directory objects.
export const REFERENCE_SCAN_EXCLUDED = new Set(["CloudPkiAuthorities", "AppCategories", "DeviceCategories", "NamedLocations", "AuthenticationStrengths", "DeviceCleanupRules", "AndroidEnrollmentProfiles", "NotificationTemplates", "AssignmentFilters", "BuiltInRoleAssignments"])
const referenceExtras = new Set(["enrollmentProfiles", "assignments", "definitionValues", "settings", "roleAssignments", "relationships", "scheduledActionsForRule"])
const referenceFields = ["enrollmentProfiles", "roleScopeTagIds", "assignments", "groupAssignments", "apps", "conditions", "grantControls", "sessionControls", "members", "scopeMembers", "resourceScopes", "approverGroupIds", "roleAssignments", "relationships", "azureActiveDirectoryDeviceId"]

/** Count bytes as they arrive, so a large answer is cancelled at the budget instead of buffered first. */
async function readWithin(response: Response, allowance: number): Promise<string> {
  if (!response.body) return ""
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > allowance) {
      await reader.cancel().catch(() => {})
      throw new Error("Reference scan size budget exceeded")
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString("utf8")
}

/** The types to look through. An optional product the token cannot read is left out instead of ending the scan. */
export function referenceScanTypes(selection: ServiceSelection = DEFAULT_SELECTION, readable: (folder: string) => boolean = () => true): IntuneType[] {
  const disabled = new Set(disabledFolders(selection))
  return INTUNE_TYPES.filter(type => type.restoreSafety !== "identity" && !type.singleton && !type.staticIds
    && !REFERENCE_SCAN_EXCLUDED.has(type.folder) && !(type.optionalAvailabilityReason && (disabled.has(type.folder) || !readable(type.folder))))
}

export interface ReferenceScanOptions { signal?: AbortSignal; requests?: number; milliseconds?: number; bytes?: number; types?: readonly IntuneType[] }

/** Keep matches from each policy, then release its payload. Incomplete or cancelled scans throw. */
export async function referenceMatches(token: string, mappings: readonly RestoreMapping[], fetchImpl: typeof fetch = fetch, options: ReferenceScanOptions = {}): Promise<ReplacedReference[]> {
  const expires = Date.now() + (options.milliseconds ?? REFERENCE_SCAN_BUDGET.milliseconds)
  const deadline = AbortSignal.timeout(options.milliseconds ?? REFERENCE_SCAN_BUDGET.milliseconds)
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
  let requests = 0, bytes = 0, refused = false
  const check = () => { signal.throwIfAborted(); if (Date.now() >= expires) throw new Error("Reference scan time budget exceeded") }
  const boundedFetch: typeof fetch = async (input, init) => {
    check()
    if (++requests > (options.requests ?? REFERENCE_SCAN_BUDGET.requests)) throw new Error("Reference scan request budget exceeded")
    const requestSignal = init?.signal ? AbortSignal.any([signal, init.signal]) : signal
    // Race even an injected transport that fails to honor cancellation. No more requests follow it.
    let abort!: () => void
    const cancelled = new Promise<never>((_resolve, reject) => { abort = () => reject(signal.reason); signal.addEventListener("abort", abort, { once: true }) })
    try {
      const response = await Promise.race([fetchImpl(input, { ...init, signal: requestSignal }), cancelled])
      refused = response.status === 403
      const body = await Promise.race([readWithin(response, (options.bytes ?? REFERENCE_SCAN_BUDGET.bytes) - bytes), cancelled])
      bytes += Buffer.byteLength(body)
      check()
      return new Response(body || null, { status: response.status, headers: response.headers })
    } finally { signal.removeEventListener("abort", abort) }
  }
  const matches: ReplacedReference[] = []
  for (const type of options.types ?? referenceScanTypes()) {
    check()
    const full = configuration.has(type.folder)
    const expanded = (type.expand ?? "").split(",").filter(property => /^(assignments|apps|items|settings)(?:$|\()/.test(property)).join(",")
    const scanType: IntuneType = { ...type, expand: expanded || undefined, secrets: undefined, extras: type.extras?.filter(extra => referenceExtras.has(extra.property)) }
    const reader = safetyReader(token, boundedFetch, graphVersion(type), type.headers)
    const root = `https://graph.microsoft.com/${graphVersion(type)}/`
    const start = root + listPath(type)
    let next: string | undefined = start
    const seen = new Set<string>()
    while (next) {
      check()
      let page: Item
      try {
        page = await reader.get(graphContinuation(start, next, seen, type.filter))
      } catch (error) {
        // Without a license there is nothing of the optional product to look through.
        if (type.optionalAvailabilityReason && next === start && refused) break
        throw error
      }
      if (!Array.isArray(page.value)) throw new Error("Reference scan returned an incomplete collection")
      for (const item of page.value) {
        check()
        if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.id !== "string" || !item.id) throw new Error("Reference scan returned a policy without an ID")
        // Polymorphic configuration needs its detail shape. Assignment-only types select no
        // script or binary content. The backup descriptors supply the supported sub-resources.
        const snapshot = type.listOnly ? item : await readObject(full ? scanType : { ...scanType, select: ["id", ...referenceFields.filter(key => key in item && !["assignments", "apps"].includes(key))].join(",") }, item.id, reader)
        const referenceSnapshot = full ? snapshot : Object.fromEntries(referenceFields.filter(key => key in snapshot).map(key => [key, snapshot[key]!]))
        matches.push(...replacedReferenceReport([{ path: `${type.folder}/${item.id}`, snapshot: referenceSnapshot }], mappings))
      }
      if (page["@odata.nextLink"] !== undefined && typeof page["@odata.nextLink"] !== "string") throw new Error("Invalid reference continuation")
      next = page["@odata.nextLink"] as string | undefined
    }
  }
  check()
  return matches
}
