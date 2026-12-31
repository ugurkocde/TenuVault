import { DOMParser } from "@xmldom/xmldom"
import { createHmac } from "node:crypto"
import { SERVICE_REDACTED as hidden } from "../../shared/redaction"

// Explicit inventory. New Graph resource types require a decision about their public fields.
const classes = {
  configuration: `DeviceConfigurations ConfigurationPolicies GroupPolicyConfigurations ReusablePolicySettings
    HardwareConfigurations CompliancePolicies ComplianceSettingsPolicies CompliancePolicySettings EndpointSecurityIntents
    FeatureUpdateProfiles QualityUpdateProfiles QualityUpdatePolicies DriverUpdateProfiles PolicySets CloudPcProvisioningPolicies
    CloudPcUserSettings CloudPcAlertRules EnrollmentConfigurations AutopilotProfiles AppleEnrollmentProfiles AppleAutomatedEnrollment
    AndroidEnrollmentProfiles RemoteHelpSettings WindowsDataProcessorSettings DeviceCleanupRules MultiAdminApprovalPolicies`,
  application: `Apps AppConfigurationPolicies ManagedAppConfigurations AppProtectionIOS AppProtectionAndroid
    AppProtectionWindows WindowsInformationProtectionMdm`,
  opaque: `ImportedAdmxFiles ComplianceScripts PowerShellScripts ShellScripts CustomAttributeScripts Remediations
    IosProvisioningProfiles SModeSupplementalPolicies CloudPcNetworkConnections CloudPkiAuthorities TermsAndConditions
    MicrosoftTunnelConfigurations MicrosoftTunnelSites NotificationTemplates Branding DerivedCredentials ApplePushCertificate
    VppTokens CertificateConnectors MobileThreatDefenseConnectors DeviceManagementPartners ComplianceManagementPartners
    RemoteAssistancePartners ManagedGooglePlay TokenIssuancePolicies ClaimsMappingPolicies HomeRealmDiscoveryPolicies
    CertificateBasedAuthConfigurations CertificateBasedAuthPki HardwareOathDevices IdentityProviders CustomAuthenticationExtensions
    ApiConnectors LifecycleWorkflowCustomTaskExtensions TermsOfUseAgreements Applications ServicePrincipals`,
  inventory: `AppCategories AutopilotDevices CorporateDeviceIdentifiers DeviceCategories AssignmentFilters ScopeTags
    RoleDefinitions BuiltInRoleAssignments Users Groups EntraDevices OrgContacts OAuth2PermissionGrants`,
  directory: `NamedLocations AuthenticationStrengths ConditionalAccessPolicies AuthorizationPolicy SecurityDefaults
    AdminConsentRequestPolicy PermissionGrantPolicies PermissionGrantPreApprovalPolicies DefaultAppManagementPolicy
    AppManagementPolicies TokenLifetimePolicies ActivityBasedTimeoutPolicies DeviceRegistrationPolicy MdmEnrollmentPolicies
    MamEnrollmentPolicies DirectorySettings Organization EntraCompanyBranding Domains OnPremisesSynchronization
    AuthenticationMethodsPolicy AuthenticationFlowsPolicy AuthenticationContexts FederatedTokenValidationPolicy
    ContinuousAccessEvaluationPolicy GroupLifecyclePolicies OwnerlessGroupPolicy CrossTenantAccessPolicy CrossTenantAccessDefault
    CrossTenantAccessPartners CrossTenantAccessMtoTemplates ExternalIdentitiesPolicy B2bManagementPolicies UserFlows
    UserFlowAttributes AuthenticationEventsFlows AuthenticationEventListeners MultiTenantOrganization EntraRoleDefinitions
    EntraRoleAssignments RoleEligibilitySchedules RoleAssignmentSchedules RoleManagementPolicies RoleManagementPolicyAssignments
    PimGroupEligibilitySchedules PimGroupAssignmentSchedules PimAlertConfigurations AdministrativeUnits AttributeSets
    CustomSecurityAttributeDefinitions AccessPackageCatalogs AccessPackages AccessPackageAssignmentPolicies ConnectedOrganizations
    EntitlementManagementSettings AccessReviewDefinitions AccessReviewPolicy LifecycleWorkflows LifecycleWorkflowSettings`,
  groups: "assigned-groups.json",
  archive: "AuditEvents",
}
export const classification = new Map(Object.entries(classes).flatMap(([kind, names]) =>
  names.split(/\s+/).map(name => [name, kind] as const)))

const common = new Set(["id", "displayName", "name", "@odata.type", "createdDateTime", "lastModifiedDateTime", "groupId",
  "targetType", "type", "version", "format", "intent", "assignmentFilterId", "assignmentFilterType"])
