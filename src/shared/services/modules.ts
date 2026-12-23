/**
 * The services TenuVault backs up and restores, each with the Microsoft Graph permissions it needs.
 *
 * A module groups registry folders under one service (Intune, Entra Conditional Access and Entra ID). Backup and restore have separate permission sets, so an app
 * registration can be consented for reading a service without being able to change it. The
 * permission check compares these requirements with the permissions in the token TenuVault already
 * holds; it never asks for consent or calls Graph itself.
 *
 * Pure, so the main process, the API routes and tests evaluate the same rules.
 */

import { area, part, type FolderPermissions, type Need, type PermissionArea, type Requirement, type SignInMode } from "./areas"
import { enrollmentPolicy, expandedEntraScope } from "../intune/entra-scope"
import { ENTRA_AREAS } from "./entra"
import { isTenuVaultApp } from "../tenant-connection"

export type { AnyOf, FolderPermissions, Need, PermissionArea, Requirement, SignInMode } from "./areas"

export type ModuleId = "intune" | "conditionalAccess" | "entra"

/**
 * What TenuVault asks for when a service is set up for a tenant: read access for backups, or read and
 * write access so it can also restore. It only shapes the permissions requested at setup. It never
 * decides whether a backup or a restore runs: the permissions in the token do.
 */
export type AccessLevel = "backup" | "restore"

/**
 * The app registration a module uses. Every tenant has one today ("default", the app the admin signs
 * in with); modules carry the reference so a later version can map a service to its own app
 * registration, for example one owned by the identity team for Entra.
 */
export type ConnectionId = "default"

export interface ServiceModule {
  id: ModuleId
  label: string
  description: string
  /** The admin can turn the service on or off for a tenant. */
  switchable: boolean
  /**
   * On for a tenant that has made no choice. Intune is, as it always was backed up; the other services
   * start off, so an update never adds a service to backups unasked.
   */
  defaultOn: boolean
  /**
   * The permissions in the token are checked before a folder of the service is read or written, so a
   * missing permission is named up front. Intune has no service-wide pre-check. Individual parts
   * can opt into their own checks.
   */
  precheck: boolean
  /**
   * A read Microsoft refuses or throttles ends the type it belongs to, and the backup goes on. The
   * endpoints of Entra ID refuse on their own: for a product the tenant has no license
   * for, a role the account lacks, or a setting only a signed-in admin can read. Off for Intune and
   * Conditional Access, whose refusals keep ending a backup as they always have: there a refused
   * read means the sign-in or its role is gone, which fails every read after it.
   */
  isolated: boolean
  /**
   * The access level a tenant has for the service until the admin chooses another. Backup for every
   * service: setup asks for backup access only, and restore permissions are requested at the first
   * restore. It is also the level of a tenant connected before 0.6, which stored none, so its
   * sign-in, switch and check never ask for or require write permissions. A registration that
   * already holds them still restores, since the token decides what runs.
   */
  defaultAccess: AccessLevel
  areas: readonly PermissionArea[]
  /** Admin roles that can use the module. Shown as guidance: tokens do not reliably list roles. */
  roles: string
  /**
   * The delegated Microsoft Graph permissions to add for restores when the setup script does not grant
   * them by default, with their IDs (verified against the Microsoft Graph service principal), and the
   * setup script switch that adds them to a new app registration. Re-running the script always creates
   * a new app registration, so an existing one is changed in Entra or with the Azure CLI instead.
   */
  restoreAccess?: { permissions: ReadonlyArray<{ name: string; id: string }>; newSetupSwitch: string }
  /**
   * A Microsoft Graph beta path of one small read that only an account with access to the service can
   * make. Restore history opens after it succeeds, so a stored sign-in alone does not show it.
   */
  accessProbe?: string
  /**
   * A Microsoft Graph beta path of one small read that shows a Backup Reader's token works for the
   * service, with the application permission the read needs.
   */
  readerProbe?: { path: string; role: string }
}

/**
 * Folders of Intune that one permission family covers: Read.All or ReadWrite.All backs them up,
 * ReadWrite.All restores them, and the Backup Reader gets Read.All.
 */
