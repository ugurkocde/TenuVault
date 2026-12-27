import type { DocumentItem } from "../../shared/documentation"
import { graphPropertyNames } from "../../portal/lib/audit/graph-property-schema"
import { COMPLIANCE_SETTINGS } from "../../shared/intune/compliance-settings"
import { definitionLabel, humanize } from "../../shared/intune/drift-format"
import type { Item } from "../../shared/intune/registry"
import { REDACTED, redactMcpPayload } from "../mcp/redactor"
import { enumValues, inventoryFields } from "./projection-fields"

export const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Item : undefined
export function title(value: unknown): string {
  if (typeof value !== "string" || value.length > 256 || redactMcpPayload(value) === REDACTED ||
      /[<>{}]|:\/\/|(?:password|token|secret|key|authorization)\s*[:=]|[a-z0-9+/]{64}/i.test(value)) return ""
  return value.replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/gu, " ").trim()
}

const restrictions = "passwordBlockSimple passwordRequiredType passwordMinimumCharacterSetCount passwordRequiredToUnlockFromIdle passwordSignInFailureCountBeforeFactoryReset rootedDevicesBlocked jailbrokenDevicesBlocked deviceThreatProtectionEnabled deviceThreatProtectionRequiredSecurityLevel defenderEnabled defenderVersion defenderSignatureUpdateOverdueDaysRequireCompliance activeFirewallRequired requireHealthyDeviceReport requireDeviceCompliancePolicy requireDeviceEncryption encryptionRequired securityBlockJailbrokenDevices minimumSecurityPatchLevel"
const passcode = "passcodeBlockSimple passcodeExpirationDays passcodeMinimumCharacterSetCount passcodeMinimumLength passcodeMinutesOfInactivityBeforeLock passcodeMinutesOfInactivityBeforeScreenTimeout passcodePreviousPasscodeBlockCount passcodeRequired passcodeRequiredType"
const compliance = [
  restrictions, passcode,
  "managedEmailProfileRequired osMaximumBuildVersion osMinimumBuildVersion mobileOsMaximumVersion mobileOsMinimumVersion restrictedApps",
  "advancedThreatProtectionRequiredSecurityLevel configurationManagerComplianceRequired earlyLaunchAntiMalwareDriverEnabled firmwareProtectionEnabled kernelDmaProtectionEnabled memoryIntegrityEnabled rtpEnabled signatureOutOfDate tpmRequired validOperatingSystemBuildRanges virtualizationBasedSecurityEnabled wslDistributions",
  "firewallBlockAllIncoming firewallEnableStealthMode gatekeeperAllowedAppSource systemIntegrityProtectionEnabled requireNoPendingSystemUpdates",
  "minAndroidSecurityPatchLevel passwordMinimumLetterCharacters passwordMinimumLowerCaseCharacters passwordMinimumNonLetterCharacters passwordMinimumNumericCharacters passwordMinimumSymbolCharacters passwordMinimumUpperCaseCharacters passwordPreviousPasswordCountToBlock passwordRequireToUnlockFromIdle requiredPasswordComplexity",
  "securityBlockDeviceAdministratorManagedDevices securityDisableUsbDebugging securityPreventInstallAppsFromUnknownSources securityRequireCompanyPortalAppIntegrity securityRequireGooglePlayServices securityRequireIntuneAppIntegrity securityRequireSafetyNetAttestationBasicIntegrity securityRequireSafetyNetAttestationCertifiedDevice securityRequireUpToDateSecurityProviders securityRequireVerifyApps securityRequiredAndroidSafetyNetEvaluationType",
  "workProfileInactiveBeforeScreenLockInMinutes workProfilePasswordExpirationInDays workProfilePasswordMinimumLength workProfilePasswordRequiredType workProfilePreviousPasswordBlockCount workProfileRequirePassword workProfileRequiredPasswordComplexity",
].join(" ")
const device = [
  restrictions, passcode,
  "wiFiSecurityType wifiSecurityType connectAutomatically connectWhenNetworkNameIsHidden connectToPreferredNetwork forceFIPSCompliance disableMacAddressRandomization proxySetting proxySettings proxyManualPort meteredConnectionLimit authenticationMethod eapType",
  "deploymentChannel compliantAppListType compliantAppsList systemExtensionsAllowed criticalUpdateBehavior configDataUpdateBehavior firmwareUpdateBehavior allOtherUpdateBehavior updateScheduleType maxUserDeferralsCount priority",
  "edgeCookiePolicy cellularData defenderMonitorFileActivity defenderPromptForSampleSubmission defenderSystemScanSchedule defenderPotentiallyUnwantedAppActionSetting startMenuAppListVisibility startMenuMode safeSearchFilter",
  "allowDeviceHealthMonitoring qualityUpdatesPauseStartDate featureUpdatesPauseStartDate",
  "prereleaseFeatures qualityUpdatesPauseExpiryDateTime featureUpdatesPauseExpiryDateTime updateWeeks featureUpdatesRollbackWindowInDays qualityUpdatesRollbackStartDateTime featureUpdatesRollbackStartDateTime postponeRebootUntilAfterDeadlineForQualityUpdates postponeRebootUntilAfterDeadlineForFeatureUpdates updateNotificationLevel installationSchedule.scheduledInstallDay installationSchedule.scheduledInstallTime",
].join(" ")
const protection = [
  "appGroupType targetedAppManagementLevels deployedAppCount allowedDataStorageLocations allowedDataIngestionLocations allowedInboundDataTransferSources allowedOutboundDataTransferDestinations allowedOutboundClipboardSharingLevel allowedOutboundClipboardSharingExceptionLength",
  "organizationalCredentialsRequired saveAsBlocked printBlocked contactSyncBlocked simplePinBlocked pinCharacterSet minimumPinLength pinRequired maximumPinRetries previousPinBlockCount dataBackupBlocked",
  "managedBrowser notificationRestriction maximumAllowedDeviceThreatLevel mobileThreatDefenseRemediationAction dialerRestrictionLevel protectedMessagingRedirectAppType purviewContentEvaluationRequired",
  "periodBeforePinReset periodOfflineBeforeAccessCheck periodOfflineBeforeWipeIsEnforced periodOnlineBeforeAccessCheck pinRequiredInsteadOfBiometricTimeout gracePeriodToBlockAppsDuringOffClockHours",
  "appDataEncryptionType screenCaptureConfigurationState genmojiConfigurationState writingToolsConfigurationState",
  "requiredAndroidSafetyNetAppsVerificationType requiredAndroidSafetyNetDeviceAttestationType requiredAndroidSafetyNetEvaluationType blockAfterCompanyPortalUpdateDeferralInDays warnAfterCompanyPortalUpdateDeferralInDays wipeAfterCompanyPortalUpdateDeferralInDays",
].join(" ")
const protectionCounts = new Set([
  "allowedInboundDataTransferSourceApps", "allowedOutboundDataTransferDestinationApps", "approvedKeyboards", "exemptedAppPackages",
  "managedUniversalLinks", "exemptedUniversalLinks", "exemptedAppProtocols", "mobileThreatDefensePartnerPriority",
])
const transferAppFields = ["allowedInboundDataTransferSourceApps", "allowedOutboundDataTransferDestinationApps"]
const connectorSwitches = [
  "androidMobileApplicationManagementEnabled", "iosMobileApplicationManagementEnabled", "windowsMobileApplicationManagementEnabled",
  "androidDeviceBlockedOnMissingPartnerData", "iosDeviceBlockedOnMissingPartnerData", "windowsDeviceBlockedOnMissingPartnerData",
  "macDeviceBlockedOnMissingPartnerData", "partnerUnsupportedOsVersionBlocked", "allowPartnerToCollectIOSApplicationMetadata",
  "allowPartnerToCollectIOSPersonalApplicationMetadata", "allowPartnerToCollectIosCertificateMetadata",
  "allowPartnerToCollectIosPersonalCertificateMetadata", "grantMobileThreatDefensePartnerRole", "launchMobileThreatDefensePartnerOnSetupEnabled",
  "partnerSupportsIosCertificateSync", "partnerSupportsIosMam", "partnerSupportsAndroidMam", "partnerSupportsWindowsMam",
]
// These fields use Graph enum values outside the historical inventory's
// vocabulary. Accept only the live fields listed here, including flag sets.
const liveEnums = new Map([
  ["technologies", ["linuxMdm", "windowsOsRecovery", "android", "declarativeDeviceManagement"]],
  ["assignmentFilterManagementType", ["devices", "apps"]],
  ["publishingState", ["notPublished"]],
  ["bindStatus", ["notBound", "binding"]],
  ["partnerState", ["unresponsive", "unavailable"]],
])
const autopilot = [
  "deviceType extractHardwareHash hardwareHashExtractionEnabled preprovisioningAllowed",
  "outOfBoxExperienceSettings.userType outOfBoxExperienceSettings.deviceUsageType outOfBoxExperienceSettings.skipKeyboardSelectionPage outOfBoxExperienceSettings.hideEscapeLink",
  "outOfBoxExperienceSetting.userType outOfBoxExperienceSetting.deviceUsageType outOfBoxExperienceSetting.keyboardSelectionPageSkipped outOfBoxExperienceSetting.escapeLinkHidden outOfBoxExperienceSetting.privacySettingsHidden outOfBoxExperienceSetting.eulaHidden",
].join(" ")
const additional: Record<string, string> = {
  DeviceConfigurations: device + " bluetoothBlockAdvertising bluetoothBlockDiscoverable browserBlockPopups browserBlockAutofill cameraBlocked cloudBlockBackup cloudBlockDocumentSync defenderRequireRealTimeMonitoring defenderRequireBehaviorMonitoring defenderRequireCloudProtection defenderScanType diagnosticDataSubmissionMode diagnosticsDataSubmissionMode automaticUpdateMode businessReadyUpdatesOnly microsoftUpdateServiceAllowed userPauseAccess userWindowsUpdateScanAccess allowWindows11Upgrade deadlineForFeatureUpdatesInDays deadlineForQualityUpdatesInDays deadlineGracePeriodInDays postponeRebootUntilAfterDeadline autoRestartNotificationDismissal deliveryOptimizationMode installationSchedule.activeHoursStart installationSchedule.activeHoursEnd",
  CompliancePolicies: compliance,
  EnrollmentConfigurations: "platformType deviceEnrollmentConfigurationType installProgressTimeoutInMinutes blockDeviceSetupRetryByUser allowDeviceUseBeforeProfileAndAppInstallComplete allowDeviceResetOnInstallFailure showInstallationProgress showInstallationProgressInOutOfBoxExperienceOnly installQualityUpdates selectedMobileAppIds pinMinimumLength pinMaximumLength pinUppercaseCharactersUsage pinLowercaseCharactersUsage pinSpecialCharactersUsage state pinPreviousBlockCount pinExpirationInDays enhancedBiometricsState securityKeyForSignIn enhancedSignInSecurity",
  AutopilotProfiles: autopilot,
  GroupPolicyConfigurations: "policyConfigurationIngestionType",
  AssignmentFilters: "evaluationMode",
  AppProtectionIOS: protection, AppProtectionAndroid: protection, AppProtectionWindows: protection,
  ManagedAppConfigurations: "appGroupType customSettings",
  AppConfigurationPolicies: "encodedSettingXmlSizeInBytes settings",
  FeatureUpdateProfiles: "endOfSupportDate rolloutSettings.offerStartDateTimeInUTC rolloutSettings.offerEndDateTimeInUTC rolloutSettings.offerIntervalInDays",
  QualityUpdateProfiles: "expeditedUpdateSettings.qualityUpdateRelease expeditedUpdateSettings.qualityUpdateClassification",
  DeviceCleanupRules: "deviceCleanupRuleType platform",
  ComplianceManagementPartners: "linuxOnboarded macOsOnboarded",
  DeviceManagementPartners: "partnerAppType",
  NotificationTemplates: "brandingOptions",
  Branding: "enrollmentAvailability companyPortalBlockedActions",
  ManagedGooglePlay: "deviceOwnerManagementEnabled androidDeviceOwnerFullyManagedEnrollmentEnabled enrollmentTarget",
  MobileThreatDefenseConnectors: "macEnabled partnerUnresponsivenessThresholdInDays microsoftDefenderForEndpointAttachEnabled",
  CompliancePolicySettings: "deviceInactivityBeforeRetirementInDay androidDeviceAdministratorEnrollmentEnabled ignoreDevicesForUnsupportedSettingsEnabled enableLogCollection enableAutopilotDiagnostics enableEnhancedTroubleshootingExperience enableDeviceGroupMembershipReport m365AppDiagnosticsEnabled",
  PolicySets: "status",
}

