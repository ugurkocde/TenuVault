/** Only numeric and boolean values pass by default. String fields need an additional
 * enum or version check in the projector. A blank entry admits inventory only. */
const protection = "pinRequired minimumPinLength maximumPinRetries fingerprintBlocked managedBrowserRequired dataBackupBlocked apps"
const script = "runAsAccount runAs32Bit enforceSignatureCheck runAsRoot retryCount"
const compliance = "passwordRequired passwordMinimumLength passwordExpirationDays passwordMinutesOfInactivityBeforeLock passwordPreviousPasswordBlockCount storageRequireEncryption secureBootEnabled codeIntegrityEnabled bitLockerEnabled firewallEnabled antivirusRequired antiSpywareRequired osMinimumVersion osMaximumVersion scheduledActionsForRule"
export const inventoryFields = new Map(Object.entries({
  DeviceConfigurations: compliance + " cameraBlocked usbBlocked bluetoothBlocked screenCaptureBlocked storageBlockRemovableStorage wiFiBlocked factoryResetBlocked omaSettings qualityUpdatesDeferralPeriodInDays featureUpdatesDeferralPeriodInDays driversExcluded qualityUpdatesPaused featureUpdatesPaused",
  ConfigurationPolicies: "platforms technologies settingCount",
  GroupPolicyConfigurations: "definitionValues",
  ImportedAdmxFiles: "status",
  ReusablePolicySettings: "referencingConfigurationPolicyCount",
  HardwareConfigurations: "isAssigned",
  CompliancePolicies: compliance,
  ComplianceSettingsPolicies: "platforms technologies settingCount scheduledActionsForRule",
  ComplianceScripts: script,
  CompliancePolicySettings: "secureByDefault deviceComplianceCheckinThresholdDays isScheduledActionEnabled enhancedJailBreak",
  EndpointSecurityIntents: "isAssigned settings",
  PowerShellScripts: script,
  ShellScripts: script,
  CustomAttributeScripts: "customAttributeType",
  Remediations: script,
  FeatureUpdateProfiles: "featureUpdateVersion installLatestWindows10OnWindows11IneligibleDevice",
  QualityUpdateProfiles: "expeditedUpdateSettings.daysUntilForcedReboot",
  QualityUpdatePolicies: "isHotpatchEnabled",
  DriverUpdateProfiles: "approvalType deploymentDeferralInDays",
  AppCategories: "",
  Apps: "isFeatured publishingState categories relationships",
  IosProvisioningProfiles: "isAssigned",
  AppConfigurationPolicies: "targetedMobileApps",
  ManagedAppConfigurations: "apps",
  AppProtectionIOS: protection,
  AppProtectionAndroid: protection,
  AppProtectionWindows: protection,
  WindowsInformationProtectionMdm: "revokeOnUnenroll rightsManagementServicesTemplateIdConfigured protectedAppLockerFiles exemptAppLockerFiles",
  PolicySets: "items",
  SModeSupplementalPolicies: "isAssigned",
  CloudPcProvisioningPolicies: "enableSingleSignOn provisioningType",
  CloudPcUserSettings: "localAdminEnabled selfServiceEnabled",
  CloudPcAlertRules: "enabled",
  CloudPcNetworkConnections: "healthCheckStatus",
  CloudPkiAuthorities: "status",
  EnrollmentConfigurations: "priority limit",
  AutopilotProfiles: "enableWhiteGlove enrollmentStatusScreenSettings.hideInstallationProgress outOfBoxExperienceSettings.hidePrivacySettings outOfBoxExperienceSettings.hideEULA",
  AutopilotDevices: "enrollmentState",
  CorporateDeviceIdentifiers: "importedDeviceIdentityType",
  AppleEnrollmentProfiles: "priority",
  AppleAutomatedEnrollment: "enrollmentProfiles",
  AndroidEnrollmentProfiles: "enrollmentMode",
  DeviceCategories: "",
  TermsAndConditions: "acceptanceStatementRequired",
  MicrosoftTunnelConfigurations: "listenPort networkTunnelingEnabled",
  MicrosoftTunnelSites: "upgradeAutomatically",
  RemoteHelpSettings: "remoteAssistanceState allowSessionsToUnenrolledDevices blockChat",
  WindowsDataProcessorSettings: "hasValidWindowsLicense areDataProcessorServiceForWindowsFeaturesEnabled",
  AssignmentFilters: "platform assignmentFilterManagementType",
  ScopeTags: "isBuiltIn",
  RoleDefinitions: "isBuiltIn roleAssignments rolePermissions",
  BuiltInRoleAssignments: "roleAssignments",
  NotificationTemplates: "localizedNotificationMessages",
  Branding: "showLogo showDisplayName",
  DeviceCleanupRules: "deviceInactivityBeforeRetirementInDays enabled",
  MultiAdminApprovalPolicies: "policyType",
  DerivedCredentials: "notificationType",
  ApplePushCertificate: "",
  VppTokens: "state automaticallyUpdateApps",
  CertificateConnectors: "state",
  MobileThreatDefenseConnectors: "partnerState androidEnabled iosEnabled windowsEnabled",
  DeviceManagementPartners: "partnerState isConfigured",
  ComplianceManagementPartners: "partnerState androidOnboarded iosOnboarded",
  RemoteAssistancePartners: "onboardingStatus",
  ManagedGooglePlay: "bindStatus",
  NamedLocations: "isTrusted ipRanges countriesAndRegions includeUnknownCountriesAndRegions",
  AuthenticationStrengths: "policyType allowedCombinations",
  ConditionalAccessPolicies: "",
  DeviceRegistrationPolicy: "userDeviceQuota multiFactorAuthConfiguration azureADJoin.isAdminConfigurable azureADRegistration.isAdminConfigurable",
  MdmEnrollmentPolicies: "appliesTo",
  MamEnrollmentPolicies: "appliesTo",
  AuthenticationMethodsPolicy: "authenticationMethodConfigurations policyMigrationState",
  AuthenticationContexts: "isAvailable",
  TermsOfUseAgreements: "isViewingBeforeAcceptanceRequired isPerDeviceAcceptanceRequired files",
  Groups: "securityEnabled mailEnabled isAssignableToRole onPremisesSyncEnabled",
  GroupLifecyclePolicies: "groupLifetimeInDays managedGroupTypes",
  OwnerlessGroupPolicy: "enabled",
  EntraDevices: "accountEnabled isManaged isCompliant",
}))