const intune = (family: string, folders: readonly string[], options: Parameters<typeof part>[4] = {}) =>
  part(folders, [[`${family}.Read.All`, `${family}.ReadWrite.All`]], [[`${family}.Read.All`]], [[`${family}.ReadWrite.All`]], options)

export const OMA_SECRET_RESTORE_SCOPE = "DeviceManagementConfiguration.ReadWrite.All"

export const MODULES: readonly ServiceModule[] = [
  {
    id: "intune",
    label: "Intune",
    description: "Device configuration, compliance, endpoint security, apps, scripts, enrollment and tenant administration.",
    switchable: true,
    defaultOn: true,
    precheck: false,
    isolated: false,
    defaultAccess: "backup",
    roles: "Intune Administrator, or an Intune role that covers the policies you back up and restore.",
    accessProbe: "deviceManagement/deviceCategories?$top=1&$select=id",
    readerProbe: { path: "deviceManagement/deviceCompliancePolicies?$top=1&$select=id", role: "DeviceManagementConfiguration.Read.All" },
    areas: [
      area({ id: "configuration", label: "Configuration and compliance" }, [
        intune("DeviceManagementConfiguration", [
          "DeviceConfigurations", "ConfigurationPolicies", "GroupPolicyConfigurations", "ReusablePolicySettings", "HardwareConfigurations",
          "CompliancePolicies", "ComplianceSettingsPolicies", "CompliancePolicySettings", "EndpointSecurityIntents",
          "FeatureUpdateProfiles", "QualityUpdateProfiles", "QualityUpdatePolicies", "DriverUpdateProfiles",
          "AssignmentFilters", "NotificationTemplates", "ImportedAdmxFiles",
        ]),
      ]),
      area({ id: "apps", label: "Apps and app protection" }, [
        intune("DeviceManagementApps", [
          "AppCategories", "Apps", "IosProvisioningProfiles", "AppConfigurationPolicies", "ManagedAppConfigurations",
          "AppProtectionIOS", "AppProtectionAndroid", "AppProtectionWindows", "WindowsInformationProtectionMdm", "SModeSupplementalPolicies",
        ]),
        intune("DeviceManagementConfiguration", ["PolicySets"], { backupPrecheck: true, restorePrecheck: true }),
      ]),
      area({ id: "enrollment", label: "Enrollment and branding" }, [
        // Derived credential settings share the family: Microsoft documents DeviceManagementServiceConfig for them.
        intune("DeviceManagementServiceConfig", ["EnrollmentConfigurations", "AutopilotProfiles", "AutopilotDevices", "CorporateDeviceIdentifiers", "AppleEnrollmentProfiles", "AppleAutomatedEnrollment", "AndroidEnrollmentProfiles", "TermsAndConditions", "Branding", "DerivedCredentials"]),
      ]),
      area({ id: "scripts", label: "Scripts and remediations" }, [
        intune("DeviceManagementScripts", ["PowerShellScripts", "ShellScripts", "CustomAttributeScripts", "Remediations", "ComplianceScripts"]),
      ]),
      // These types use permission families the other Intune areas already request.
      area({ id: "connectors", label: "Connectors and tokens" }, [
        intune("DeviceManagementServiceConfig", [
          "ApplePushCertificate", "VppTokens", "MobileThreatDefenseConnectors", "DeviceManagementPartners", "ComplianceManagementPartners", "RemoteAssistancePartners",
        ]),
        intune("DeviceManagementConfiguration", ["CertificateConnectors", "ManagedGooglePlay", "MicrosoftTunnelConfigurations", "MicrosoftTunnelSites", "WindowsDataProcessorSettings"]),
        part(
          ["RemoteHelpSettings"],
          [["DeviceManagementServiceConfig.Read.All", "DeviceManagementServiceConfig.ReadWrite.All", "DeviceManagementConfiguration.Read.All", "DeviceManagementConfiguration.ReadWrite.All"]],
          [["DeviceManagementServiceConfig.Read.All", "DeviceManagementConfiguration.Read.All"]],
          [["DeviceManagementServiceConfig.ReadWrite.All", "DeviceManagementConfiguration.ReadWrite.All"]],
        ),
      ]),
      // Windows 365 has its own permissions, so it is opt-in: tenants that never turn it on are asked for nothing new.
      // Turned on, a sign-in or Backup Reader without the permission leaves these types out with one notice that names it.
      area({ id: "windows365", label: "Windows 365", optIn: true, personalData: true }, [
        part(
          ["CloudPcProvisioningPolicies", "CloudPcUserSettings", "CloudPcNetworkConnections"],
          [["CloudPC.Read.All", "CloudPC.ReadWrite.All"]],
          [["CloudPC.Read.All", "CloudPC.ReadWrite.All"]],
          [["CloudPC.ReadWrite.All"]],
          { backupPrecheck: true, restorePrecheck: true },
        ),
        part(
          ["CloudPcAlertRules"],
          [["CloudPC.Read.All", "CloudPC.ReadWrite.All"]],
          "unsupported",
          [["CloudPC.ReadWrite.All"]],
          { backupPrecheck: true, restorePrecheck: true },
        ),
      ]),
      area({ id: "cloudPki", label: "Cloud PKI", optIn: true }, [
        part(
          ["CloudPkiAuthorities"],
          [["DeviceManagementCloudCA.Read.All", "DeviceManagementCloudCA.ReadWrite.All"]],
          [["DeviceManagementCloudCA.Read.All", "DeviceManagementCloudCA.ReadWrite.All"]],
          "unsupported",
          { backupPrecheck: true },
        ),
      ]),
      area({ id: "roles", label: "Roles and scope tags" }, [
        intune("DeviceManagementRBAC", ["ScopeTags", "RoleDefinitions", "BuiltInRoleAssignments", "MultiAdminApprovalPolicies"]),
      ]),
      // DeviceManagementManagedDevices.ReadWrite.All can also wipe and retire devices, so setup only ever asks to read.
      // The application permission shows the managed device inventory, so the Backup Reader gets it only on request.
      area({ id: "devices", label: "Device categories and clean-up rules", appOnlyOptIn: true }, [
        intune("DeviceManagementManagedDevices", ["DeviceCategories", "DeviceCleanupRules"], { restoreNotRequested: true }),
      ]),
    ],
  },
  {
    id: "conditionalAccess",
    label: "Entra Conditional Access",
    description: "Conditional Access policies, named locations and authentication strengths. Restored policies start in report-only mode.",
    switchable: true,
    defaultOn: false,
    precheck: true,
    isolated: false,
    defaultAccess: "backup",
    roles: "Security Reader or Global Reader to back up; Conditional Access Administrator or Security Administrator to restore.",
    restoreAccess: { permissions: [{ name: "Policy.ReadWrite.ConditionalAccess", id: "ad902697-1014-4ef5-81ef-2b4301988e8c" }], newSetupSwitch: "-IncludeConditionalAccessRestore" },
    accessProbe: "identity/conditionalAccess/policies?$top=1&$select=id",
    readerProbe: { path: "identity/conditionalAccess/policies?$top=1&$select=id", role: "Policy.Read.All" },
    // Writes also need Policy.Read.All (a documented Microsoft Graph requirement for POST and PATCH of policies).
    areas: [
      area({ id: "namedLocations", label: "Named locations" }, [
        part(["NamedLocations"], [["Policy.Read.All", "Policy.ReadWrite.ConditionalAccess"]], [["Policy.Read.All"]], [["Policy.Read.All"], ["Policy.ReadWrite.ConditionalAccess"]]),
      ]),
      area({ id: "authenticationStrengths", label: "Authentication strengths" }, [
        part(
          ["AuthenticationStrengths"],
          [["Policy.Read.All", "Policy.Read.AuthenticationMethod", "Policy.ReadWrite.AuthenticationMethod", "Policy.ReadWrite.ConditionalAccess"]],
          [["Policy.Read.All"]],
          [["Policy.ReadWrite.ConditionalAccess", "Policy.ReadWrite.AuthenticationMethod"]],
        ),
      ]),
      area({ id: "policies", label: "Policies" }, [
        part(["ConditionalAccessPolicies"], [["Policy.Read.All"]], [["Policy.Read.All"]], [["Policy.Read.All"], ["Policy.ReadWrite.ConditionalAccess"]]),
      ]),
    ],
  },
  {
    id: "entra",
    label: "Entra ID",
    description: expandedEntraScope
      ? "Tenant settings, authentication, external identities, roles and governance. Groups, users, devices and applications are opt-in."
      : "Device registration and enrollment, authentication methods and contexts, and terms of use. Groups and device inventory are opt-in.",
    switchable: true,
    defaultOn: false,
    precheck: true,
    isolated: true,
    defaultAccess: "backup",
    roles: "Global Reader to back up; to restore, the administrator role of the setting, such as Security Administrator or Privileged Role Administrator.",
    readerProbe: { path: "policies/authenticationMethodsPolicy", role: "Policy.Read.All" },
    areas: ENTRA_AREAS,
  },
]

