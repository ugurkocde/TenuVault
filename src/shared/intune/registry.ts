import { deferredPrivilegedRestore, DEFERRED_RESTORE_MESSAGE } from "./directory-review-folders"
/**
 * Every object type TenuVault backs up (Intune, and Entra Conditional Access), and how each one is
 * read and rebuilt.
 *
 * Backup, restore, backup listings and drift detection all read this list, so adding a type here
 * (and to its service module in shared/services/modules) is the only change needed to cover it.
 * Paths are relative to https://graph.microsoft.com/beta/, or to the version a type names.
 */

import { enrollmentPlan, profileWarnings } from "./apple-enrollment"
import { sameSnapshot } from "./compare"
import { ENTRA_TYPES } from "./entra"
import { COMPLIANCE_SETTING_KEYS, COMPLIANCE_SETTINGS_ID, complianceSettingChanges, complianceSettingsUpdate } from "./compliance-settings"
import { createState, isMicrosoftManaged, MICROSOFT_MANAGED, policyBody, policyChanges, policyWarnings, replaceState, strengthBody, strengthUpdate } from "./conditional-access"
import { AUTOPILOT_DEVICE_DELAY, AUTOPILOT_DEVICE_PROPERTIES, AUTOPILOT_DEVICE_REIMPORT, autopilotDeviceChanges, autopilotDeviceUpdate } from "./autopilot-devices"
import { provisioningProfileWarning } from "./apple-expiry"
import { BUILT_IN_ROLE_CREATE, BUILT_IN_ROLE_PREVIEW, BUILT_IN_ROLE_PROPERTIES, builtInRoleChanges, builtInRoleUpdate } from "./builtin-roles"
import { CORPORATE_IDENTIFIER_IMPORT, CORPORATE_IDENTIFIER_PROPERTIES, corporateIdentifierChanges, corporateIdentifierCreate, corporateIdentifierCreated, corporateIdentifierId, corporateIdentifierUpdate } from "./corporate-identifiers"

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type Item = { [key: string]: Json }
export type DetailEnvelope = "valueObject" | "singleValueArray"

export type Area =
  | "Device configuration"
  | "Compliance"
  | "Endpoint security"
  | "Scripts and remediations"
  | "Windows updates"
  | "Apps"
  | "App protection and configuration"
  | "Enrollment"
  | "Windows 365"
  | "Cloud PKI"
  | "Tenant administration"
  | "Conditional Access"
  | "Users and devices"
  | "Applications"
  | "Tenant settings"
  | "Authentication"
  | "Groups"
  | "External identities"
  | "Roles and PIM"
  | "Governance"
  | "Device settings"
  | "Terms of use"
  | "Devices"

/** An extra collection read after the detail GET and stored on the snapshot under `property`. */
export interface Extra {
  property: string
  /** Receives IDs already encoded as URL path segments. */
  path: (id: string) => string
  /** Expanded collection paths relative to each returned entry. */
  expandedCollections?: readonly string[]
  expansionFallbacks?: IntuneType["expansionFallbacks"]
  /** The path returns one object; its `property` is stored instead of a collection. */
  single?: boolean
  /** Stores the complete singleton response of a sub-resource. */
  object?: true
  /**
   * Stores the collection as the sorted IDs of its entries instead of the entries, for relationships
   * such as members or owners: the order Graph returns them in is not stable, and the objects have
   * their own backup. Use $select=id when the endpoint supports it. A page that cannot be read
   * never produces a partial list of IDs.
   */
  ids?: true
  /** When false, skip this collection read and store an empty list. */
  readWhen?: (parent: Item) => boolean
  /** An unread sub-read may keep the parent, only when the caller records incomplete coverage. */
  optional?: readonly AnswerPattern[]
  /** A sub-collection that does not exist before customization is stored as an empty list. */
  notConfigured?: readonly AnswerPattern[]
  /** Whether the parent configuration permits treating this sub-read as not configured. */
  notConfiguredWhen?: (parent: Item) => boolean
  /**
   * Read for every entry of this extra, when Graph cannot expand it (max $expand depth is 1) or returns it
   * incomplete. With `property` the collection is stored on the entry; without, the object is merged into it.
   */
  each?: { property?: string; path: (id: string, entryId: string) => string }
}

/**
 * How a snapshot is turned back into Intune objects.
 * - create: POST to the collection (or `createPath`), then follow-up steps.
 * - singleton: the object always exists (built-in defaults); restore updates it in place.
 * - metadata: backed up for reference and drift only; see `limitation`.
 */
export type RestoreKind = "create" | "singleton" | "metadata"

/** What may be written for a type: its restore kind, or nothing at all for a type that declares none. */
export type RestoreCapability = RestoreKind | "none"

/** The Microsoft Graph versions a type can be read from. */
export type GraphVersion = "beta" | "v1.0"

/** An answer of Microsoft Graph to a refused request: its HTTP status and, when given, the error code and a part of the message. */
export interface AnswerPattern {
  status: number
  /** The error code, compared without case. */
  code?: string
  /** Text the error message contains, compared without case. */
  message?: string
}

export interface IntuneType {
  folder: string
  /** Identity configuration writes require the journaled safety boundary. */
  restoreSafety?: "identity"
  label: string
  area: Area
  path: string
  /** The Microsoft Graph version every path of the type is relative to. Beta when left out. */
  apiVersion?: GraphVersion
  /** Alternate backup path when this type is read on beta. */
  betaReadPath?: string
  /** Versions used only by sub-resources that have no endpoint in the primary version. */
  additionalReadVersions?: readonly GraphVersion[]
  /** Headers every read of the type sends, such as ConsistencyLevel for a query that needs it. */
  headers?: Readonly<Record<string, string>>
  /**
   * A tenant-wide object read from `path` itself rather than a collection. Backups store it under `id`,
   * named `name`. With `properties` only those are kept from the read; without, every property is.
   * `collection`: Graph answers `path` with a list that holds exactly this one object, as it does for
   * some policies in beta, instead of the object itself.
   */
  singleton?: { id: string; name: string; properties?: string[]; collection?: true }
  /** Property holding the object's name. */
  nameKey: "displayName" | "name" | "profileName" | "tokenName" | "serialNumber" | "importedDeviceIdentifier" | "fileName"
  /** The name of an object whose own properties name it only sometimes, such as a partner connector known by its ID. */
  displayName?: (item: Item) => string | undefined
  /**
   * Keeps only these properties (and `id`) of every read, for objects whose other properties change on
   * their own or hold secrets. A kept value Graph leaves out or returns as null is stored as "", because
   * some lists return "" where the detail GET returns null for the same empty value. What the type's
   * `extras` read is stored next to the kept properties, and `neverStored` is removed from them too.
   */
  keep?: string[]
  /** Preserve explicit nulls and omit absent properties for settings sent back on restore. */
  keepAsRead?: true
  /** Why a type that always exists is only restored in place, when that is not because it is a tenant-wide setting. */
  inPlaceOnly?: string
  /** The list GET returns every property `keep` names, so backups store the list entry and skip the detail GET. */
  listOnly?: true
  /** Documented alternative to a bare entity, scoped to the version used for the detail GET. */
  detailEnvelope?: Readonly<Partial<Record<GraphVersion, DetailEnvelope>>>
  /**
   * Property that identifies the same object after it was deleted and added again under a new ID.
   * Replacing in the same tenant looks the object up by it when the backed-up ID no longer exists.
   */
  locateBy?: string
  /**
   * Tenant inventory rather than configuration, such as registered devices: left out of policy counts,
   * hygiene checks and alert suggestions, and never part of baselines or Sync.
   */
  inventory?: true
  /** Opt-in streaming path with bounded indexes; paged extras become sorted ID or definition shards. Existing types omit it. */
  volume?: "large"
  /** $expand for the detail GET. */
  expand?: string
  /** Collection paths for a detail $expand with nested expansions or options. Simple lists of names are inferred. */
  expandedCollections?: readonly string[]
  /** For omitted collections, override the beta relationship path relative to its parent, or use false when no equivalent GET exists. */
  expansionFallbacks?: Readonly<Record<string, string | false>>
  /** $select for the detail GET, for types that leave properties out by default. */
  select?: string
  /**
   * Values Graph masks on read, with the request that returns each one in plain text.
   * The backup file stores the real value so restore can send it again. It is readable to everyone
   * who can read the backup: in Azure, everyone with read access to the container.
   */
  secrets?: (item: Item) => Array<{ path: string; apply: (value: string) => void }>
  /** Extra query for the list GET, for example a $top. */
  listQuery?: string
  /** Fixed child entities of a container without a list endpoint. Each is read before saving. */
  staticIds?: readonly string[]
  /** Discover scope IDs, then list this collection once per scope. A refused discovery fails the type. */
  listSource?: { path: string; filter: (id: string) => string; budget?: { durationMs: number; maxRequests: number } }
  /** Shared deadline and actual GET allowance across the entire type, including object sub-reads. */
  readBudget?: { durationMs: number; maxRequests: number }
  /** Graph uses this key instead of id for partners. The stored identity is still id. */
  idKey?: "tenantId"
  /** The stored ID of a list entry, for a type whose lists return IDs in another form than its single reads. */
  entryId?: (id: string) => string
  /** A mode not supported by the type, even when the service offers that mode. */
  backupMode?: "application"
  /**
   * A $filter Microsoft Graph requires on the list: without it Graph refuses the request, or returns
   * objects that are not the tenant's own. It is sent with the list and kept on every following page.
   */
  filter?: string
  /**
   * Answers to the read of the type itself that mean the tenant never set it up, such as a 404 for a
   * tenant-wide policy nobody configured. The backup records the type as not configured, not as a failure.
   */
  notConfigured?: readonly AnswerPattern[]
  /** Recorded availability refusals of this type's own list, never discovery or detail reads. */
  unavailable?: readonly AnswerPattern[]
  /** A known availability refusal for an optional product with no coverage impact on the rest of the backup. */
  optionalAvailabilityReason?: string
  /** Expanded collections that must be present, even when empty, before coverage is complete. */
  requiredCollections?: readonly string[]
  /** Unordered collections at dotted paths, sorted by identity after all pages. $content identifies ID-less subject sets by their complete content. */
  unorderedCollections?: Readonly<Record<string, string>>
  /** Normalize references after all reads, before exclusions, ordering and fingerprinting. Must not mutate the response. */
  normalizeSnapshot?: (snapshot: Item) => Item
  /**
   * Properties that are never stored: values that change on their own, or that must not leave the
   * tenant. They are removed before a snapshot is written or fingerprinted. A dotted path reaches into
   * an object, and into every entry of a list on the way. The ID is always kept.
   */
  neverStored?: readonly string[]
  /** Property names removed at every depth, including future nested credential fields. */
  neverStoredKeys?: readonly string[]
  /** Maximum UTF-8 bytes of the stored JSON, for text configuration with separate binary streams. */
  maxSnapshotBytes?: number
  extras?: Extra[]
  /**
   * Assignments are read from {id}/assignments, and earlier versions read them with $expand, which Graph
   * answers with an empty list on single object reads of this type. Backups from those versions hold
   * `assignments: []` whatever was assigned; see assignmentsUnread.
   */
  assignmentsFormerlyExpanded?: true
  /** Returns a reason to leave an item out of backups (built-in objects Intune recreates itself). */
  skip?: (item: Item) => string | undefined
  /**
   * What restore may do with the type. A type that leaves it out is backed up and compared, and
   * nothing ever writes it to a tenant: see restoreCapability and writeBlocker.
   */
  restore?: RestoreKind
  /** Why a type or item cannot be fully restored. */
  limitation?: string
  /** Shown when restoring this type with its assignments has side effects beyond the object itself. */
  assignmentWarning?: string
  /** Shown in the restore review before an item is written, for what restore cannot carry over or what it changes. */
  previewWarning?: (snapshot: Item) => string | undefined
  /** Decides per item when some items of a type can be restored and others cannot. */
  restorable?: (item: Item) => string | undefined
  /** Assignment action: the key of the /assign body, or "post" to create each assignment separately. */
  assign?: { key: string } | "post"
  /**
   * Graph stores exclusion targets of this type as includes, so restoring one would assign the object to
   * the excluded group. Exclusions are left out of restores and reported.
   */
  exclusionsUnsupported?: boolean
  /** Top-level properties Graph returns but rejects on create or update. */
  readOnly?: string[]
  /** Where to POST a new object when it is not the collection itself. */
  createPath?: (snapshot: Item) => string
  /**
   * The created object in the answer to the create request, for a type created through an action that
   * answers with a list of results. Throws when the answer says the object was not created.
   */
  created?: (response: Item) => Item
  /** Builds the create body from the cleaned snapshot. */
  prepare?: (payload: Item, snapshot: Item) => Item
  /** Requests to run after the object exists, with `{id}` replaced by the new object's ID. */
  after?: (snapshot: Item) => Step[]
  /**
   * Requests that update an existing object in place. Defaults to PATCH with the create body, then `after`.
   * `current` is the live object, read the same way a backup reads it.
   */
  update?: (payload: Item, snapshot: Item, current: Item) => Step[]
  /** What replacing the live object with the snapshot changes, setting by setting, for the restore review. */
  review?: (snapshot: Item, current: Item) => ReviewChange[]
  /** Longest name Graph accepts; a restored copy's prefixed name is shortened to fit. */
  maxNameLength?: number
  /** What the restore result should tell the admin about the object as written (`written` is the body sent, `current` the object an in-place restore changed). */
  warnings?: (snapshot: Item, written: Item, current?: Item) => string[]
}