const fields: Record<string, string[]> = {
  configuration: ["settingDefinitionId", "platforms", "technologies", "templateId", "roleScopeTagIds", "state"],
  application: ["platforms", "appConfigKey", "appConfigKeyType", "targetedMobileApps", "bundleId"],
  inventory: ["groupTypes", "appId", "userId", "roleDefinitionId", "scopeTagIds"],
  directory: ["state", "roleDefinitionId", "principalId", "groupTypes"],
  groups: ["capturedAt", "groupTypes", "membershipRuleProcessingState"],
  archive: ["from", "to", "activityDateTime", "activityType", "activityResult", "category", "componentName", "correlationId"],
}
const opaque = /password|secret|credential|token|command|script|certificate|privatekey|payload|content|encoded|blob|bytes|xml|json|url|proxy|passphrase|appConfigKeyValue|^value$|^data$/i
const unsafeText = /:\/\/|\bBearer\s|-----BEGIN|\beyJ[\w-]+\.|[\r\n]|[<>{}]|(?:password|token|secret)\s*[:=]/i

export function fingerprint(key: Buffer, value: string) {
  const mac = createHmac("sha256", key).update(value)
  return value.length === 22 ? mac.digest("base64").slice(0, 22) : mac.digest("hex")
}

export function publicName(value: unknown) {
  return typeof value === "string" && !unsafeText.test(value) ? value : hidden
}

export function indexEntry(row: Record<string, unknown>, key: Buffer) {
  const result: Record<string, unknown> = {}
  for (const [field, value] of Object.entries(row)) {
    if (field === "file" || field === "id" || field === "secretsMasked" && typeof value === "boolean") result[field] = value
    else if (field === "displayName") result[field] = publicName(value)
    else if (/^(sha256|hash\w*)$/.test(field) && typeof value === "string") result[field] = fingerprint(key, value)
  }
  return result
}

// Only expose the container format of a recognized structured payload. Neither
// element names nor JSON property names are trusted in application-defined data.
function structured(value: unknown) {
  if (typeof value !== "string" || value.length > 256 * 1024) return hidden
  try {
    let source = value.trim()
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(source)) source = new TextDecoder("utf8", { fatal: true }).decode(Buffer.from(source, "base64")).trim()
    if (/^[{[]/.test(source) && typeof JSON.parse(source) === "object") return { format: "json", content: hidden }
    if (source.startsWith("<") && !/<!DOCTYPE|<!ENTITY/i.test(source)) {
      const doc = new DOMParser({ onError: () => { throw new Error() } }).parseFromString(source, "text/xml")
      if (doc.documentElement) return { format: "xml", content: hidden }
    }
  } catch { /* Unsupported encodings and malformed documents are opaque. */ }
  return hidden
}

export function projectSnapshot(folder: string, input: unknown, key: Buffer, relation = false): unknown {
  const kind = classification.get(folder) ?? "opaque"
  const allowed = new Set([...common, ...fields[kind] ?? []])
  function visit(value: unknown, field: string, depth: number, presentation = false): unknown {
    if (depth > 48) return hidden
    if (value === null) return null
    if (Array.isArray(value)) return value.map(item => visit(item, field, depth + 1, presentation))
    if (typeof value !== "object") {
      if (typeof value === "boolean") return value
      if (typeof value === "number") return ["count", "shards", "version"].includes(field) ? value : hidden
      return allowed.has(field) ? publicName(value) : hidden
    }
    const row = value as Record<string, unknown>
    const ref = row.format === "sorted-id-shards-v1" || row.format === "sorted-object-shards-v1"
    return Object.fromEntries(Object.entries(row).map(([name, child]) => {
      if (presentation && name === "name") return [name, hidden]
      if (name === "hash" && ref && typeof child === "string") return [name, fingerprint(key, child)]
      if (kind === "archive" && depth === 0 && name === "value") return [name, visit(child, name, 1)]
      if (kind === "groups" && depth === 0 && name === "groups" && child && typeof child === "object") {
        return [name, Object.fromEntries(Object.entries(child).map(([id, group]) => [id, visit(group, "", 1)]))]
      }
      if (unsafeText.test(name)) return [hidden, hidden]
      if (kind === "application" && /^(encodedSettingXml|payloadJson|appConfigKeyValue|value)$/i.test(name)) return [name, structured(child)]
      if (opaque.test(name) || row.isEncrypted === true && name !== "id") return [name, hidden]
      return [name, visit(child, name, depth + 1, presentation || name === "presentationValues")]
    }))
  }
  return visit(input, relation ? "id" : "", 0)
}