export const MODULE_BY_ID = new Map(MODULES.map((module) => [module.id, module]))

const MODULE_BY_FOLDER = new Map(
  MODULES.flatMap((module) => module.areas.flatMap((area) => area.parts.flatMap((part) => part.folders.map((folder) => [folder.toLowerCase(), { module, area, part }] as const)))),
)

/** The service and area a folder belongs to, with the part of the area that names its permissions. */
export function moduleForFolder(folder: string): { module: ServiceModule; area: PermissionArea; part: FolderPermissions } | undefined {
  return MODULE_BY_FOLDER.get(folder.toLowerCase())
}

/** What a tenant backs up: the services that are on and, for each, its opt-in areas that are on. */
export interface ServiceSelection {
  services: readonly ModuleId[]
  areas?: Partial<Record<ModuleId, readonly string[]>>
}

/** The selection of a tenant that has made no choice: the services that are on by default, without opt-in areas. */
export const DEFAULT_SELECTION: ServiceSelection = { services: MODULES.filter((module) => module.defaultOn).map((module) => module.id) }

/** Folders a backup leaves out because their service, or their opt-in area, is off for the tenant. */
export function disabledFolders(selection: ServiceSelection): string[] {
  return MODULES.flatMap((module) =>
    module.areas
      .filter((area) => !selection.services.includes(module.id) || (area.optIn && !selection.areas?.[module.id]?.includes(area.id)))
      .flatMap((area) => area.folders),
  )
}