export interface ReviewChange {
  label: string
  /** The live value. */
  from: string
  /** The backed-up value. */
  to: string
  /** False when restore leaves this setting as it is (the review says why). */
  restored: boolean
  /** What the change does to users or devices. */
  warning?: string
}

export interface Step {
  /** Original ID of a child object created by an in-place restore. */
  sourceId?: string
  method: "POST" | "PATCH" | "PUT" | "DELETE"
  path: string
  body: Item
  /** A step Intune needs for the object to be complete. Assignment steps are optional. */
  kind: "content" | "assignments"
  /** The step sets its whole list (not adds to it), so it is also safe when replacing an existing object. */
  replacesAll?: boolean
}

/** Server-managed properties Graph returns on most Intune objects. */
export const COMMON_READ_ONLY = [
  "id",
  "createdDateTime",
  "lastModifiedDateTime",
  "modifiedDateTime",
  "version",
  "createdBy",
  "lastModifiedBy",
  "isAssigned",
  "supportsScopeTags",
  "settingCount",
  "creationSource",
  "priorityMetaData",
  "deviceManagementApplicabilityRuleOsEdition",
  "deviceManagementApplicabilityRuleOsVersion",
  "deviceManagementApplicabilityRuleDeviceMode",
  "assignments",
  "groupAssignments",
]

const collection = (value: Json | undefined): Item[] => (Array.isArray(value) ? (value as Item[]) : [])
const str = (value: Json | undefined): string => (typeof value === "string" ? value : "")

/** Keeps an assignment's target and settings, drops the IDs Intune assigns. */
export function cleanAssignment(assignment: Item): Item {
  const copy: Item = {}
  for (const [key, value] of Object.entries(assignment)) {
    // A JSON "__proto__" key would replace the copy's prototype instead of becoming a property.
    if (key === "__proto__" || ["id", "source", "sourceId", "assignmentFilterEvaluationStatusDetails"].includes(key) || key.includes("@odata.") && key !== "@odata.type") continue
    copy[key] = value
  }
  return copy
}

const INSTALLER_NEEDED = "Intune does not let apps download installer files. Upload the installer again to restore this app."
const MANAGED_GOOGLE_PLAY_APP =
  "Managed Google Play apps are added by approving them in Managed Google Play, not through Microsoft Graph. In a tenant bound to Managed Google Play, approve the app and sync, then restore it in place to put back its settings and assignments."
const VPP_APP =
  "Apple volume purchase apps are synced from Apple Business Manager with a VPP token, not created through Microsoft Graph. Add the location token in Intune and sync it, then restore the app in place to put back its settings and assignments."

/** Why an app type cannot be created from a backup, for the types that need more than an installer. */
const APP_CREATE_BLOCKERS: Record<string, string> = {
  androidManagedStoreApp: MANAGED_GOOGLE_PLAY_APP,
  androidManagedStoreWebApp: MANAGED_GOOGLE_PLAY_APP,
  macOsVppApp: VPP_APP,
}

/** Why an app cannot be created from its backup, or undefined when Intune can recreate it. */
export function appRestoreBlocker(app: Item): string | undefined {
  const type = APP_TYPE(app)
  if (APPS_WITHOUT_CONTENT.has(type)) return undefined
  return APP_CREATE_BLOCKERS[type] ?? INSTALLER_NEEDED
}

/**
 * Windows Autopilot device preparation policies are settings catalog policies of the enrollment template family.
 * Their device group is set with assignJustInTimeConfiguration, which Microsoft Graph answers with NotSupported for
 * app-only and is not part of a backup (lab, 2026-11-29); settings and user group assignments restore as usual.
 */
const isDevicePreparation = (snapshot: Item) => {
  const template = (snapshot.templateReference ?? {}) as Item
  return str(template.templateFamily) === "enrollmentConfiguration" && str(snapshot.platforms) === "windows10"
}
const DEVICE_PREPARATION_GROUP =
  "This is a Windows Autopilot device preparation policy. Its settings and user group assignments are restored; its device group is not part of the backup. Select the device group again in Intune after the restore."

const IMPORTED_ADMX_LIMITATION =
  "Microsoft Graph does not return the content of imported ADMX and ADML files, so they cannot be restored. The backup lists each file with its namespace, revision and languages: import the same files again in Intune (Devices > Configuration > Import ADMX)."
const IMPORTED_ADMX_TEMPLATE =
  "This administrative template may use settings from imported ADMX files. Microsoft Graph does not return their content, so restore works only while the same files are still imported in the tenant. A file imported again gets new setting IDs: recreate the template in Intune then. The backup lists the files under Imported ADMX files."

const BRANDING_IMAGES = ["themeColorLogo", "lightBackgroundLogo", "landingPageCustomizedImage"]

const APP_TYPE = (item: Item) => str(item["@odata.type"]).replace("#microsoft.graph.", "")

/** App types Intune can recreate without an installer file. */
export const APPS_WITHOUT_CONTENT = new Set([
  // Microsoft Store app (legacy): a link to the Store. Graph still creates it (verified in the lab on 2026-11-29).
  "windowsStoreApp",
  "webApp",
  "windowsWebApp",
  "iosStoreApp",
  "iosVppApp",
  "androidStoreApp",
  "winGetApp",
  "officeSuiteApp",
  "macOSOfficeSuiteApp",
  "macOSMicrosoftEdgeApp",
  "macOSMicrosoftDefenderApp",
  "windowsMicrosoftEdgeApp",
  "microsoftStoreForBusinessApp",
  // Intune downloads catalog app content itself, as long as the catalog package still exists.
  "win32CatalogApp",
])

/** targetApps replaces the whole app list; on update an empty list is sent too, to clear apps added since the backup. */
const MANAGED_APP_TARGETS = (snapshot: Item, always = false): Step[] => {
  const apps = collection(snapshot.apps).map((app) => ({ mobileAppIdentifier: app.mobileAppIdentifier ?? null } as Item))
  return apps.length || always
    ? [{ method: "POST", path: "{collection}/{id}/targetApps", body: { apps, appGroupType: snapshot.appGroupType ?? "selectedPublicApps" }, kind: "content", replacesAll: true }]
    : []
}

const MANAGED_APP_UPDATE = (payload: Item, snapshot: Item): Step[] => [
  { method: "PATCH", path: "{collection}/{id}", body: payload, kind: "content" },
  ...MANAGED_APP_TARGETS(snapshot, true),
]

/** Scheduled actions of a compliance snapshot, without the IDs Graph assigns. */
const COMPLIANCE_RULES = (snapshot: Item): Item[] =>
  collection(snapshot.scheduledActionsForRule).map((rule) => ({
    ruleName: rule.ruleName ?? null,
    scheduledActionConfigurations: collection(rule.scheduledActionConfigurations).map((action) => {
      const copy: Item = { ...action }
      delete copy.id
      return copy
    }),
  }) as Item)

const SET_COMPLIANCE_ACTIONS = (snapshot: Item): Step[] => {
  const scheduledActions = COMPLIANCE_RULES(snapshot)
  return scheduledActions.length
    ? [{ method: "POST", path: "{collection}/{id}/setScheduledActions", body: { scheduledActions }, kind: "content", replacesAll: true }]
    : []
}

const GROUP_POLICY_DEFINITIONS = "https://graph.microsoft.com/beta/deviceManagement/groupPolicyDefinitions"
const definitionId = (value: Item) => str((value.definition as Item | undefined)?.id)

/** An ADMX setting in the shape updateDefinitionValues expects in `added`. */
function groupPolicyValue(value: Item): Item {
  const definition = definitionId(value)
  return {
    enabled: value.enabled ?? false,
    "definition@odata.bind": `${GROUP_POLICY_DEFINITIONS}('${definition}')`,
    presentationValues: collection(value.presentationValues).map((presentation) => {
      const copy: Item = { "@odata.type": presentation["@odata.type"] ?? null }
      for (const key of ["value", "values"]) if (key in presentation) copy[key] = presentation[key] ?? null
      copy["presentation@odata.bind"] = `${GROUP_POLICY_DEFINITIONS}('${definition}')/presentations('${str((presentation.presentation as Item | undefined)?.id)}')`
      return copy
    }),
  }
}

/** What an ADMX setting configures, ignoring IDs and dates, to tell whether it changed. */
const groupPolicyKey = (value: Item) =>
  JSON.stringify({
    enabled: value.enabled ?? false,
    presentations: collection(value.presentationValues)
      .map((presentation) => [str((presentation.presentation as Item | undefined)?.id), presentation.value ?? null, presentation.values ?? null])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  })

/** Properties Graph takes on create but rejects on PATCH, even unchanged. A change to them needs a new app. */
const APP_CREATE_ONLY: Record<string, string[]> = {
  webApp: ["appUrl"],
  winGetApp: ["manifestHash", "packageIdentifier", "installExperience"],
}

const CATEGORY_REF = (categoryId: string) => `https://graph.microsoft.com/beta/deviceAppManagement/mobileAppCategories/${categoryId}`

/** The only properties Graph lets a PATCH change on AOSP profiles; null is rejected for them. */
const AOSP_PATCHABLE = ["displayName", "description", "wifiSsid", "wifiPassword", "wifiSecurityType", "wifiHidden", "deviceNameTemplate"]

const MASKED_SECRET = "This backup holds a masked OMA-URI value (****). Run a new manual backup with Intune restore access to capture the value before restoring."
const hasMaskedSecret = (item: Item) => collection(item.omaSettings).some((setting) => setting.isEncrypted === true && setting.value === "****")

/** Dependencies and superseded apps an app points to, in the shape updateRelationships expects. */
const appLinks = (app: Item): Item[] =>
  collection(app.relationships)
    .filter((relationship) => relationship.targetType === "child")
    .map((relationship) => {
      const link: Item = { "@odata.type": relationship["@odata.type"] ?? null, targetId: relationship.targetId ?? null }
      for (const key of ["dependencyType", "supersedenceType"]) if (key in relationship) link[key] = relationship[key] ?? null
      return link
    })