// These additional paths contain flags, counts, versions, dates or Intune enums.
// Never flatten a general property bag or print arbitrary string setting values.
function display(value: unknown): string {
  if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return String(value)
  if (Array.isArray(value)) return String(value.length)
  if (typeof value !== "string" || !title(value)) return ""
  // Preserve Graph durations verbatim, including zero and fractional seconds.
  if (/^P(?:\d+W|(?=\d|T\d)(?:\d+Y)?(?:\d+M)?(?:\d+D)?(?:T(?=\d)(?:\d+H)?(?:\d+M)?(?:\d+(?:\.\d+)?S)?)?)$/.test(value)) return value
  if (/^[A-Za-z][A-Za-z0-9]{0,55}$/.test(value)) return humanize(value)
  return /^[\d.:TZ+-]{1,35}$/.test(value) ? value : ""
}

export function enrich(folder: string, row: Item, item: DocumentItem) {
  const fields = item.fields.filter(f => !f.empty && f.label !== "Top-level properties omitted" && f.label !== "Coverage" &&
    !(f.coverage && f.label === "OMA values" && Array.isArray(row.omaSettings) && !row.omaSettings.length))
  const shown = new Set<string>()
  const schema = graphPropertyNames(folder, row["@odata.type"])
  if (folder === "MobileThreatDefenseConnectors") for (const key of connectorSwitches) schema.add(key)
  for (const path of inventoryFields.get(folder)?.split(" ") ?? []) {
    if (!path) continue
    // A collection count cannot stand in for the values explicitly withheld
    // from a custom profile or an administrative template.
    if (path === "omaSettings" || (path === "definitionValues" && fields.some(f => f.coverage && f.label === "ADMX presentation values"))) continue
    const label = humanize(path)
    const field = fields.find(f => (f.countOf ?? f.label) === label)
    if (!field) continue
    const value = row[path]
    const options = liveEnums.get(path)
    if (options && typeof value === "string" && title(value)) {
      const tokens = value.split(",").map(token => token.trim())
      if (tokens.every(token => options.includes(token) || enumValues.has(token.toLowerCase()))) field.value = tokens.map(humanize).join(", ")
    }
    if (field.value !== "Value withheld") shown.add(path)
  }
  const labels = new Map(fields.map(f => [f.label, f.value]))
  const add = (label: string, value: string) => {
    if (!value || labels.has(label)) return
    fields.push({ label, value })
    labels.set(label, value)
  }
  const type = row["@odata.type"]
  if (typeof type === "string" && /^#microsoft\.graph\.[a-z0-9]{1,90}$/i.test(type))
    add("Type", humanize(type.slice("#microsoft.graph.".length)))
  const paths = additional[folder]?.split(" ") ?? []
  if (folder.startsWith("AppProtection")) {
    // Opt in only to schema-defined launch actions, version bounds and counts.
    // Custom URIs, identifiers and app lists never become literal field values.
    for (const key of schema) {
      if (/^appActionIf[A-Z]|^(?:minimum|maximum)(?:Required|Warning|Wipe)[A-Za-z]+Version$/.test(key) ||
          (protectionCounts.has(key) && Array.isArray(row[key]))) paths.push(key)
    }
    // Windows uses an enum for unrestricted lists. Never emit app identifiers.
    for (const key of transferAppFields) {
      if (row[key] === "none" || row[key] === "allApps") paths.push(key)
    }
  }
  for (const path of paths) {
    const value = path.split(".").reduce<unknown>((parent, key) => record(parent)?.[key], row)
    const shownValue = display(value)
    if (!shownValue) continue
    const label = (path === "rtpEnabled" ? "Real-time protection enabled" : humanize(path)) + (Array.isArray(value) ? " (count)" : "")
    add(label, shownValue)
    if (labels.get(label) === shownValue) shown.add(path)
  }
  if (folder === "AutopilotProfiles") {
    for (const key of ["language", "locale"]) {
      const language = row[key]
      if (typeof language !== "string" || !/^(?:os-default|[a-z]{2,3}(?:-[a-z]{4})?(?:-[a-z]{2}|-\d{3})?)$/i.test(language)) continue
      add(humanize(key), language)
      shown.add(key)
    }
  }
  if (folder === "DeviceConfigurations" && typeof row.configDeviceHealthMonitoringScope === "string") {
    // Graph sends these options together as a comma-separated string. The
    // separate custom scope may contain arbitrary text and stays withheld.
    const options = row.configDeviceHealthMonitoringScope.split(",").map(value => value.trim())
    if (options.length <= 2 && options.every(value => value === "bootPerformance" || value === "windowsUpdates")) {
      add("Device health monitoring scope", options.map(humanize).join(", "))
      shown.add("configDeviceHealthMonitoringScope")
    }
  }
  if (folder === "CompliancePolicySettings") for (const setting of COMPLIANCE_SETTINGS) {
    if (!(setting.key in row)) continue
    const field = fields.find(f => f.label === humanize(setting.key))
    if (field) Object.assign(field, { label: setting.label, value: setting.format(row[setting.key]) })
  }
  if (folder === "EnrollmentConfigurations") {
    for (const platform of ["platform", "android", "androidForWork", "ios", "mac", "macOS", "windows", "windowsHomeSku", "windowsMobile", "linux", "tvos", "visionOS"]) {
      const property = platform + "Restriction"
      const restriction = record(row[property])
      if (!restriction) continue
      const label = platform === "platform" ? display(row.platformType) || "Platform" : humanize(platform)
      for (const key of ["platformBlocked", "personalDeviceEnrollmentBlocked", "isServerEnrollmentBlocked", "osMinimumVersion", "osMaximumVersion", "blockedManufacturers", "blockedSkus"]) {
        const value = display(restriction[key])
        if (!value) continue
        add(label + " · " + humanize(key) + (Array.isArray(restriction[key]) ? " (count)" : ""), value)
        shown.add(property + "." + key)
      }
    }
  }
  // Cover additional switches only when Graph declares them for this subtype.
  // Never infer that arbitrary strings, numbers, or nested payloads are safe.
  for (const key of schema) {
    if (typeof row[key] !== "boolean" || bookkeeping.has(key) || shown.has(key)) continue
    add(humanize(key), String(row[key]))
    shown.add(key)
  }
  if (folder === "AppleAutomatedEnrollment" && Array.isArray(row.enrollmentProfiles)) {
    for (const profile of row.enrollmentProfiles) {
      const name = title(record(profile)?.displayName)
      const auth = record(profile)?.requiresUserAuthentication
      if (name) fields.push({ label: "Enrollment profile", value: name + (typeof auth === "boolean" ? " · User authentication " + (auth ? "required" : "optional") : "") })
    }
  }
  if (folder === "NotificationTemplates") {
    if (title(row.defaultLocale)) shown.add("defaultLocale")
    add("Default language", title(row.defaultLocale))
    if (Array.isArray(row.localizedNotificationMessages)) add("Languages (count)", String(row.localizedNotificationMessages.length))
  }
  if (folder === "Apps" && title(row.publisher)) {
    add("Publisher", title(row.publisher))
    shown.add("publisher")
  }
  if (folder === "ConfigurationPolicies" || folder === "ComplianceSettingsPolicies") {
    if (Array.isArray(row.settings)) shown.add("settings")
    const template = record(row.templateReference)
    if (title(template?.templateDisplayName)) {
      add("Template", title(template?.templateDisplayName))
      shown.add("templateReference.templateDisplayName")
    }
    for (const key of ["templateFamily", "templateDisplayVersion"]) {
      const raw = template?.[key]
      const value = key === "templateDisplayVersion" && typeof raw === "string" && /^Version [0-9.H]{1,20}$/.test(raw) ? raw : display(raw)
      if (value) {
        add(humanize(key), value)
        shown.add("templateReference." + key)
      }
    }
    if (shown.has("templateReference.templateDisplayName")) shown.add("templateReference.templateId")
  }
  if (folder === "ReusablePolicySettings" && fields.some(f => f.setting)) {
    shown.add("settingInstance")
    shown.add("settingDefinitionId")
  }
  if (folder === "EndpointSecurityIntents" && typeof row.templateId === "string" && /^[a-f0-9-]{36}$/i.test(row.templateId)) {
    add("Template ID", row.templateId)
    shown.add("templateId")
  }
  if (folder === "Branding") shown.add("profileName")
  if (folder === "AppleAutomatedEnrollment") shown.add("tokenName")
  if (folder === "MobileThreatDefenseConnectors") shown.add("partnerDisplayName")
  if (folder === "ImportedAdmxFiles") shown.add("fileName")
  if (folder === "AssignmentFilters" && row.rule) add("Filter expression", "Value withheld")
  if (folder === "GroupPolicyConfigurations" && Array.isArray(row.definitionValues)) {
    const definitions = new Map<string, string>()
    for (const value of row.definitionValues) {
      const definition = record(record(value)?.definition)
      if (definition?.id && title(definition.displayName)) definitions.set("Definition " + definition.id, title(definition.displayName))
    }
    for (const f of fields) f.label = definitions.get(f.label) ?? f.label
  }
  for (const f of fields) {
    if (f.setting && f.label.endsWith(" " + f.setting.definitionId))
      f.label = f.label.slice(0, -f.setting.definitionId.length) + definitionLabel(f.setting.definitionId)
    if (folder === "EndpointSecurityIntents" && f.label.startsWith("Setting ")) f.label = definitionLabel(f.label.slice(8))
  }
  if (Array.isArray(row.scheduledActionsForRule)) for (const rule of row.scheduledActionsForRule) {
    const actions = record(rule)?.scheduledActionConfigurations
    if (Array.isArray(actions)) for (const action of actions) {
      const kind = display(record(action)?.actionType)
      const hours = record(action)?.gracePeriodHours
      if (kind && typeof hours === "number") fields.push({ label: "Noncompliance action", value: kind + " · " + hours + " hours" })
    }
  }
  if (folder === "RoleDefinitions") roleActions(row, fields, shown)
  item.fields = fields
  discloseOmissions(row, item, shown)
  if (item.assignments.length === 1 && item.assignments[0] === "No assignments") item.assignments = []
  delete item.assignmentKeys
}

const bookkeeping = new Set(["id", "name", "displayName", "description", "version", "createdDateTime", "lastModifiedDateTime",
  "roleScopeTagIds", "roleScopeTags", "supportsScopeTags", "creationSource", "assignments", "assignmentsIncomplete", "collectionStatus",
  "lastHeartbeatDateTime", "lastConnectionDateTime", "lastAppSyncDateTime", "lastAppSyncStatus"])

// Graph can return the same actions under both the current and legacy keys.
function roleActions(row: Item, fields: DocumentItem["fields"], shown: Set<string>) {
  const seen = new Set<string>()
  for (const property of ["rolePermissions", "permissions"]) {
    const permissions = row[property]
    if (!Array.isArray(permissions)) continue
    let complete = true
    const include = (label: string, values: unknown) => {
      if (values == null) return
      if (!Array.isArray(values)) { complete = false; return }
      for (const value of values) {
        if (typeof value !== "string" || !/^[a-z0-9./_* -]{1,150}$/i.test(value) || !title(value)) {
          complete = false
          continue
        }
        const key = label + ":" + value
        if (!seen.has(key)) fields.push({ label, value })
        seen.add(key)
      }
    }
    for (const permission of permissions) {
      const entry = record(permission)
      const actions = entry?.resourceActions
      if (!Array.isArray(actions) && !Array.isArray(entry?.actions)) complete = false
      include("Allowed", entry?.actions)
      if (Array.isArray(actions)) for (const action of actions) {
        const resource = record(action)
        if (!resource || (!resource.allowedResourceActions && !resource.notAllowedResourceActions)) complete = false
        include("Allowed", resource?.allowedResourceActions)
        include("Excluded", resource?.notAllowedResourceActions)
      }
    }
    if (complete) shown.add(property)
    else shown.delete(property)
  }
}

function configured(key: string, value: unknown) {
  if (key.includes("@odata.") || value == null) return false
  if (typeof value === "string") return !!value.trim() && value !== "notConfigured"
  return typeof value !== "object" || Object.keys(value).length > 0
}

// Count a nested gap once per top-level property. Only the count crosses the
// bridge, never an unknown key, its value, or a recursively flattened payload.
export function discloseOmissions(row: Item, item: DocumentItem, shown: Set<string>) {
  const omitted = Object.entries(row).filter(([key, value]) => {
    if (bookkeeping.has(key) || shown.has(key) || !configured(key, value)) return false
    const nested = record(value)
    return !nested || Object.entries(nested).some(([child, v]) => configured(child, v) && !shown.has(key + "." + child))
  }).length
  if (omitted) {
    item.omitted = omitted
    item.fields.push({ label: "Top-level properties omitted", value: String(omitted), coverage: true })
  }
}