/** The permissions a token grants: delegated scopes (scp) and application roles (roles). */
export interface GrantedPermissions {
  kind: SignInMode
  permissions: ReadonlySet<string>
}

const satisfied = (needed: Requirement, granted: ReadonlySet<string>) => needed.every((group) => group.some((permission) => granted.has(permission)))

/** Whether the granted permissions meet a need; never when no permission lets the sign-in mode do it. */
export const meets = (needed: Need, granted: ReadonlySet<string>) => needed !== "unsupported" && satisfied(needed, granted)

/**
 * What an area needs as a whole for the sign-in mode: every group of every part the mode can use.
 * Parts the mode cannot use at all are left out, because no permission would change that.
 */
export function areaNeed(area: PermissionArea, access: "backup" | "restore", mode: SignInMode): Requirement {
  const groups = area.parts.flatMap((part) => (part[access][mode] === "unsupported" ? [] : part[access][mode]))
  return [...new Map(groups.map((group) => [group.join("|"), group])).values()]
}

export type Readiness = "ready" | "partial" | "missing"

export interface AreaCheck {
  label: string
  folders: readonly string[]
  backup: boolean
  restore: boolean
  /** What is missing: every group must be granted, any one permission of a group does. */
  missingBackup?: Requirement
  missingRestore?: Requirement
}

export interface ModuleCheck {
  id: ModuleId
  label: string
  backup: Readiness
  restore: Readiness
  areas: AreaCheck[]
}

const missingGroups = (needed: Requirement, granted: ReadonlySet<string>): Requirement => needed.filter((group) => !group.some((permission) => granted.has(permission)))

/** "A or B", and groups joined with "and": what to grant for the requirement, missing groups only. */
export const describeRequirement = (needed: Requirement, granted: ReadonlySet<string> = new Set()) =>
  missingGroups(needed, granted).map((group) => group.join(" or ")).join(" and ")