const localizedMessages = (snapshot: Item): Item[] =>
  collection(snapshot.localizedNotificationMessages).map((message) => {
    const body: Item = {}
    for (const key of ["locale", "subject", "messageTemplate", "isDefault"]) body[key] = message[key] ?? null
    return body
  })

/** JSON with object keys sorted at every depth, so two reads of one value compare equal. */
const sortedJson = (value: Json | undefined): string =>
  JSON.stringify(value ?? null, (_key, entry: Json) =>
    entry && typeof entry === "object" && !Array.isArray(entry) ? Object.fromEntries(Object.keys(entry).sort().map((key) => [key, (entry as Item)[key]])) : entry,
  )
const patch = (body: Item): Step => ({ method: "PATCH", path: "{collection}/{id}", body, kind: "content" })

/**
 * The AppLocker file lists of an MDM Windows Information Protection policy. Graph returns only their names and
 * hashes (the file itself as null), so a policy that uses them is backed up for reference but never restored:
 * restoring it without its AppLocker rules would change which apps may open protected data.
 */
const APP_LOCKER_LISTS = ["protectedAppLockerFiles", "exemptAppLockerFiles"] as const
const WIP_APP_LOCKER = "This policy uses AppLocker files, or its backup does not record whether it does. Microsoft Graph does not return their content, so restoring the policy could leave out its AppLocker rules. Recreate the policy in Intune with the original AppLocker files."
/** A snapshot that does not record both lists, such as an imported or edited one, counts as using AppLocker files. */
const usesAppLocker = (item: Item) => APP_LOCKER_LISTS.some((list) => !Array.isArray(item[list]) || collection(item[list]).length > 0)

const DERIVED_CREDENTIAL_TYPE = "#microsoft.graph.deviceManagementDerivedCredentialSettings"
const DERIVED_CREDENTIAL_LIMIT = "Intune keeps one derived credential setting per tenant and does not let it be changed. To restore it, delete the current setting in Intune first, then restore this one as new."
/**
 * Connectors and tokens are bound to Apple, Google, a partner service or an on-premises server: they are
 * backed up as a record of what was set up, and restore never writes them. Each keeps only an allowlist of
 * properties, so tokens, enrollment codes and certificates never reach a backup, and heartbeats and sync
 * times, which change on their own, never show as drift.
 */
const CONNECTOR_LIMIT = (what: string) => `${what} is bound to a service outside Intune, so it is backed up as a record only. Set it up again in Intune, using the backed-up values as a reference.`
const connector = (folder: string, label: string, path: string, what: string): Pick<IntuneType, "folder" | "label" | "area" | "path" | "restore" | "limitation" | "detailEnvelope" | "inventory"> => ({
  folder,
  label,
  area: "Tenant administration",
  path,
  // A record of what is connected, not a policy: not counted as one, and never part of baselines, Sync or hygiene checks.
  inventory: true,
  restore: "metadata",
  limitation: CONNECTOR_LIMIT(what),
})
/** Collections accept the documented value wrapper on their detail reads, like the other Intune collections. */
const connectorCollection = (folder: string, label: string, path: string, what: string) => ({ ...connector(folder, label, path, what), detailEnvelope: { beta: "valueObject" as const } })
/** Partner entries Intune lists for every tenant, whether or not anyone set them up. */
const unusedPartner = (item: Item) => (item.partnerState === "unknown" || item.partnerState === "unavailable" || item.partnerState === undefined) && !item.isConfigured
  && !["macOsOnboarded", "linuxOnboarded", "androidOnboarded", "iosOnboarded"].some((key) => item[key] === true)
/** Mobile Threat Defense connectors are named by their partner; Graph names only some of them. */
const MTD_PARTNERS: Record<string, string> = { "fc780465-2017-40d4-a0c5-307022471b92": "Microsoft Defender for Endpoint" }

/**
 * Windows 365 objects that point to other tenant-bound objects: Azure network connections, custom images,
 * Autopatch groups and Autopilot device preparation profiles. Restore sends the references as backed up, so a
 * restore into another tenant, or after one of them was deleted, needs them set up first.
 */
function cloudPcReferences(snapshot: Item): string[] {
  const connections = [
    ...collection(snapshot.domainJoinConfigurations).map((entry) => str(entry.onPremisesConnectionId)),
    str(((snapshot.crossRegionDisasterRecoverySetting as Item | undefined)?.disasterRecoveryNetworkSetting as Item | undefined)?.onPremisesConnectionId),
  ].filter(Boolean)
  const references: string[] = []
  if (connections.length) references.push(`Azure network connections (${[...new Set(connections)].join(", ")})`)
  if (snapshot.imageType === "custom" && str(snapshot.imageId)) references.push(`the custom image ${str(snapshot.imageDisplayName) || str(snapshot.imageId)}`)
  if (str((snapshot.autopatch as Item | undefined)?.autopatchGroupId)) references.push("an Autopatch group")
  if (str((snapshot.autopilotConfiguration as Item | undefined)?.devicePreparationProfileId)) references.push("an Autopilot device preparation policy")
  return references
}
const cloudPcWarnings = (snapshot: Item): string[] => {
  const references = cloudPcReferences(snapshot)
  return references.length ? [`This policy refers to ${references.join(", ")} by ID. They must exist in this tenant with the same ID, or Windows 365 cannot provision Cloud PCs with it.`] : []
}
/** What Microsoft documents as changeable on an existing provisioning policy. */
const PROVISIONING_POLICY_CHANGEABLE = [
  "autopatch", "autopilotConfiguration", "description", "displayName", "domainJoinConfigurations", "enableSingleSignOn", "imageDisplayName", "imageId", "imageType",
  "microsoftManagedDesktop", "snapshotResetMode", "userSettingsPersistenceConfiguration", "windowsSetting",
]
/** Graph names a value it does not explain with this placeholder, which cannot be written back. */
const hasUnknownEnum = (value: Json): boolean => JSON.stringify(value)?.includes('"unknownFutureValue"') ?? false
/** Settings of a provisioning policy that Microsoft fixes at creation or documents no change for. */
const PROVISIONING_POLICY_FIXED = [["provisioningType", "License type"], ["userExperienceType", "Experience"], ["cloudPcNamingTemplate", "Naming template"], ["localAdminEnabled", "Local admin"]] as const
const fixedPolicyChanges = (snapshot: Item, current: Item): ReviewChange[] => PROVISIONING_POLICY_FIXED.flatMap(([key, label]) => {
  const [to, from] = [snapshot[key] ?? null, current[key] ?? null]
  return key in snapshot && to !== from ? [{ label, from: String(from ?? ""), to: String(to ?? ""), restored: false, warning: "Microsoft documents no way to change this on an existing policy. Check it in Intune." }] : []
})
/** What an in-place restore could not write. */
const cloudPcLeftAsIs = (snapshot: Item, current: Item): string[] => [
  ...(fixedPolicyChanges(snapshot, current).length ? ["The license type, experience, naming template or local admin setting of this policy differs from the backup and was left as it is, because Microsoft documents no way to change it on an existing policy. Check it in Intune."] : []),
  ...(hasUnknownEnum(snapshot) ? ["This backup does not hold every value of the policy. What is missing was left as it is. Check the policy in Intune."] : []),
]
const cloudPcCreateBlocker = (item: Item) => hasUnknownEnum(item) ? "This backup does not hold every value of the policy, because Microsoft Graph did not name one of them. Create the policy again in Intune." : undefined
/** The payload without values Graph did not name. */
const knownValues = (payload: Item): Item => Object.fromEntries(Object.entries(payload).filter(([, value]) => !hasUnknownEnum(value)))
/** Settings TenuVault restores on existing Windows 365 alert rules. */
const ALERT_RULE_CHANGEABLE = ["enabled", "notificationChannels", "severity", "threshold", "conditions"]
const CLOUD_PC_AVAILABILITY = {
  // Without it Graph returns newer values, such as the license types of Frontline and Reserve, as a placeholder.
  headers: { Prefer: "include-unknown-enum-members" },
  unavailable: [{ status: 403, code: "accessDenied", message: "Access is denied to the requested resource." }],
  optionalAvailabilityReason: "Windows 365 is not available. The tenant may have no Windows 365 license, or the role may not include Windows 365.",
}

const TUNNEL_SETTINGS = [
  "displayName", "description", "network", "ipv6Network", "dnsServers", "defaultDomainSuffix", "routeIncludes", "routeExcludes",
  "splitDNS", "listenPort", "advancedSettings", "roleScopeTagIds", "disableUdpConnections",
]
const TUNNEL_SITE = [
  "displayName", "description", "publicAddress", "upgradeWindowUtcOffsetInMinutes", "upgradeWindowStartTime",
  "upgradeWindowEndTime", "upgradeAutomatically", "internalNetworkProbeUrl", "roleScopeTagIds",
]
const TUNNEL_WARNING = "Replacing a Microsoft Tunnel configuration or site changes live VPN connections."
const TUNNEL_REGISTER = "After recreating a site, install or register its servers again."
export const TUNNEL_MISSING = "The Microsoft Tunnel configuration could not be verified. Restore the configuration before restoring its site."
export const tunnelConfigurationId = (item: Item) => str((item.microsoftTunnelConfiguration as Item | undefined)?.id).trim()
const REMOTE_HELP = ["remoteAssistanceState", "allowSessionsToUnenrolledDevices", "blockChat"]
const selectedProperties = (item: Item, keys: string[]): Item => Object.fromEntries(Object.entries(item).filter(([key]) => keys.includes(key)))

