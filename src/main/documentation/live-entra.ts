import type { DocumentSection } from "../../shared/documentation"
import type { Item } from "../../shared/intune/registry"
import { isGuid } from "../../shared/security"
import { add, application, enterprise, graphAppId, record, safe, scheduleFields, targetSummary, trustFields, warn, type Fields } from "./live-entra-fields"
import type { LiveReader } from "./live-reader"
import { projectSections, strengthDetails } from "./projection"

const groups = "groups?$select=id,displayName,isAssignableToRole&$count=true&$filter="
const roleGroups = groups + "isAssignableToRole eq true"
const locations = "identity/conditionalAccess/namedLocations"
const strengths = "identity/conditionalAccess/authenticationStrength/policies"
const terms = "identityGovernance/termsOfUse/agreements"
const roles = "roleManagement/directory/roleDefinitions?$select=id,displayName,isBuiltIn,isEnabled,templateId"
const entitlement = "identityGovernance/entitlementManagement/"
const crossTenant = "policies/crossTenantAccessPolicy/"

function failure(error: unknown) {
  const status = record(error)?.status
  return status === 401 || status === 403 ? "Access denied by Microsoft Graph." : "Microsoft Graph could not return this configuration."
}

export async function collectEntra(reader: LiveReader): Promise<DocumentSection[]> {
  const { signal } = reader
  const sections: DocumentSection[] = []
  const jobs: Array<() => Promise<void>> = []
  const active = new Set<DocumentSection>()
  let completed = 0
  // Share dependency reads only within this collection, including failures.
  const reads = new Map<string, Promise<Item[]>>()
  function list(path: string) {
    signal.throwIfAborted()
    let request = reads.get(path)
    if (!request) {
      // Graph PIM rejects the wildcard language sent by some HTTP clients.
      const headers: Record<string, string> = { "Accept-Language": "en-US" }
      if (path === strengths) headers.Prefer = "include-unknown-enum-members"
      if (path.startsWith(groups)) headers.ConsistencyLevel = "eventual"
      request = reader.list(path, { headers })
      if ([roleGroups, locations, strengths, terms, roles].includes(path)) reads.set(path, request)
    }
    return request
  }
  function section(folder: string, label: string, collect: (section: DocumentSection) => Promise<void>) {
    const result: DocumentSection = { folder, label, status: "complete", warnings: [], items: [] }
    // Inventories and policy summaries intentionally project selected fields.
    // Conditional Access and strengths have their own coverage checks.
    if (folder !== "ConditionalAccessPolicies" && folder !== "AuthenticationStrengths") result.selectedFieldsOnly = true
    sections.push(result)
    jobs.push(async () => {
      signal.throwIfAborted()
      active.add(result)
      reader.progress({ label, completed, total: sections.length })
      try {
        await collect(result)
      } catch (error) {
        signal.throwIfAborted()
        warn(result, failure(error))
        if (!result.items.length) result.status = "unavailable"
      }
      signal.throwIfAborted()
      active.delete(result)
      // Another worker may still be collecting an earlier section.
      completed++
      const current = active.values().next().value ?? sections[completed]
      reader.progress({ label: current?.label ?? label, completed, total: sections.length })
    })
  }
  function inventory(folder: string, label: string, path: string, fields: Fields, name = "displayName", key = "id") {
    section(folder, label, async result => {
      for (const row of await list(path)) add(result, row, fields, row[name], row[key])
    })
  }
  function singleton(folder: string, label: string, path: string, fields: Fields) {
    section(folder, label, async result => {
      const row = await reader.get(path)
      if (!Object.keys(fields).some(path => row[path.split(".")[0]!] != null)) warn(result)
      add(result, row, fields, label, folder)
    })
  }

  section("ConditionalAccessPolicies", "Conditional Access policies", async result => {
    // v1.0 can omit token protection, continuous access evaluation and other
    // controls. Do not retry with a schema that silently drops restrictions.
    const policies = await reader.list("identity/conditionalAccess/policies", {
      version: "beta", headers: { Prefer: "include-unknown-enum-members" },
    })
    if (!policies.length) return
    const snapshots = new Map([["ConditionalAccessPolicies", policies]])
    const ids = new Set<string>()
    for (const policy of policies) {
      const users = record(record(policy.conditions)?.users)
      for (const targets of [users?.includeGroups, users?.excludeGroups]) {
        if (Array.isArray(targets)) for (const id of targets) if (isGuid(id)) ids.add(id.toLowerCase())
      }
    }
    // Query only referenced groups, in batches within Graph's IN clause limit.
    const targets = [...ids]
    const resolved: Item[] = []
    for (let i = 0; i < targets.length; i += 12) {
      const batch = targets.slice(i, i + 12)
      try {
        const rows = await list(groups + "id in (" + batch.map(id => "'" + id + "'").join(",") + ")")
        for (const row of rows) if (isGuid(row.id) && batch.includes(row.id.toLowerCase())) resolved.push(row)
      } catch (error) {
        signal.throwIfAborted()
        warn(result, failure(error))
        break
      }
    }
    if (resolved.length !== ids.size) warn(result)
    snapshots.set("Groups", resolved)
    const references = { NamedLocations: locations, AuthenticationStrengths: strengths, TermsOfUseAgreements: terms, DirectoryRoleTemplates: roles }
    for (const [folder, path] of Object.entries(references)) {
      try {
        const rows = await list(path)
        // Conditional Access targets built-in role templates, not tenant roles.
        snapshots.set(folder, path !== roles ? rows : rows.filter(row => row.isBuiltIn === true)
          .map(row => ({ id: row.templateId ?? row.id ?? null, displayName: row.displayName ?? null })))
      } catch {
        // The corresponding section reports the failure. Keep policy IDs visible.
        signal.throwIfAborted()
      }
    }
    const projected = await projectSections({ snapshots, groupNames: new Map(), signal, live: true })
    const ca = projected.sections.find(s => s.folder === result.folder)
    if (!ca) throw Error("Conditional Access projection unavailable")
    result.items = ca.items
    for (const warning of ca.warnings) warn(result, warning)
  })
  inventory("NamedLocations", "Named locations", locations, {
    isTrusted: "Trusted", "ipRanges[]": "IP range count", "countriesAndRegions[]": "Country and region count",
    includeUnknownCountriesAndRegions: "Include unknown countries and regions", countryLookupMethod: "Lookup method",
  })
  section("AuthenticationStrengths", "Authentication strengths", async result => {
    for (const row of await list(strengths)) {
      const item = add(result, row, {
        policyType: "Policy type", requirementsSatisfied: "Requirements satisfied", "allowedCombinations[]": "Allowed combination count",
      })
      if (!item) continue
      strengthDetails(row, (label, value, meta) => item.fields.push({ label, value, ...meta }), () => warn(result), true)
    }
  })
  inventory("TermsOfUseAgreements", "Terms of use", terms, {
    isViewingBeforeAcceptanceRequired: "Viewing required", isPerDeviceAcceptanceRequired: "Per-device acceptance",
    userReacceptRequiredFrequency: "Reacceptance interval", "termsExpiration.startDateTime": "Expiration start",
    "termsExpiration.frequency": "Expiration interval",
  })

  section("DirectoryRoleAssignments", "Directory role assignments and custom roles", async result => {
    // Directory role assignments reject an explicit $select of appScopeId.
    // Use the default scope fields and project only the identifiers below.
    const assignments = await list("roleManagement/directory/roleAssignments")
    let definitions: Item[] = []
    try {
      definitions = await list(roles)
    } catch (error) {
      signal.throwIfAborted()
      warn(result, failure(error))
    }
    const byRole = new Map<string, Item[]>()
    for (const assignment of assignments) {
      const id = safe(assignment.roleDefinitionId)
      if (!id) { warn(result); continue }
      const entries = byRole.get(id) ?? []
      entries.push(assignment)
      byRole.set(id, entries)
    }
    const known = new Map(definitions.map(role => [safe(role.id), role]))
    for (const [id, role] of known) if (role.isBuiltIn === false && !byRole.has(id)) byRole.set(id, [])
    for (const [id, entries] of byRole) {
      const role = known.get(id) ?? { id }
      const item = add(result, role, { isBuiltIn: "Built-in role", isEnabled: "Enabled" })
      if (!item) continue
      item.fields.push({ label: "Assignments", value: String(entries.length) })
      for (const entry of entries) {
        const principal = safe(entry.principalId)
        const scope = safe(entry.directoryScopeId || entry.appScopeId)
        if (!principal || !scope) warn(result)
        if (principal) item.assignments.push(principal + " · " + (scope === "/" ? "Tenant" : scope || "Unknown scope"))
      }
    }
  })
  section("AppRegistrations", "App registrations", async result => {
    const path = "applications?$select=id,appId,displayName,signInAudience,publisherDomain,web,spa,publicClient,isFallbackPublicClient,requiredResourceAccess"
    const apps = await list(path)
    const permissions = new Map<string, string>()
    if (apps.some(app => Array.isArray(app.requiredResourceAccess) &&
        app.requiredResourceAccess.some(api => record(api)?.resourceAppId === graphAppId))) {
      try {
        const graph = await reader.get("servicePrincipals(appId='" + graphAppId + "')?$select=appRoles,oauth2PermissionScopes")
        for (const collection of [graph.appRoles, graph.oauth2PermissionScopes]) {
          if (!Array.isArray(collection)) continue
          for (const permission of collection) {
            const id = safe(record(permission)?.id)
            const name = safe(record(permission)?.value)
            if (id && /^[a-z0-9._-]+$/i.test(name)) permissions.set(id, name)
          }
        }
      } catch {
        // The permission IDs are authoritative even without service principal access.
        signal.throwIfAborted()
      }
    }
    for (const row of apps) application(result, row, permissions)
  })
  section("EnterpriseApplications", "Enterprise applications (default Microsoft services omitted)", async result => {
    const path = "servicePrincipals?$select=id,appId,displayName,servicePrincipalType,accountEnabled,appRoleAssignmentRequired,preferredSingleSignOnMode,signInAudience,publisherName,appOwnerOrganizationId&$top=999"
    for (const row of await list(path)) enterprise(result, row, reader.tenantId)
  })
  for (const [folder, label, path] of [
    ["ClaimsMappingPolicies", "Claims mapping policies", "claimsMappingPolicies"],
    ["TokenLifetimePolicies", "Token lifetime policies", "tokenLifetimePolicies"],
    ["TokenIssuancePolicies", "Token issuance policies", "tokenIssuancePolicies"],
  ] as const) {
    inventory(folder, label, "policies/" + path, { isOrganizationDefault: "Organization default", "definition[]": "Definition count" })
  }
  inventory("PermissionGrantPolicies", "Permission grant policies", "policies/permissionGrantPolicies",
    { "includes[]": "Include conditions", "excludes[]": "Exclude conditions" })
  singleton("AdminConsentRequestPolicy", "Admin consent requests", "policies/adminConsentRequestPolicy", {
    isEnabled: "Enabled", notifyReviewers: "Notify reviewers", remindersEnabled: "Reminders",
    requestDurationInDays: "Request duration (days)", "reviewers[]": "Reviewer count",
  })
  inventory("AccessPackages", "Access packages", entitlement + "accessPackages", {
    catalogId: "Catalog ID", isHidden: "Hidden", isRoleScopesVisible: "Role scopes visible", createdDateTime: "Created",
  })
  inventory("AccessPackageCatalogs", "Access package catalogs", entitlement + "accessPackageCatalogs", {
    catalogType: "Type", catalogStatus: "Status", isExternallyVisible: "Externally visible",
  })
  inventory("ConnectedOrganizations", "Connected organizations", entitlement + "connectedOrganizations", {
    state: "State", "identitySources[]": "Identity sources", createdDateTime: "Created",
  })
  inventory("AccessReviews", "Access reviews", "identityGovernance/accessReviews/definitions", {
    status: "Status", "reviewers[]": "Reviewer count", "settings.instanceDurationInDays": "Duration (days)",
    "settings.recurrence.pattern.type": "Recurrence", "settings.autoApplyDecisionsEnabled": "Apply decisions automatically",
    "settings.defaultDecision": "Default decision", "settings.justificationRequiredOnApproval": "Approval justification required",
    "settings.mailNotificationsEnabled": "Mail notifications", "settings.reminderNotificationsEnabled": "Reminders",
  })
  for (const [kind, label] of [["Eligibility", "eligibility"], ["Assignment", "assignment"]] as const) {
    section("PimRole" + kind + "Schedules", "PIM role " + label + " schedules", async result => {
      const schedules = await list("roleManagement/directory/role" + kind + "Schedules?$expand=roleDefinition")
      for (const row of schedules) add(result, row, scheduleFields, record(row.roleDefinition)?.displayName ?? row.roleDefinitionId)
    })
    section("PimGroup" + kind + "Schedules", "PIM " + label + " schedules for role-assignable groups", async result => {
      let successful = 0
      for (const group of await list(roleGroups)) {
        if (group.isAssignableToRole !== true) continue
        if (!isGuid(group.id)) { warn(result); continue }
        try {
          const rows = await list("identityGovernance/privilegedAccess/group/" + label + "Schedules?$filter=groupId eq '" + group.id + "'")
          successful++
          for (const row of rows) add(result, row, scheduleFields, group.displayName)
        } catch (error) {
          signal.throwIfAborted()
          warn(result, failure(error))
        }
      }
      if (!successful && result.warnings.length) result.status = "unavailable"
    })
  }

  inventory("TenantProperties", "Tenant properties", "organization?$select=id,displayName,countryLetterCode,tenantType,onPremisesSyncEnabled,preferredLanguage,verifiedDomains", {
    countryLetterCode: "Country", tenantType: "Tenant type", onPremisesSyncEnabled: "Directory synchronization",
    preferredLanguage: "Preferred language", "verifiedDomains[]": "Verified domains",
  })
  inventory("CustomDomains", "Domains", "domains", {
    isDefault: "Default", isInitial: "Initial", isVerified: "Verified", authenticationType: "Authentication", isRoot: "Root domain",
  }, "id")
  inventory("AdministrativeUnits", "Administrative units", "directory/administrativeUnits?$select=id,displayName,visibility,membershipType,membershipRuleProcessingState,isMemberManagementRestricted", {
    visibility: "Visibility", membershipType: "Membership", membershipRuleProcessingState: "Rule processing",
    isMemberManagementRestricted: "Restricted management",
  })
  singleton("SecurityDefaults", "Security defaults", "policies/identitySecurityDefaultsEnforcementPolicy", { isEnabled: "Enabled" })
  section("AuthenticationMethodsPolicy", "Authentication methods policy", async result => {
    const policy = await reader.get("policies/authenticationMethodsPolicy")
    const item = add(result, policy, {
      policyMigrationState: "Migration state", "registrationEnforcement.authenticationMethodsRegistrationCampaign.state": "Registration campaign",
      "systemCredentialPreferences.state": "System-preferred authentication", "reportSuspiciousActivitySettings.state": "Report suspicious activity",
    }, result.label, result.folder)
    if (!item || !Array.isArray(policy.authenticationMethodConfigurations)) return warn(result)
    if (policy["authenticationMethodConfigurations@odata.nextLink"]) warn(result)
    for (const raw of policy.authenticationMethodConfigurations) {
      const method = record(raw)
      const id = typeof method?.id === "string" && safe(method.id)
      const state = typeof method?.state === "string" && safe(method.state)
      if (!id || !state) { warn(result); continue }
      item.fields.push({ label: id, value: state })
      for (const [key, label] of [["includeTargets", "Included targets"], ["excludeTargets", "Excluded targets"]] as const) {
        const targets = method?.[key]
        if (targets == null) continue
        if (Array.isArray(targets)) item.fields.push({ label: id + " · " + label, value: targetSummary(targets, "id") })
        else warn(result)
      }
    }
  })
  section("AuthorizationPolicy", "Authorization policy", async result => {
    // The beta endpoint returns a collection. v1.0 returns the tenant singleton.
    const policy = await reader.get("policies/authorizationPolicy", { version: "v1.0" })
    const item = add(result, policy, {
      allowInvitesFrom: "Who can invite guests", guestUserRoleId: "Guest role ID",
      allowedToSignUpEmailBasedSubscriptions: "Email subscription sign-up", allowedToUseSSPR: "Self-service password reset",
      allowEmailVerifiedUsersToJoinOrganization: "Allow email-verified users to join", blockMsolPowerShell: "Block MSOnline PowerShell",
      "defaultUserRolePermissions.allowedToCreateApps": "Users can register applications",
      "defaultUserRolePermissions.allowedToCreateSecurityGroups": "Users can create security groups",
      "defaultUserRolePermissions.allowedToCreateTenants": "Users can create tenants",
      "defaultUserRolePermissions.allowedToReadBitlockerKeysForOwnedDevice": "Users can read BitLocker keys for owned devices",
      "defaultUserRolePermissions.allowedToReadOtherUsers": "Users can read other users",
      "defaultUserRolePermissions.permissionGrantPoliciesAssigned[]": "Assigned permission grant policies (count)",
    }, result.label, result.folder)
    if (!item?.fields.length || !policy.allowInvitesFrom || !record(policy.defaultUserRolePermissions)) warn(result)
  })
  inventory("SubscribedSkus", "License subscriptions", "subscribedSkus", {
    capabilityStatus: "Status", consumedUnits: "Consumed", "prepaidUnits.enabled": "Enabled", "prepaidUnits.suspended": "Suspended",
    "prepaidUnits.warning": "In warning state", "servicePlans[]": "Service plan count",
  }, "skuPartNumber")
  singleton("CrossTenantAccessDefault", "Default cross-tenant access", crossTenant + "default", trustFields)
  inventory("CrossTenantAccessPartners", "Cross-tenant access partners", crossTenant + "partners", {
    ...trustFields, isServiceProvider: "Service provider", isInMultiTenantOrganization: "In multi-tenant organization",
  }, "tenantId", "tenantId")
  inventory("IdentityProviders", "External identity providers", "identity/identityProviders", {
    identityProviderType: "Provider type", isEnabled: "Enabled", domainName: "Domain",
  })

  // Each worker issues at most one Graph request at a time. Preserve declaration order.
  async function worker() {
    for (let job = jobs.shift(); job; job = jobs.shift()) await job()
  }
  await Promise.all([worker(), worker(), worker()])
  signal.throwIfAborted()
  return sections
}