/** Inventory-only areas have no restore permissions to grant. */
export const backupOnlyArea = (module: ModuleId, area: string) => module === "intune" && area === "cloudPki"

/** Readiness includes selected areas. */
export function checkModules(granted: GrantedPermissions, modules: readonly ServiceModule[] = MODULES, selection: ServiceSelection = DEFAULT_SELECTION): ModuleCheck[] {
  return modules.map((module) => {
    const selected = module.areas.filter(area => !area.optIn || selection.areas?.[module.id]?.includes(area.id))
    const areas = selected.map((area): AreaCheck => {
      const needed = { backup: areaNeed(area, "backup", granted.kind), restore: areaNeed(area, "restore", granted.kind) }
      const backup = satisfied(needed.backup, granted.permissions)
      const restore = area.parts.some(part => part.restore[granted.kind] !== "unsupported") && satisfied(needed.restore, granted.permissions)
      return {
        label: area.label,
        folders: area.folders,
        backup,
        restore,
        ...(backup ? {} : { missingBackup: missingGroups(needed.backup, granted.permissions) }),
        ...(restore ? {} : { missingRestore: missingGroups(needed.restore, granted.permissions) }),
      }
    })
    const readiness = (key: "backup" | "restore"): Readiness => {
      const included = key === "backup" ? areas : areas.filter((_, index) => !backupOnlyArea(module.id, selected[index]!.id))
      return included.every(area => area[key]) ? "ready" : included.some(area => area[key]) ? "partial" : "missing"
    }
    return { id: module.id, label: module.label, backup: readiness("backup"), restore: readiness("restore"), areas }
  })
}

function restorePermissionEntry(folder: string) {
  const entry = moduleForFolder(folder)
  return entry?.module.precheck || entry?.part.restorePrecheck ? entry : undefined
}

export function checksRestorePermission(folder: string): boolean {
  return restorePermissionEntry(folder) !== undefined
}

export const PACK_REQUIRED = "This tenant has no restore access for this service yet. Choose Add access in the restore or deployment review, then try again."

export function restoreAccessGuidance(clientId?: string): string {
  if (isTenuVaultApp(clientId)) return PACK_REQUIRED
  if (!clientId) return `Review the restore permissions for this service. ${SERVICES_PAGE} shows how to add them.`
  return `Add it to your app registration. ${SERVICES_PAGE} shows how to add it.`
}

/** Why the current permissions cannot restore a folder that checks its token before writing. */
export function restorePermissionBlocker(folder: string, granted: GrantedPermissions | undefined, clientId?: string): string | undefined {
  const entry = restorePermissionEntry(folder)
  if (!entry || !granted) return undefined
  return restoreBlockerForEntry(folder, entry, granted, clientId)
}

function restoreBlockerForEntry(folder: string, entry: NonNullable<ReturnType<typeof moduleForFolder>>, granted: GrantedPermissions, clientId?: string): string | undefined {
  const needed = entry.part.restore[granted.kind]
  if (enrollmentPolicy(folder) && granted.kind === "application") return "Automatic enrollment requires a signed-in admin. App-only connections cannot restore it."
  const what = folder === "PolicySets" ? "Intune policy sets" : `${entry.module.label} ${entry.area.label.toLowerCase()}`
  if (needed === "unsupported") return `${what} ${granted.kind === "application" ? "can only be restored by a signed-in admin" : "cannot be restored through Microsoft Graph"}.`
  if (satisfied(needed, granted.permissions)) return undefined
  if (enrollmentPolicy(folder)) return `To restore automatic enrollment, add the delegated ${describeRequirement(needed, granted.permissions)} permission to your own app registration in Entra, grant admin consent and sign in again.`
  return `Restoring ${what} needs the ${describeRequirement(needed, granted.permissions)} permission. ${restoreAccessGuidance(clientId)}`
}