export const INTUNE_TYPES: IntuneType[] = [
  // Device configuration
  {
    folder: "DeviceConfigurations",
    detailEnvelope: { beta: "valueObject" },
    label: "device configuration profiles",
    area: "Device configuration",
    path: "deviceManagement/deviceConfigurations",
    nameKey: "displayName",
    expand: "assignments",
    secrets: (item) =>
      collection(item.omaSettings)
        .filter((setting) => setting.isEncrypted === true && typeof setting.secretReferenceValueId === "string")
        .map((setting) => ({
          path: `deviceManagement/deviceConfigurations/${encodeURIComponent(str(item.id))}/getOmaSettingPlainTextValue(secretReferenceValueId='${encodeURIComponent(str(setting.secretReferenceValueId).replaceAll("'", "''"))}')`,
          apply: (value: string) => {
            setting.value = value
          },
        })),
    restore: "create",
    restorable: (item) => (hasMaskedSecret(item) ? MASKED_SECRET : undefined),
    // Same guard when replacing in place: PATCH would send **** to devices.
    update: (payload, snapshot) => {
      if (hasMaskedSecret(snapshot)) throw new Error(MASKED_SECRET)
      return [patch(payload)]
    },
    assign: { key: "assignments" },
    // Graph rejects secret references on create; the plain value is sent and Intune encrypts it again.
    prepare: (payload) => {
      for (const setting of collection(payload.omaSettings)) {
        delete setting.secretReferenceValueId
        delete setting.isEncrypted
      }
      return payload
    },
  },
  {
    folder: "ConfigurationPolicies",
    detailEnvelope: { beta: "valueObject" },
    label: "settings catalog and endpoint security policies",
    area: "Device configuration",
    path: "deviceManagement/configurationPolicies",
    nameKey: "name",
    // A single object read with $expand=assignments returns an empty list, so assignments are read separately.
    expand: "settings",
    extras: [{ property: "assignments", path: (id) => `deviceManagement/configurationPolicies/${id}/assignments` }],
    assignmentsFormerlyExpanded: true,
    restore: "create",
    assign: { key: "assignments" },
    previewWarning: (snapshot) => (isDevicePreparation(snapshot) ? DEVICE_PREPARATION_GROUP : undefined),
    prepare: (payload) => {
      delete payload["@odata.type"]
      for (const setting of collection(payload.settings)) delete setting.id
      const template = payload.templateReference as Item | undefined
      if (template) payload.templateReference = { templateId: template.templateId ?? "" }
      return payload
    },
    // PATCH rejects `settings` (navigation property). PUT replaces the policy with its settings and keeps assignments.
    update: (payload) => [{ method: "PUT", path: "{collection}/{id}", body: payload, kind: "content" }],
  },
  {
    folder: "GroupPolicyConfigurations",
    detailEnvelope: { beta: "valueObject" },
    label: "administrative templates",
    area: "Device configuration",
    path: "deviceManagement/groupPolicyConfigurations",
    nameKey: "displayName",
    expand: "assignments",
    extras: [
      {
        property: "definitionValues",
        path: (id) => `deviceManagement/groupPolicyConfigurations/${id}/definitionValues?$expand=definition($select=id,displayName,classType,categoryPath)`,
        each: {
          property: "presentationValues",
          path: (id, valueId) => `deviceManagement/groupPolicyConfigurations/${id}/definitionValues/${valueId}/presentationValues?$expand=presentation($select=id,label)`,
        },
      },
    ],
    restore: "create",
    assign: { key: "assignments" },
    // Intune marks templates with only built-in settings "builtIn"; one with imported settings read "unknown" in the lab (2026-11-29), not "custom".
    previewWarning: (snapshot) => (["custom", "mixed", "unknown"].includes(str(snapshot.policyConfigurationIngestionType)) ? IMPORTED_ADMX_TEMPLATE : undefined),
    readOnly: ["definitionValues", "policyConfigurationIngestionType"],
    after: (snapshot) => {
      const added = collection(snapshot.definitionValues).map(groupPolicyValue)
      return added.length ? [{ method: "POST", path: "{collection}/{id}/updateDefinitionValues", body: { added, updated: [], deletedIds: [] }, kind: "content" }] : []
    },
    // `added` is silently ignored for a definition that already has a value, and `updated` is rejected, so a changed
    // setting is deleted and added again. Deleting and adding in one request is rejected too, hence two requests.
    update: (payload, snapshot, current) => {
      if (!Array.isArray(current.definitionValues)) throw new Error("The current administrative template could not be read, so it cannot be replaced in place.")
      const wanted = new Map(collection(snapshot.definitionValues).map((value) => [definitionId(value), value]))
      const live = new Map(collection(current.definitionValues).map((value) => [definitionId(value), value]))
      const changed = (value: Item, other: Item | undefined) => !other || groupPolicyKey(other) !== groupPolicyKey(value)
      const deletedIds = [...live].filter(([id, value]) => changed(value, wanted.get(id))).map(([, value]) => str(value.id))
      const added = [...wanted].filter(([id, value]) => changed(value, live.get(id))).map(([, value]) => groupPolicyValue(value))
      return [
        patch(payload),
        ...(deletedIds.length ? [{ method: "POST", path: "{collection}/{id}/updateDefinitionValues", body: { added: [], updated: [], deletedIds }, kind: "content" } as Step] : []),
        ...(added.length ? [{ method: "POST", path: "{collection}/{id}/updateDefinitionValues", body: { added, updated: [], deletedIds: [] }, kind: "content" } as Step] : []),
      ]
    },
  },
  {
    folder: "ImportedAdmxFiles",
    label: "imported ADMX files",
    area: "Device configuration",
    path: "deviceManagement/groupPolicyUploadedDefinitionFiles",
    nameKey: "fileName",
    // The list holds every property; Graph returns the file content as null on the list and on single reads.
    keep: ["fileName", "targetNamespace", "targetPrefix", "revision", "defaultLanguageCode", "languageCodes", "status"],
    listOnly: true,
    restore: "metadata",
    limitation: IMPORTED_ADMX_LIMITATION,
  },
  {
    folder: "ReusablePolicySettings",
    detailEnvelope: { beta: "valueObject" },
    label: "reusable settings",
    area: "Device configuration",
    path: "deviceManagement/reusablePolicySettings",
    nameKey: "displayName",
    // The default response leaves out the setting itself.
    select: "id,displayName,description,settingDefinitionId,settingInstance,createdDateTime,lastModifiedDateTime,version,referencingConfigurationPolicyCount",
    restore: "create",
    readOnly: ["referencingConfigurationPolicyCount", "version"],
    // PATCH has no route; PUT updates in place.
    update: (payload) => [{ method: "PUT", path: "{collection}/{id}", body: payload, kind: "content" }],
  },
  {
    folder: "HardwareConfigurations",
    detailEnvelope: { beta: "valueObject" },
    label: "BIOS configurations",
    area: "Device configuration",
    path: "deviceManagement/hardwareConfigurations",
    nameKey: "displayName",
    expand: "assignments",
    restore: "create",
    assign: { key: "hardwareConfigurationAssignments" },
  },

  // Compliance
  {
    folder: "CompliancePolicies",
    detailEnvelope: { beta: "valueObject" },
    label: "compliance policies",
    area: "Compliance",
    path: "deviceManagement/deviceCompliancePolicies",
    nameKey: "displayName",
    expand: "scheduledActionsForRule($expand=scheduledActionConfigurations),assignments",
    expandedCollections: ["scheduledActionsForRule", "scheduledActionsForRule.scheduledActionConfigurations", "assignments"],
    expansionFallbacks: { scheduledActionsForRule: false, "scheduledActionsForRule.scheduledActionConfigurations": false },
    restore: "create",
    assign: { key: "assignments" },
    prepare: (payload) => {
      const rules = collection(payload.scheduledActionsForRule)
      if (!rules.some((rule) => collection(rule.scheduledActionConfigurations).some((action) => action.actionType === "block"))) {
        throw new Error("This compliance snapshot is missing its required block action. Create a new complete backup before restoring.")
      }
      for (const rule of rules) {
        delete rule.id
        for (const action of collection(rule.scheduledActionConfigurations)) delete action.id
      }
      return payload
    },
    // PATCH rejects scheduledActionsForRule (navigation property); scheduleActionsForRules replaces the whole set.
    update: (payload, snapshot) => {
      const body = { ...payload }
      delete body.scheduledActionsForRule
      return [
        patch(body),
        { method: "POST", path: "{collection}/{id}/scheduleActionsForRules", body: { deviceComplianceScheduledActionForRules: COMPLIANCE_RULES(snapshot) }, kind: "content" },
      ]
    },
  },
  {
    folder: "ComplianceSettingsPolicies",
    detailEnvelope: { beta: "valueObject" },
    label: "settings catalog compliance policies",
    area: "Compliance",
    path: "deviceManagement/compliancePolicies",
    nameKey: "name",
    // Graph returns an empty list when scheduledActionsForRule is expanded here, so it is read separately.
    // Assignments too, like the Settings Catalog policies these share their service with.
    expand: "settings",
    extras: [
      {
        property: "scheduledActionsForRule",
        path: (id) => `deviceManagement/compliancePolicies/${id}/scheduledActionsForRule?$expand=scheduledActionConfigurations`,
        expandedCollections: ["scheduledActionConfigurations"],
        expansionFallbacks: { scheduledActionConfigurations: false },
      },
      { property: "assignments", path: (id) => `deviceManagement/compliancePolicies/${id}/assignments` },
    ],
    assignmentsFormerlyExpanded: true,
    restore: "create",
    assign: { key: "assignments" },
    readOnly: ["scheduledActionsForRule"],
    prepare: (payload) => {
      delete payload["@odata.type"]
      for (const setting of collection(payload.settings)) delete setting.id
      return payload
    },
    // Graph ignores scheduledActionsForRule on create and applies a default block with no grace period.
    after: SET_COMPLIANCE_ACTIONS,
    // PATCH rejects `settings`. PUT replaces the policy and keeps assignments, but ignores the actions, so they are set again.
    update: (payload, snapshot) => [{ method: "PUT", path: "{collection}/{id}", body: payload, kind: "content" }, ...SET_COMPLIANCE_ACTIONS(snapshot)],
  },
  {
    folder: "ComplianceScripts",
    detailEnvelope: { beta: "valueObject" },
    label: "compliance scripts",
    area: "Compliance",
    path: "deviceManagement/deviceComplianceScripts",
    nameKey: "displayName",
    expand: "assignments",
    restore: "create",
    assign: { key: "deviceHealthScriptAssignments" },
  },
  {
    folder: "CompliancePolicySettings",
    label: "compliance policy settings",
    area: "Compliance",
    path: "deviceManagement/settings",
    nameKey: "displayName",
    singleton: { id: COMPLIANCE_SETTINGS_ID, name: "Compliance policy settings", properties: COMPLIANCE_SETTING_KEYS },
    restore: "singleton",
    // Writes go to deviceManagement itself; only the compliance settings that differ from the live tenant are sent.
    update: (_payload, snapshot, current) => complianceSettingsUpdate(snapshot, current),
    review: complianceSettingChanges,
  },

  // Endpoint security (template based profiles and security baselines)
  {
    folder: "EndpointSecurityIntents",
    detailEnvelope: { beta: "valueObject" },
    label: "security baselines and template profiles",
    area: "Endpoint security",
    path: "deviceManagement/intents",
    nameKey: "displayName",
    extras: [
      { property: "settings", path: (id) => `deviceManagement/intents/${id}/settings` },
      { property: "assignments", path: (id) => `deviceManagement/intents/${id}/assignments` },
    ],
    restore: "create",
    assign: { key: "assignments" },
    readOnly: ["isMigratingToConfigurationPolicy", "templateId", "settings"],
    createPath: (snapshot) => {
      const id = str(snapshot.templateId)
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error("The template ID must be a GUID.")
      return `deviceManagement/templates/${id}/createInstance`
    },
    prepare: (payload, snapshot) => ({
      displayName: payload.displayName ?? null,
      description: payload.description ?? null,
      roleScopeTagIds: payload.roleScopeTagIds ?? ["0"],
      settingsDelta: collection(snapshot.settings).map((setting) => {
        const copy = { ...setting }
        delete copy.id
        return copy
      }),
    }),
    // PATCH returns 204 but ignores settingsDelta; updateSettings sets the values.
    update: (payload): Step[] => [
      patch({ displayName: payload.displayName ?? null, description: payload.description ?? null, roleScopeTagIds: payload.roleScopeTagIds ?? ["0"] }),
      { method: "POST", path: "{collection}/{id}/updateSettings", body: { settings: payload.settingsDelta ?? [] }, kind: "content" },
    ],
  },

  // Scripts and remediations
  {
    folder: "PowerShellScripts",
    detailEnvelope: { beta: "valueObject" },
    label: "Windows PowerShell scripts",
    area: "Scripts and remediations",
    path: "deviceManagement/deviceManagementScripts",
    nameKey: "displayName",
    expand: "assignments",
    restore: "create",
    assign: { key: "deviceManagementScriptAssignments" },
  },
  {
    folder: "ShellScripts",
    detailEnvelope: { beta: "valueObject" },
    label: "macOS shell scripts",
    area: "Scripts and remediations",
    path: "deviceManagement/deviceShellScripts",
    nameKey: "displayName",
    expand: "assignments",
    expansionFallbacks: { assignments: false },
    restore: "create",
    assign: { key: "deviceManagementScriptAssignments" },
  },
  {
    folder: "CustomAttributeScripts",
    detailEnvelope: { beta: "valueObject" },
    label: "macOS custom attributes",
    area: "Scripts and remediations",
    path: "deviceManagement/deviceCustomAttributeShellScripts",
    nameKey: "displayName",
    expand: "assignments",
    expansionFallbacks: { assignments: false },
    restore: "create",
    assign: { key: "deviceManagementScriptAssignments" },
    // PATCH rejects the attribute's identity, even unchanged; a renamed attribute can only be restored as a copy.
    update: (payload) => {
      delete payload.displayName
      delete payload.customAttributeName
      delete payload.customAttributeType
      return [patch(payload)]
    },
  },
  {
    folder: "Remediations",
    detailEnvelope: { beta: "valueObject" },
    label: "remediations",
    area: "Scripts and remediations",
    path: "deviceManagement/deviceHealthScripts",
    nameKey: "displayName",
    expand: "assignments",
    skip: (item) => (item.isGlobalScript === true ? "Microsoft provided remediation" : undefined),
    restore: "create",
    assign: { key: "deviceHealthScriptAssignments" },
    readOnly: ["isGlobalScript", "highestAvailableVersion"],
    // deviceHealthScriptType is accepted on create but PATCH rejects it. PATCH also ignores an empty description.
    update: (payload) => {
      delete payload.deviceHealthScriptType
      return [patch(payload)]
    },
  },

  // Windows updates (update rings are device configuration profiles)
  {
    folder: "FeatureUpdateProfiles",
    detailEnvelope: { beta: "valueObject" },
    label: "feature update profiles",
    area: "Windows updates",
    path: "deviceManagement/windowsFeatureUpdateProfiles",
    nameKey: "displayName",
    expand: "assignments",
    restore: "create",
    assign: { key: "assignments" },
    readOnly: ["endOfSupportDate", "deployableContentDisplayName"],
    // PATCH fails whenever installLatestWindows10OnWindows11IneligibleDevice is sent, even unchanged.
    update: (payload) => {
      delete payload.installLatestWindows10OnWindows11IneligibleDevice
      return [patch(payload)]
    },
  },
  {
    folder: "QualityUpdateProfiles",
    detailEnvelope: { beta: "valueObject" },
    label: "expedited quality update profiles",
    area: "Windows updates",
    path: "deviceManagement/windowsQualityUpdateProfiles",
    nameKey: "displayName",
    expand: "assignments",
    restore: "create",
    assign: { key: "assignments" },
    readOnly: ["deployableContentDisplayName", "releaseDateDisplayName"],
  },
  {
    folder: "QualityUpdatePolicies",
    detailEnvelope: { beta: "valueObject" },
    label: "hotpatch quality update policies",
    area: "Windows updates",
    path: "deviceManagement/windowsQualityUpdatePolicies",
    nameKey: "displayName",
    expand: "assignments",
    restore: "create",
    assign: { key: "assignments" },
  },
  {
    folder: "DriverUpdateProfiles",
    detailEnvelope: { beta: "valueObject" },
    label: "driver update profiles",
    area: "Windows updates",
    path: "deviceManagement/windowsDriverUpdateProfiles",
    nameKey: "displayName",
    expand: "assignments",
    restore: "create",
    assign: { key: "assignments" },
    readOnly: ["newUpdates", "deviceReporting", "inventorySyncStatus", "driverInventories"],
  },

  // Apps
  {
    folder: "AppCategories",
    detailEnvelope: { beta: "valueObject" },
    label: "app categories",
    area: "Apps",
    path: "deviceAppManagement/mobileAppCategories",
    nameKey: "displayName",
    // Built-in categories carry an empty modification date.
    skip: (item) => (str(item.lastModifiedDateTime).startsWith("0001-01-01") ? "Built-in app category" : undefined),
    restore: "create",
  },
  {
    folder: "Apps",
    detailEnvelope: { beta: "valueObject" },
    label: "apps",
    area: "Apps",
    path: "deviceAppManagement/mobileApps",
    nameKey: "displayName",
    expand: "assignments,categories",
    extras: [{ property: "relationships", path: (id) => `deviceAppManagement/mobileApps/${id}/relationships` }],
    restore: "create",
    restorable: appRestoreBlocker,
    assign: { key: "mobileAppAssignments" },
    readOnly: [
      "uploadState",
      "publishingState",
      "isAssigned",
      "dependentAppCount",
      "supersedingAppCount",
      "supersededAppCount",
      "committedContentVersion",
      "size",
      "categories",
      "relationships",
      "isFeatured",
    ],
    // Categories and dependency or supersedence links are not accepted on create.
    after: (snapshot) => {
      const categories: Step[] = collection(snapshot.categories).map((category) => ({
        method: "POST",
        path: "{collection}/{id}/categories/$ref",
        body: { "@odata.id": CATEGORY_REF(str(category.id)) },
        kind: "content",
      }))
      const relationships = appLinks(snapshot)
      return relationships.length
        ? [...categories, { method: "POST", path: "{collection}/{id}/updateRelationships", body: { relationships }, kind: "content" }]
        : categories
    },
    // Linking an already linked category fails, so categories are compared with the live app.
    update: (payload, snapshot, current) => {
      for (const key of APP_CREATE_ONLY[APP_TYPE(snapshot)] ?? []) {
        if (JSON.stringify(current[key] ?? null) !== JSON.stringify(snapshot[key] ?? null)) {
          throw new Error(`${key} changed since the backup and Intune cannot change it on an existing app. Delete the app and restore it to recreate it.`)
        }
        delete payload[key]
      }
      const wanted = collection(snapshot.categories).map((category) => str(category.id))
      const present = collection(current.categories).map((category) => str(category.id))
      // updateRelationships sets the app's whole list of dependencies and superseded apps; an empty list clears it.
      const links = appLinks(snapshot)
      const linksChanged = JSON.stringify(links.map((link) => JSON.stringify(link)).sort()) !== JSON.stringify(appLinks(current).map((link) => JSON.stringify(link)).sort())
      return [
        patch(payload),
        ...(linksChanged ? [{ method: "POST", path: "{collection}/{id}/updateRelationships", body: { relationships: links }, kind: "content" } as Step] : []),
        ...wanted.filter((id) => !present.includes(id)).map((id): Step => ({ method: "POST", path: "{collection}/{id}/categories/$ref", body: { "@odata.id": CATEGORY_REF(id) }, kind: "content" })),
        ...present.filter((id) => !wanted.includes(id)).map((id): Step => ({ method: "DELETE", path: `{collection}/{id}/categories/${id}/$ref`, body: {}, kind: "content" })),
      ]
    },
  },
  {
    folder: "IosProvisioningProfiles",
    detailEnvelope: { beta: "valueObject" },
    label: "iOS app provisioning profiles",
    area: "Apps",
    path: "deviceAppManagement/iosLobAppProvisioningConfigurations",
    nameKey: "displayName",
    expand: "assignments",
    restore: "create",
    assign: { key: "iOSLobAppProvisioningConfigAssignments" },
    readOnly: ["groupAssignments", "deviceStatuses", "userStatuses"],
    previewWarning: provisioningProfileWarning,
  },
  {
    folder: "AppConfigurationPolicies",
    detailEnvelope: { beta: "valueObject" },
    label: "app configuration policies for managed devices",
    area: "App protection and configuration",
    path: "deviceAppManagement/mobileAppConfigurations",
    nameKey: "displayName",
    expand: "assignments",
    restore: "create",
    assign: { key: "assignments" },
  },
  {
    folder: "ManagedAppConfigurations",
    detailEnvelope: { beta: "valueObject" },
    label: "app configuration policies for managed apps",
    area: "App protection and configuration",
    path: "deviceAppManagement/targetedManagedAppConfigurations",
    nameKey: "displayName",
    expand: "apps,assignments",
    restore: "create",
    assign: { key: "assignments" },
    readOnly: ["apps", "deployedAppCount", "isAssigned"],
    after: (snapshot) => MANAGED_APP_TARGETS(snapshot),
    update: MANAGED_APP_UPDATE,
  },
  {
    folder: "AppProtectionIOS",
    detailEnvelope: { beta: "valueObject" },
    label: "iOS app protection policies",
    area: "App protection and configuration",
    path: "deviceAppManagement/iosManagedAppProtections",
    nameKey: "displayName",
    expand: "apps,assignments",
    restore: "create",
    assign: { key: "assignments" },
    readOnly: ["apps", "deployedAppCount", "isAssigned"],
    after: (snapshot) => MANAGED_APP_TARGETS(snapshot),
    update: MANAGED_APP_UPDATE,
  },
  {
    folder: "AppProtectionAndroid",
    detailEnvelope: { beta: "valueObject" },
    label: "Android app protection policies",
    area: "App protection and configuration",
    path: "deviceAppManagement/androidManagedAppProtections",
    nameKey: "displayName",
    expand: "apps,assignments",
    restore: "create",
    assign: { key: "assignments" },
    readOnly: ["apps", "deployedAppCount", "isAssigned"],
    after: (snapshot) => MANAGED_APP_TARGETS(snapshot),
    update: MANAGED_APP_UPDATE,
  },
  {
    folder: "AppProtectionWindows",
    detailEnvelope: { beta: "valueObject" },
    label: "Windows app protection policies",
    area: "App protection and configuration",
    path: "deviceAppManagement/windowsManagedAppProtections",
    nameKey: "displayName",
    expand: "apps,assignments",
    restore: "create",
    assign: { key: "assignments" },
    readOnly: ["apps", "deployedAppCount", "isAssigned"],
    after: (snapshot) => MANAGED_APP_TARGETS(snapshot),
    // PATCH (unlike POST) rejects a null appActionIfUnableToAuthenticateUser.
    update: (payload, snapshot) => {
      if (payload.appActionIfUnableToAuthenticateUser === null) delete payload.appActionIfUnableToAuthenticateUser
      return MANAGED_APP_UPDATE(payload, snapshot)
    },
  },
  {
    folder: "WindowsInformationProtectionMdm",
    detailEnvelope: { beta: "valueObject" },
    label: "Windows Information Protection policies for enrolled devices",
    area: "App protection and configuration",
    path: "deviceAppManagement/mdmWindowsInformationProtectionPolicies",
    nameKey: "displayName",
    expand: "assignments,protectedAppLockerFiles,exemptAppLockerFiles",
    // Graph answers the AppLocker file lists only through $expand, with an empty ID on every entry, so they are
    // stored as returned. Completing them like other collections would reject the whole policy for those IDs.
    expandedCollections: ["assignments"],
    restore: "create",
    assign: { key: "assignments" },
    readOnly: ["protectedAppLockerFiles", "exemptAppLockerFiles", "isAssigned"],
    restorable: (item) => (usesAppLocker(item) ? WIP_APP_LOCKER : undefined),
    update: (payload, snapshot, current) => {
      if (usesAppLocker(snapshot) || usesAppLocker(current)) throw new Error(WIP_APP_LOCKER)
      return [patch(payload)]
    },
  },
  {
    folder: "PolicySets",
    detailEnvelope: { beta: "valueObject" },
    label: "policy sets",
    area: "Apps",
    path: "deviceAppManagement/policySets",
    nameKey: "displayName",
    expand: "items,assignments",
    restore: "create",
    readOnly: ["status", "errorCode", "assignments"],
    prepare: (payload) => {
      payload.items = collection(payload.items).map((item) => {
        const copy: Item = { "@odata.type": item["@odata.type"] ?? null, payloadId: item.payloadId ?? null }
        for (const key of ["intent", "settings", "guidedDeploymentTags"]) if (key in item) copy[key] = item[key] ?? null
        return copy
      })
      return payload
    },
    // items cannot be patched; /update adds missing items (by payloadId), updates changed ones and deletes
    // removed ones (both by live item ID), and rejects an empty body.
    update: (payload, _snapshot, current) => {
      const { items, ...body } = payload
      const live = collection(current.items)
      const matched = new Set<Item>()
      const added: Item[] = []
      const updated: Item[] = []
      for (const item of collection(items)) {
        const existing = live.find((entry) => !matched.has(entry) && str(entry.payloadId) === str(item.payloadId))
        if (!existing) {
          added.push(item)
          continue
        }
        matched.add(existing)
        const changed = ["intent", "settings", "guidedDeploymentTags"].some((key) => key in item && sortedJson(item[key]) !== sortedJson(existing[key]))
        if (changed) updated.push({ ...item, id: str(existing.id) })
      }
      const deleted = live.filter((entry) => !matched.has(entry)).map((entry) => str(entry.id))
      return [
        patch(body),
        ...(added.length || updated.length || deleted.length
          ? [{ method: "POST", path: "{collection}/{id}/update", body: { addedPolicySetItems: added, updatedPolicySetItems: updated, deletedPolicySetItems: deleted }, kind: "content" } as Step]
          : []),
      ]
    },
    // Policy sets have no /assign action; /update sets the whole assignment list.
    after: (snapshot) => [
      { method: "POST", path: "{collection}/{id}/update", body: { assignments: collection(snapshot.assignments).map(cleanAssignment) }, kind: "assignments", replacesAll: true },
    ],
  },

  {
    folder: "SModeSupplementalPolicies",
    detailEnvelope: { beta: "valueObject" },
    label: "Windows S mode supplemental policies",
    area: "Apps",
    path: "deviceAppManagement/wdacSupplementalPolicies",
    nameKey: "displayName",
    expand: "assignments",
    // Microsoft no longer documents this resource and answers a tenant without the feature with a 401 that holds a
    // Forbidden error from the Intune service, also when the token has the permission (lab, 2026-11-29). Any other 401 still ends the backup.
    notConfigured: [{ status: 401, message: '"ErrorCode":"Forbidden"' }],
    limitation: "TenuVault backs up and compares S mode supplemental policies. Restore is not available yet: Microsoft no longer documents how to write them. Upload the policy again in Intune.",
  },

  // Windows 365. Needs the CloudPC permissions, which setup adds; without them the types are left out with one notice.
  {
    folder: "CloudPcProvisioningPolicies",
    detailEnvelope: { beta: "valueObject" },
    label: "Windows 365 provisioning policies",
    area: "Windows 365",
    ...CLOUD_PC_AVAILABILITY,
    path: "deviceManagement/virtualEndpoint/provisioningPolicies",
    nameKey: "displayName",
    expand: "assignments",
    restore: "create",
    assign: { key: "assignments" },
    // Read-only or derived values, and the deprecated forms of domainJoinConfigurations and windowsSetting.
    readOnly: ["alternateResourceUrl", "cloudPcGroupDisplayName", "createdBy", "lastModifiedBy", "gracePeriodInHours", "scopeIds", "domainJoinConfiguration", "onPremisesConnectionId", "windowsSettings"],
    restorable: cloudPcCreateBlocker,
    // Both need a further role to change, so they are only sent when they differ.
    update: (payload, _snapshot, current) => [patch(Object.fromEntries(PROVISIONING_POLICY_CHANGEABLE.filter((key) => key in payload && !hasUnknownEnum(payload[key]!)
      && !((key === "autopatch" || key === "autopilotConfiguration") && key in current && sameSnapshot(payload[key], current[key]))).map((key) => [key, payload[key] ?? null])) as Item)],
    // Graph derives the geography and region group of a named Azure region or a network connection. With an automatic region they are the
    // admin's own choice, such as for data residency, and the only record of it.
    prepare: (payload) => Array.isArray(payload.domainJoinConfigurations)
      ? { ...payload, domainJoinConfigurations: collection(payload.domainJoinConfigurations).map((join) => {
        if (!str(join.onPremisesConnectionId) && (!str(join.regionName) || str(join.regionName).toLowerCase() === "automatic")) return join
        const { geographicLocationType: _location, regionGroup: _group, ...named } = join
        return named
      }) } : payload,
    review: fixedPolicyChanges,
    warnings: (snapshot, _written, current) => [...cloudPcWarnings(snapshot), ...(current ? cloudPcLeftAsIs(snapshot, current) : [])],
  },
  {
    folder: "CloudPcUserSettings",
    detailEnvelope: { beta: "valueObject" },
    label: "Windows 365 user settings",
    area: "Windows 365",
    ...CLOUD_PC_AVAILABILITY,
    path: "deviceManagement/virtualEndpoint/userSettings",
    nameKey: "displayName",
    expand: "assignments",
    restore: "create",
    assign: { key: "assignments" },
    // Deprecated properties Microsoft still returns; the current ones carry the same settings.
    readOnly: ["selfServiceEnabled", "notificationSetting"],
    restorable: cloudPcCreateBlocker,
    update: (payload) => [patch(knownValues(payload))],
    warnings: (snapshot, _written, current) => [...cloudPcWarnings(snapshot), ...(current && hasUnknownEnum(snapshot) ? cloudPcLeftAsIs(snapshot, snapshot) : [])],
  },
  {
    folder: "CloudPcAlertRules",
    detailEnvelope: { beta: "valueObject" },
    label: "Windows 365 alert rules",
    area: "Windows 365",
    ...CLOUD_PC_AVAILABILITY,
    path: "deviceManagement/monitoring/alertRules",
    nameKey: "displayName",
    // Restore updates existing system and custom alert rules in place.
    restore: "singleton",
    inPlaceOnly: "TenuVault restores Windows 365 alert rules in place in the same tenant. A deleted custom rule cannot be created again from a backup, and rules cannot be copied to another tenant. Create the rule again in Intune.",
    warnings: (snapshot, _written, current) => (current && hasUnknownEnum(snapshot) ? cloudPcLeftAsIs(snapshot, snapshot) : []),
    prepare: (payload) => Object.fromEntries(ALERT_RULE_CHANGEABLE.filter((key) => key in payload && !hasUnknownEnum(payload[key]!)).map((key) => [key, payload[key] ?? null])) as Item,
  },
  {
    folder: "CloudPcNetworkConnections",
    detailEnvelope: { beta: "valueObject" },
    label: "Windows 365 Azure network connections",
    area: "Windows 365",
    ...CLOUD_PC_AVAILABILITY,
    path: "deviceManagement/virtualEndpoint/onPremisesConnections",
    nameKey: "displayName",
    inventory: true,
    restore: "metadata",
    limitation: "An Azure network connection is bound to an Azure subscription and virtual network, and Microsoft Graph never returns the password of the domain join account, so it is backed up as a record only. Create it again in Intune with the backed-up values and the account password.",
    // Never the domain join password (write-only in Graph anyway); health checks change on their own.
    keep: [
      "displayName", "type", "connectionType", "managedBy", "subscriptionId", "subscriptionName", "resourceGroupId", "virtualNetworkId", "virtualNetworkLocation", "subnetId",
      "adDomainName", "adDomainUsername", "domainJoinCredential.domainUserPrincipalName", "organizationalUnit", "scopeIds",
    ],
  },

  {
    folder: "CloudPkiAuthorities",
    label: "Cloud PKI certification authorities",
    area: "Cloud PKI",
    path: "deviceManagement/cloudCertificationAuthority",
    detailEnvelope: { beta: "valueObject" },
    nameKey: "displayName",
    inventory: true,
    restore: "metadata",
    limitation: "A Cloud PKI certification authority depends on a private signing key that the backup cannot recover. Restore never creates or changes an authority.",
    keep: [
      "displayName", "description", "cloudCertificationAuthorityType", "certificationAuthorityStatus", "commonName",
      "organizationName", "organizationUnit", "countryName", "stateName", "localityName",
      "subjectName", "issuerCommonName", "rootCertificateCommonName", "certificationAuthorityIssuerId", "serialNumber",
      "thumbprint", "validityStartDateTime", "validityEndDateTime", "validityPeriodInYears", "certificateKeySize",
      "cloudCertificationAuthorityHashingAlgorithm", "keyPlatform", "extendedKeyUsages", "certificateRevocationListUrl", "ocspResponderUri",
      "certificateDownloadUrl", "scepServerUrl", "roleScopeTagIds",
    ],
  },

  // Enrollment
  {
    folder: "EnrollmentConfigurations",
    detailEnvelope: { beta: "valueObject" },
    label: "enrollment configurations",
    area: "Enrollment",
    path: "deviceManagement/deviceEnrollmentConfigurations",
    nameKey: "displayName",
    expand: "assignments",
    restore: "create",
    restorable: (item) => (item.priority === 0 ? "This is the tenant default. Restore updates it in place." : undefined),
    assign: { key: "enrollmentConfigurationAssignments" },
    exclusionsUnsupported: true,
    readOnly: ["priority", "deviceEnrollmentConfigurationType"],
    // New configurations get the next free priority; put the backed-up order back.
    after: (snapshot) =>
      typeof snapshot.priority === "number" && snapshot.priority > 0
        ? [{ method: "POST", path: "{collection}/{id}/setPriority", body: { priority: snapshot.priority }, kind: "content" }]
        : [],
    // Replacing never reorders the tenant's configurations.
    update: (payload) => [patch(payload)],
  },
  {
    folder: "AutopilotProfiles",
    detailEnvelope: { beta: "valueObject" },
    label: "Windows Autopilot deployment profiles",
    area: "Enrollment",
    path: "deviceManagement/windowsAutopilotDeploymentProfiles",
    nameKey: "displayName",
    expand: "assignments",
    restore: "create",
    assign: "post",
    // language, extractHardwareHash, enableWhiteGlove and outOfBoxExperienceSettings are deprecated and rejected on create.
    readOnly: ["assignedDevices", "managementServiceAppId", "language", "extractHardwareHash", "enableWhiteGlove", "outOfBoxExperienceSettings"],
  },
  {
    folder: "AutopilotDevices",
    label: "Windows Autopilot devices",
    area: "Enrollment",
    path: "deviceManagement/windowsAutopilotDeviceIdentities",
    // Graph answers $select on this collection and its items with a server error, so nothing is selected.
    nameKey: "serialNumber",
    keep: AUTOPILOT_DEVICE_PROPERTIES,
    listOnly: true,
    locateBy: "serialNumber",
    inventory: true,
    // Microsoft Graph never returns the hardware hash, so a device that is gone cannot be registered again from a backup.
    restore: "create",
    restorable: () => AUTOPILOT_DEVICE_REIMPORT,
    update: (_payload, snapshot, current) => autopilotDeviceUpdate(snapshot, current),
    review: autopilotDeviceChanges,
    warnings: () => [AUTOPILOT_DEVICE_DELAY],
  },
  {
    folder: "CorporateDeviceIdentifiers",
    label: "corporate device identifiers",
    area: "Enrollment",
    path: "deviceManagement/importedDeviceIdentities",
    nameKey: "importedDeviceIdentifier",
    keep: CORPORATE_IDENTIFIER_PROPERTIES,
    listOnly: true,
    entryId: corporateIdentifierId,
    inventory: true,
    restore: "create",
    // Single creates and updates have no route; the import action does both. See corporate-identifiers.
    createPath: () => CORPORATE_IDENTIFIER_IMPORT,
    prepare: (_payload, snapshot) => corporateIdentifierCreate(snapshot),
    created: corporateIdentifierCreated,
    update: (_payload, snapshot, current) => corporateIdentifierUpdate(snapshot, current),
    review: corporateIdentifierChanges,
  },
  {
    folder: "AppleEnrollmentProfiles",
    detailEnvelope: { beta: "valueObject" },
    label: "Apple user enrollment profiles",
    area: "Enrollment",
    path: "deviceManagement/appleUserInitiatedEnrollmentProfiles",
    nameKey: "displayName",
    expand: "assignments",
    restore: "create",
    assign: "post",
    readOnly: ["priority"],
  },
  {
    folder: "AppleAutomatedEnrollment",
    detailEnvelope: { beta: "valueObject" },
    label: "Apple automated device enrollment tokens and profiles",
    area: "Enrollment",
    path: "deviceManagement/depOnboardingSettings",
    nameKey: "tokenName",
    extras: [{ property: "enrollmentProfiles", path: (id) => `deviceManagement/depOnboardingSettings/${id}/enrollmentProfiles` }],
    restore: "singleton",
    inPlaceOnly: "Restore Apple enrollment profiles in place in the same tenant only. If the token is missing, it must be uploaded again in Intune first. Its Apple ID and token name must match exactly one token.",
    neverStoredKeys: ["adminAccountPassword"],
    update: (_payload, snapshot, current) => enrollmentPlan(snapshot, current).steps,
    review: (snapshot, current) => enrollmentPlan(snapshot, current).changes,
    previewWarning: snapshot => profileWarnings(snapshot).join(" ") || undefined,
    warnings: (snapshot, _written, current) => current ? enrollmentPlan(snapshot, current).warnings : profileWarnings(snapshot),
  },
  {
    folder: "AndroidEnrollmentProfiles",
    detailEnvelope: { beta: "valueObject" },
    label: "Android Enterprise enrollment profiles",
    area: "Enrollment",
    path: "deviceManagement/androidDeviceOwnerEnrollmentProfiles",
    nameKey: "displayName",
    restore: "create",
    readOnly: ["tokenValue", "tokenCreationDateTime", "enrolledDeviceCount", "qrCodeContent", "qrCodeImage"],
    // Graph requires a token expiry on create; a restored profile gets a new token valid for 90 days.
    prepare: (payload) => {
      payload.tokenExpirationDateTime = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString()
      return payload
    },
    // Updating keeps the live token, so its expiry is not sent.
    update: (payload, snapshot) => {
      if (str(snapshot.enrollmentMode).startsWith("corporateOwnedAOSP")) {
        const body: Item = {}
        for (const key of AOSP_PATCHABLE) if (payload[key] !== undefined && payload[key] !== null) body[key] = payload[key] ?? null
        if (payload.deviceNameTemplate === null) body.deviceNameTemplate = ""
        return [patch(body)]
      }
      const body = { ...payload }
      for (const key of ["tokenExpirationDateTime", "accountId", "enrollmentTokenUsageCount"]) delete body[key]
      return [patch(body)]
    },
  },
  {
    folder: "DeviceCategories",
    detailEnvelope: { beta: "valueObject" },
    label: "device categories",
    area: "Enrollment",
    path: "deviceManagement/deviceCategories",
    nameKey: "displayName",
    restore: "create",
  },
  {
    folder: "TermsAndConditions",
    detailEnvelope: { beta: "valueObject" },
    label: "terms and conditions",
    area: "Enrollment",
    path: "deviceManagement/termsAndConditions",
    nameKey: "displayName",
    // termsAndConditions cannot expand assignments.
    extras: [{ property: "assignments", path: (id) => `deviceManagement/termsAndConditions/${id}/assignments` }],
    restore: "create",
    assign: "post",
    exclusionsUnsupported: true,
    readOnly: ["acceptanceStatuses", "groupAssignments"],
    // Graph requires a version of at least 1.
    prepare: (payload, snapshot) => {
      payload.version = typeof snapshot.version === "number" && snapshot.version >= 1 ? snapshot.version : 1
      return payload
    },
    // Replacing keeps the live version number, so users are not asked to accept the terms again.
    update: (payload) => {
      delete payload.version
      return [patch(payload)]
    },
  },

  // Tenant administration
  {
    folder: "MicrosoftTunnelConfigurations",
    label: "Microsoft Tunnel configurations",
    area: "Tenant administration",
    path: "deviceManagement/microsoftTunnelConfigurations",
    detailEnvelope: { beta: "valueObject" },
    nameKey: "displayName",
    // Omit the deprecated routesInclude and routesExclude mirrors and the volatile lastUpdateDateTime.
    keep: TUNNEL_SETTINGS,
    keepAsRead: true,
    restore: "create",
    prepare: payload => selectedProperties(payload, TUNNEL_SETTINGS),
    previewWarning: () => TUNNEL_WARNING,
    warnings: (_snapshot, _written, current) => current ? [TUNNEL_WARNING] : [],
  },
  {
    folder: "MicrosoftTunnelSites",
    label: "Microsoft Tunnel sites",
    area: "Tenant administration",
    path: "deviceManagement/microsoftTunnelSites",
    detailEnvelope: { beta: "valueObject" },
    nameKey: "displayName",
    expand: "microsoftTunnelConfiguration",
    expandedCollections: [],
    keep: [...TUNNEL_SITE, "microsoftTunnelConfiguration.id", "microsoftTunnelConfiguration.displayName"],
    keepAsRead: true,
    restore: "create",
    restorable: item => tunnelConfigurationId(item) ? undefined : TUNNEL_MISSING,
    prepare: payload => {
      const id = tunnelConfigurationId(payload)
      if (!id) throw new Error(TUNNEL_MISSING)
      // The containment property takes a nested reference on both POST and PATCH.
      return { ...selectedProperties(payload, TUNNEL_SITE), microsoftTunnelConfiguration: { "@odata.type": "#microsoft.graph.microsoftTunnelConfiguration", id } }
    },
    previewWarning: () => `${TUNNEL_WARNING} ${TUNNEL_REGISTER}`,
    warnings: (_snapshot, _written, current) => [current ? TUNNEL_WARNING : TUNNEL_REGISTER],
  },
  {
    folder: "RemoteHelpSettings",
    label: "Remote Help settings",
    area: "Tenant administration",
    path: "deviceManagement/remoteAssistanceSettings",
    nameKey: "displayName",
    singleton: { id: "remoteAssistanceSettings", name: "Remote Help settings", properties: REMOTE_HELP },
    unavailable: [{ status: 403, code: "Forbidden", message: "RemoteAssistService" }],
    optionalAvailabilityReason: "Remote Help settings were not read. The tenant may have no Remote Help license, or Microsoft may not allow this sign-in to read them.",
    restore: "singleton",
    update: payload => [{ method: "PATCH", path: "{collection}", body: selectedProperties(payload, REMOTE_HELP), kind: "content" }],
  },
  {
    folder: "WindowsDataProcessorSettings",
    label: "Windows data processor settings",
    area: "Tenant administration",
    path: "deviceManagement/dataProcessorServiceForWindowsFeaturesOnboarding",
    nameKey: "displayName",
    singleton: { id: "dataProcessorServiceForWindowsFeaturesOnboarding", name: "Windows data processor settings", properties: ["hasValidWindowsLicense", "areDataProcessorServiceForWindowsFeaturesEnabled"] },
    restore: "metadata",
    limitation: "An administrator must personally confirm the Windows license and consent to data processing in Intune.",
  },
  {
    folder: "AssignmentFilters",
    detailEnvelope: { beta: "valueObject" },
    label: "assignment filters",
    area: "Tenant administration",
    path: "deviceManagement/assignmentFilters",
    nameKey: "displayName",
    restore: "create",
    readOnly: ["payloads"],
    // PATCH rejects `platform` ("Platform cannot be changed"), even unchanged.
    update: (payload) => {
      delete payload.platform
      return [patch(payload)]
    },
  },
  {
    folder: "ScopeTags",
    detailEnvelope: { beta: "valueObject" },
    label: "scope tags",
    area: "Tenant administration",
    path: "deviceManagement/roleScopeTags",
    nameKey: "displayName",
    // $expand=assignments returns an empty list for scope tags.
    extras: [{ property: "assignments", path: (id) => `deviceManagement/roleScopeTags/${id}/assignments` }],
    skip: (item) => (item.isBuiltIn === true ? "Built-in scope tag" : undefined),
    restore: "create",
    assign: { key: "assignments" },
    readOnly: ["isBuiltIn"],
  },
  {
    folder: "RoleDefinitions",
    detailEnvelope: { beta: "valueObject" },
    label: "Intune roles",
    area: "Tenant administration",
    path: "deviceManagement/roleDefinitions",
    nameKey: "displayName",
    // Expanded role assignments come back without members and scopes, so each is read on its own.
    extras: [
      {
        property: "roleAssignments",
        path: (id) => `deviceManagement/roleDefinitions/${id}/roleAssignments`,
        each: { path: (_id, assignmentId) => `deviceManagement/roleAssignments/${assignmentId}` },
      },
    ],
    skip: (item) => (item.isBuiltIn === true ? "Built-in role" : undefined),
    restore: "create",
    assignmentWarning: "Restoring this role with its assignments recreates the role memberships in the backup, including any revoked since. Review who gets this role in Intune.",
    readOnly: ["isBuiltIn", "isBuiltInRoleDefinition", "roleAssignments", "permissions"],
    after: (snapshot) =>
      collection(snapshot.roleAssignments).map((assignment) => {
        const body = cleanAssignment(assignment)
        body["roleDefinition@odata.bind"] = "https://graph.microsoft.com/beta/deviceManagement/roleDefinitions('{id}')"
        return { method: "POST", path: "deviceManagement/roleAssignments", body, kind: "assignments" } as Step
      }),
  },
  {
    folder: "BuiltInRoleAssignments",
    detailEnvelope: { beta: "valueObject" },
    label: "built-in Intune roles",
    area: "Tenant administration",
    path: "deviceManagement/roleDefinitions",
    listQuery: "$filter=isBuiltIn%20eq%20true",
    nameKey: "displayName",
    // Microsoft changes the permissions of built-in roles, so only the name is kept with the assignments.
    keep: BUILT_IN_ROLE_PROPERTIES,
    extras: [
      {
        property: "roleAssignments",
        path: (id) => `deviceManagement/roleDefinitions/${id}/roleAssignments`,
        each: { path: (_id, assignmentId) => `deviceManagement/roleAssignments/${assignmentId}` },
      },
    ],
    skip: (item) => (item.isBuiltIn === true ? undefined : "Custom role"),
    restore: "create",
    restorable: () => BUILT_IN_ROLE_CREATE,
    previewWarning: () => BUILT_IN_ROLE_PREVIEW,
    update: (_payload, snapshot, current) => builtInRoleUpdate(snapshot, current),
    review: builtInRoleChanges,
  },
  {
    folder: "NotificationTemplates",
    detailEnvelope: { beta: "valueObject" },
    label: "compliance notification templates",
    area: "Tenant administration",
    path: "deviceManagement/notificationMessageTemplates",
    nameKey: "displayName",
    expand: "localizedNotificationMessages",
    restore: "create",
    readOnly: ["localizedNotificationMessages"],
    after: (snapshot) => localizedMessages(snapshot).map((body) => ({ method: "POST", path: "{collection}/{id}/localizedNotificationMessages", body, kind: "content" }) as Step),
    // Messages are matched by locale so replacing never adds a second message for the same language.
    update: (payload, snapshot, current) => {
      const live = new Map(collection(current.localizedNotificationMessages).map((message) => [str(message.locale), str(message.id)]))
      const wanted = localizedMessages(snapshot)
      const locales = new Set(wanted.map((message) => str(message.locale)))
      return [
        patch(payload),
        ...wanted.map((body): Step => {
          const existing = live.get(str(body.locale))
          return existing
            ? { method: "PATCH", path: `{collection}/{id}/localizedNotificationMessages/${existing}`, body, kind: "content" }
            : { method: "POST", path: "{collection}/{id}/localizedNotificationMessages", body, kind: "content" }
        }),
        ...[...live].filter(([locale]) => !locales.has(locale)).map(([, messageId]): Step => ({ method: "DELETE", path: `{collection}/{id}/localizedNotificationMessages/${messageId}`, body: {}, kind: "content" })),
      ]
    },
  },
  {
    folder: "Branding",
    detailEnvelope: { beta: "valueObject" },
    label: "Company Portal branding",
    area: "Tenant administration",
    path: "deviceManagement/intuneBrandingProfiles",
    nameKey: "profileName",
    expand: "assignments",
    // Images are only returned when selected one at a time.
    extras: BRANDING_IMAGES.map((image) => ({ property: image, single: true, path: (id: string) => `deviceManagement/intuneBrandingProfiles/${id}?$select=id,${image}` })),
    restore: "create",
    restorable: (item) => (item.isDefaultProfile === true ? "This is the default branding. Restore updates it in place." : undefined),
    assign: { key: "assignments" },
    readOnly: ["isDefaultProfile"],
    // Graph refuses to create a profile with logos; they are set right after.
    prepare: (payload) => {
      for (const image of BRANDING_IMAGES) delete payload[image]
      return payload
    },
    after: (snapshot) => {
      const images: Item = {}
      for (const image of BRANDING_IMAGES) if (snapshot[image]) images[image] = snapshot[image] ?? null
      return Object.keys(images).length ? [{ method: "PATCH", path: "{collection}/{id}", body: images, kind: "content" }] : []
    },
    // disableClientTelemetry is accepted on create but not on PATCH. An image the backup recorded as empty is cleared.
    update: (payload, snapshot) => {
      delete payload.disableClientTelemetry
      const images: Item = {}
      for (const image of BRANDING_IMAGES) if (image in snapshot) images[image] = snapshot[image] ?? null
      return [patch(payload), ...(Object.keys(images).length ? [patch(images)] : [])]
    },
  },
  {
    folder: "DeviceCleanupRules",
    detailEnvelope: { beta: "valueObject" },
    label: "device clean-up rules",
    area: "Tenant administration",
    path: "deviceManagement/managedDeviceCleanupRules",
    nameKey: "displayName",
    restore: "create",
  },
  {
    folder: "MultiAdminApprovalPolicies",
    detailEnvelope: { beta: "valueObject" },
    label: "multi admin approval policies",
    area: "Tenant administration",
    path: "deviceManagement/operationApprovalPolicies",
    nameKey: "displayName",
    restore: "create",
  },
  {
    folder: "DerivedCredentials",
    detailEnvelope: { beta: "valueObject" },
    label: "derived credential settings",
    area: "Tenant administration",
    path: "deviceManagement/derivedCredentials",
    nameKey: "displayName",
    restore: "create",
    // Intune keeps one derived credential setting per tenant and refuses any change to it (403 on PATCH, 500 on a second create).
    limitation: DERIVED_CREDENTIAL_LIMIT,
    // Graph leaves the type out of reads but refuses a create without it.
    prepare: (payload) => ({ "@odata.type": DERIVED_CREDENTIAL_TYPE, ...payload }),
    update: () => {
      throw new Error(DERIVED_CREDENTIAL_LIMIT)
    },
    warnings: () => ["Profiles that use derived credentials refer to this setting by its ID. When the restore creates a new copy, point those profiles to it. Changing the issuer can require users to enroll for a derived credential again."],
  },
  // Connectors and tokens: a record of what the tenant set up, never restored.
  {
    ...connector("ApplePushCertificate", "Apple MDM push certificate", "deviceManagement/applePushNotificationCertificate", "The Apple MDM push certificate"),
    nameKey: "displayName",
    // The certificate itself is never kept; the Apple ID and topic are what renewing it needs.
    singleton: { id: "ApplePushCertificate", name: "Apple MDM push certificate", properties: ["appleIdentifier", "topicIdentifier", "certificateSerialNumber", "expirationDateTime", "lastModifiedDateTime"] },
    notConfigured: [{ status: 404 }],
  },
  {
    ...connectorCollection("VppTokens", "Apple VPP tokens", "deviceAppManagement/vppTokens", "An Apple VPP token"),
    nameKey: "displayName",
    displayName: (item) => str(item.displayName) || str(item.organizationName) || undefined,
    // Never the token; state and sync results change on their own.
    keep: ["displayName", "organizationName", "appleId", "vppTokenAccountType", "expirationDateTime", "automaticallyUpdateApps", "countryOrRegion", "locationName", "dataSharingConsentGranted", "roleScopeTagIds"],
  },
  {
    ...connectorCollection("CertificateConnectors", "certificate connectors", "deviceManagement/ndesConnectors", "A certificate connector"),
    nameKey: "displayName",
    displayName: (item) => str(item.displayName) || str(item.machineName) || undefined,
    keep: ["displayName", "machineName", "enrolledDateTime", "roleScopeTagIds"],
  },
  {
    ...connectorCollection("MobileThreatDefenseConnectors", "Mobile Threat Defense connectors", "deviceManagement/mobileThreatDefenseConnectors", "A Mobile Threat Defense connector"),
    nameKey: "displayName",
    displayName: (item) => str(item.partnerDisplayName) || MTD_PARTNERS[str(item.id).toLowerCase()] || undefined,
    keep: [
      "partnerDisplayName", "androidEnabled", "iosEnabled", "windowsEnabled", "macEnabled",
      "androidMobileApplicationManagementEnabled", "iosMobileApplicationManagementEnabled", "windowsMobileApplicationManagementEnabled",
      "androidDeviceBlockedOnMissingPartnerData", "iosDeviceBlockedOnMissingPartnerData", "windowsDeviceBlockedOnMissingPartnerData", "macDeviceBlockedOnMissingPartnerData",
      "partnerUnsupportedOsVersionBlocked", "partnerUnresponsivenessThresholdInDays",
      "allowPartnerToCollectIOSApplicationMetadata", "allowPartnerToCollectIOSPersonalApplicationMetadata",
      "allowPartnerToCollectIosCertificateMetadata", "allowPartnerToCollectIosPersonalCertificateMetadata",
      "microsoftDefenderForEndpointAttachEnabled", "grantMobileThreatDefensePartnerRole", "launchMobileThreatDefensePartnerOnSetupEnabled",
    ],
  },
  {
    ...connectorCollection("DeviceManagementPartners", "device management partners", "deviceManagement/deviceManagementPartners", "A device management partner"),
    nameKey: "displayName",
    skip: (item) => (unusedPartner(item) ? "Partner not set up" : undefined),
    // Not the dates devices are marked noncompliant or removed: Graph moves them with every partner heartbeat.
    keep: ["displayName", "partnerAppType", "singleTenantAppId", "isConfigured", "groupsRequiringPartnerEnrollment"],
  },
  {
    ...connectorCollection("ComplianceManagementPartners", "compliance partners", "deviceManagement/complianceManagementPartners", "A compliance partner"),
    nameKey: "displayName",
    skip: (item) => (unusedPartner(item) ? "Partner not set up" : undefined),
    keep: [
      "displayName", "macOsOnboarded", "linuxOnboarded", "androidOnboarded", "iosOnboarded",
      "macOsEnrollmentAssignments", "linuxEnrollmentAssignments", "androidEnrollmentAssignments", "iosEnrollmentAssignments",
    ],
  },
  {
    ...connectorCollection("RemoteAssistancePartners", "remote assistance partners", "deviceManagement/remoteAssistancePartners", "A remote assistance partner"),
    nameKey: "displayName",
    skip: (item) => (item.onboardingStatus === "notOnboarded" ? "Partner not set up" : undefined),
    keep: ["displayName", "onboardingUrl", "onboardingStatus"],
  },
  {
    ...connector("ManagedGooglePlay", "Managed Google Play", "deviceManagement/androidManagedStoreAccountEnterpriseSettings", "The Managed Google Play connection"),
    nameKey: "displayName",
    skip: (item) => (item.bindStatus === "notBound" ? "Managed Google Play is not connected" : undefined),
    // Never the enrollment company codes (they hold enrollment tokens); app sync times change on their own.
    singleton: {
      id: "ManagedGooglePlay",
      name: "Managed Google Play",
      properties: ["bindStatus", "managedGooglePlayEnterpriseType", "ownerUserPrincipalName", "ownerOrganizationName", "enrollmentTarget", "targetGroupIds", "deviceOwnerManagementEnabled", "androidDeviceOwnerFullyManagedEnrollmentEnabled", "managedGooglePlayInitialScopeTagIds"],
    },
  },
  // Conditional Access (Entra ID). An opt-in service module: see shared/services/modules.
  {
    folder: "NamedLocations",
    label: "named locations",
    area: "Conditional Access",
    path: "identity/conditionalAccess/namedLocations",
    nameKey: "displayName",
    restore: "create",
    readOnly: ["deletedDateTime"],
  },
  {
    folder: "AuthenticationStrengths",
    label: "authentication strengths",
    area: "Conditional Access",
    path: "identity/conditionalAccess/authenticationStrength/policies",
    nameKey: "displayName",
    skip: (item) => (item.policyType === "builtIn" ? "Built-in authentication strength" : undefined),
    restore: "create",
    readOnly: ["policyType", "requirementsSatisfied", "deletedDateTime"],
    maxNameLength: 30,
    prepare: strengthBody,
    update: strengthUpdate,
  },
  {
    folder: "ConditionalAccessPolicies",
    label: "Conditional Access policies",
    area: "Conditional Access",
    path: "identity/conditionalAccess/policies",
    nameKey: "displayName",
    restore: "create",
    restorable: (item) => (isMicrosoftManaged(item) ? MICROSOFT_MANAGED : undefined),
    readOnly: ["templateId", "deletedDateTime"],
    // A created policy is never enforced; see createState.
    prepare: (payload) => {
      policyBody(payload)
      payload.state = createState(payload.state)
      return payload
    },
    update: (payload, snapshot, current) => {
      if (isMicrosoftManaged(snapshot) || isMicrosoftManaged(current)) throw new Error(MICROSOFT_MANAGED)
      payload.state = replaceState(snapshot.state, Object.keys(current).length ? current.state : snapshot.state)
      return [patch(payload)]
    },
    review: policyChanges,
    warnings: policyWarnings,
  },
  ...ENTRA_TYPES,
]