export const enumValues = new Set((
  "enabled disabled active inactive true false unknown configured notConfigured pending error failed success published processing " +
  "none all selected builtIn custom system user automatic manual include exclude required available uninstall availableWithoutEnrollment " +
  "android androidForWork androidEnterprise androidDeviceAdministrator iOS iPadOS macOS windows windows10 windows10AndLater linux " +
  "mdm appleRemoteManagement microsoftSense endpointPrivilegeManagement managedDevices managedApps " +
  "imei serialNumber manufacturerModelSerial enrolled notContacted assigned dynamic string integer dateTime " +
  "connected disconnected onboarded notOnboarded bound valid invalid dedicated shared personal pooled " +
  "corporateOwnedDedicatedDevice corporateOwnedFullyManaged corporateOwnedWorkProfile migrationInProgress migrationComplete " +
  "mfa compliantDevice domainJoinedDevice approvedApplication compliantApplication passwordChange block AND OR " +
  "low medium high hidden unknownFutureValue browser mobileAppsAndDesktopClients exchangeActiveSync other " +
  "internalGuest b2bCollaborationGuest b2bCollaborationMember b2bDirectConnectUser otherExternalUser serviceProvider enumerated " +
  "deviceCodeFlow authenticationTransfer minor moderate elevated easSupported windowsPhone riskRemediation verifiedID " +
  "primaryAndSecondaryAuthentication secondaryAuthentication mcasConfigured monitorOnly blockDownloads strictEnforcement strictLocation " +
  "everyTime timeBased days hours always never reportOnly"
).toLowerCase().split(" "))