/** Why the permissions cannot write all of these folders, also when they are not known, so that nothing is written before Microsoft refuses. */
export function writePermissionBlocker(folders: readonly string[], granted: GrantedPermissions | undefined, clientId?: string): string | undefined {
  if (!folders.length) return undefined
  const groups: Requirement[number][] = []
  for (const folder of folders) {
    const entry = moduleForFolder(folder)
    if (!entry) continue
    const need = entry.part.restore[granted?.kind ?? "delegated"]
    if (need !== "unsupported") groups.push(...need)
    else if (granted) return restoreBlockerForEntry(folder, entry, granted, clientId)
  }
  const needed = [...new Map(groups.map((group) => [group.join("|"), group])).values()]
  if (!granted) {
    if (!needed.length) return "TenuVault could not verify the permissions. Try again."
    return `TenuVault could not check the permissions for these changes, which need ${describeRequirement(needed)}. Nothing was written in this attempt. Sign in to this tenant again and retry.`
  }
  const missing = describeRequirement(needed, granted.permissions)
  return missing ? `These changes need the ${missing} permission. Nothing was written in this attempt. ${restoreAccessGuidance(clientId)}` : undefined
}

/**
 * What the sign-in mode needs to read this folder: "unsupported" when only the other mode can read
 * it, and undefined for a folder that belongs to no module.
 */
export function backupNeed(folder: string, mode: SignInMode): Need | undefined {
  return moduleForFolder(folder)?.part.backup[mode]
}

/** Whether the granted permissions can read this folder; true for folders that belong to no module. */
export function canBackUp(folder: string, granted: GrantedPermissions): boolean {
  const needed = backupNeed(folder, granted.kind)
  return needed === undefined || meets(needed, granted.permissions)
}

/** Whether Microsoft Graph lets only a signed-in admin read this folder, so no Backup Reader can. */
export function signedInOnly(folder: string): boolean {
  return backupNeed(folder, "application") === "unsupported"
}

/**
 * The name of the Settings card that shows and fixes permissions. Messages that mention it are shown
 * with the phrase linked to the card, so a skipped backup type or a blocked restore leads to the fix.
 */
export const SERVICES_PAGE = "Services and permissions"

/** Settings route and anchor of the card. */
export const SERVICES_HREF = "/portal/settings?section=services"

/**
 * Azure CLI commands that add a module's restore permissions to the tenant's existing app registration
 * and grant admin consent. The setup script cannot do this: it always creates a new app registration.
 */
export function restoreAccessCommands(module: Pick<ServiceModule, "restoreAccess">, tenantId: string, clientId: string): string | undefined {
  const access = module.restoreAccess
  if (!access) return undefined
  const permissions = access.permissions.map((permission) => `${permission.id}=Scope`).join(" ")
  return [
    `# Adds ${access.permissions.map((permission) => permission.name).join(", ")} (delegated) to the TenuVault app registration ${clientId}, then grants admin consent.`,
    `az login --tenant ${tenantId} --allow-no-subscriptions`,
    `az ad app permission add --id ${clientId} --api 00000003-0000-0000-c000-000000000000 --api-permissions ${permissions}`,
    `az ad app permission admin-consent --id ${clientId}`,
  ].join("\n")
}

/** The app registration's API permissions page in the Entra admin center. */
export function entraApiPermissionsUrl(clientId: string, tenantId?: string): string {
  return `https://entra.microsoft.com/${tenantId ? encodeURIComponent(tenantId) : ""}#view/Microsoft_AAD_RegisteredApps/ApplicationMenuBlade/~/CallAnAPI/appId/${encodeURIComponent(clientId)}/isMSAApp~/false`
}

/**
 * The fewest permission groups that close every gap of a module, for backup and restore. A group is left
 * out when a smaller missing group lies within it, because granting that one satisfies both: with nothing
 * granted, Conditional Access needs exactly Policy.Read.All and Policy.ReadWrite.ConditionalAccess.
 */
export function missingPermissions(module: { check: Pick<ModuleCheck, "areas"> | null }): Requirement {
  const groups = module.check?.areas.flatMap((area) => [...(area.missingBackup ?? []), ...(area.missingRestore ?? [])]) ?? []
  const unique = [...new Map(groups.map((group) => [[...group].sort().join("|"), group])).values()]
  return unique.filter((group) => !unique.some((other) => other !== group && other.length < group.length && other.every((permission) => group.includes(permission))))
}