for (const type of INTUNE_TYPES) {
  if (deferredPrivilegedRestore(type.folder)) {
    delete type.restore
    type.limitation = DEFERRED_RESTORE_MESSAGE
  }
}

export const TYPE_BY_FOLDER = new Map(INTUNE_TYPES.map((type) => [type.folder.toLowerCase(), type]))

/** What may be written for a type. A type without a declared restore kind can never be written. */
export function restoreCapability(type: Pick<IntuneType, "restore">): RestoreCapability {
  return type.restore ?? "none"
}

export function typeForFolder(folder: string): IntuneType | undefined {
  return TYPE_BY_FOLDER.get(folder.toLowerCase())
}

export function itemName(type: IntuneType, item: Item): string {
  if (type.singleton) return type.singleton.name
  const named = type.displayName?.(item)
  if (named) return named
  return String(item[type.nameKey] ?? item.displayName ?? item.name ?? item.id ?? "unnamed")
}

/**
 * Restores objects other objects refer to first (scope tags, filters, categories, templates, and the
 * named locations and authentication strengths Conditional Access policies use), and policy sets last
 * because they list other objects. Objects recreated with a new ID are remapped in later snapshots.
 */
const FIRST = ["ScopeTags", "AssignmentFilters", "RoleDefinitions", "AppCategories", "DeviceCategories", "NotificationTemplates", "ReusablePolicySettings", "NamedLocations", "AuthenticationStrengths", "MicrosoftTunnelConfigurations"]
const LAST = ["PolicySets"]

export function restoreOrder(paths: string[]): string[] {
  const rank = (path: string) => {
    const folder = path.split("/")[1] ?? ""
    if (FIRST.includes(folder)) return FIRST.indexOf(folder)
    if (LAST.includes(folder)) return 1000
    const index = INTUNE_TYPES.findIndex((type) => type.folder.toLowerCase() === folder.toLowerCase())
    return 100 + (index < 0 ? 900 : index)
  }
  return [...paths].sort((a, b) => rank(a) - rank(b))
}
