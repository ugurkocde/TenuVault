/**
 * What TenuVault covers of the Intune admin center, feature by feature, in the names the admin center
 * uses. Several features are one Microsoft Graph collection (every Endpoint security family is a
 * settings catalog policy, every enrollment restriction an enrollment configuration), so the backup
 * types alone do not answer "is this backed up?".
 *
 * The app shows this table under Backup & Restore and the docs site renders the same rows, so both say
 * the same. A test checks that every folder named here is a registry type and that the status agrees
 * with the type's restore capability.
 */

export type CoverageStatus = "full" | "partial" | "reference" | "none"

export const COVERAGE_STATUS: Record<CoverageStatus, { label: string; description: string }> = {
  full: { label: "Backed up and restorable", description: "Backed up with its settings and, where Intune has them, its assignments. Compared for drift and restorable." },
  partial: { label: "Partly", description: "Backed up and compared, but part of it is not read or cannot be restored. The note says which part." },
  reference: { label: "Backed up for reference", description: "Backed up and compared for drift, never written back. Microsoft Graph does not return what a restore would need." },
  none: { label: "Not backed up", description: "Not part of a backup. The note says why." },
}

export type CoverageArea = "Endpoint security" | "Devices" | "Apps" | "Tenant administration"

export interface CoverageRow {
  id: string
  area: CoverageArea
  /** Where the feature is in the Intune admin center. */
  section: string
  feature: string
  status: CoverageStatus
  /** First stable version with this coverage. */
  since?: string
  /** Registry folders that hold the feature; empty when it is not backed up. */
  folders: readonly string[]
  note: string
}

const SETTINGS_CATALOG = "A settings catalog policy: backed up with Settings catalog and endpoint security policies."

export const COVERAGE_ROWS: readonly CoverageRow[] = [
  // Endpoint security
  { id: "antivirus", area: "Endpoint security", section: "Manage", feature: "Antivirus (Windows, macOS, Linux, including exclusions and ConfigMgr tenant attach)", status: "full", folders: ["ConfigurationPolicies", "EndpointSecurityIntents"], note: `${SETTINGS_CATALOG} Older template profiles are backed up with Security baselines and template profiles.` },
  { id: "disk-encryption", area: "Endpoint security", section: "Manage", feature: "Disk encryption (BitLocker, Personal Data Encryption, FileVault)", status: "full", folders: ["ConfigurationPolicies", "EndpointSecurityIntents"], note: SETTINGS_CATALOG },
  { id: "firewall", area: "Endpoint security", section: "Manage", feature: "Firewall policies and rules, Hyper-V firewall, firewall reusable settings", status: "full", folders: ["ConfigurationPolicies", "ReusablePolicySettings", "EndpointSecurityIntents"], note: `${SETTINGS_CATALOG} Reusable settings are restored first.` },
  { id: "endpoint-detection", area: "Endpoint security", section: "Manage", feature: "Endpoint detection and response (Windows, macOS, Linux)", status: "full", folders: ["ConfigurationPolicies"], note: `${SETTINGS_CATALOG} The onboarding package is a setting value.` },
  { id: "app-control", area: "Endpoint security", section: "Manage", feature: "App Control for Business", status: "full", folders: ["ConfigurationPolicies"], note: SETTINGS_CATALOG },
  { id: "attack-surface-reduction", area: "Endpoint security", section: "Manage", feature: "Attack surface reduction (ASR rules, exploit protection, device control, app and browser isolation)", status: "full", folders: ["ConfigurationPolicies", "ReusablePolicySettings"], note: SETTINGS_CATALOG },
  { id: "account-protection", area: "Endpoint security", section: "Manage", feature: "Account protection (Windows Hello for Business, Credential Guard, local group membership, Windows LAPS)", status: "full", folders: ["ConfigurationPolicies", "EndpointSecurityIntents"], note: SETTINGS_CATALOG },
  { id: "endpoint-privilege-management", area: "Endpoint security", section: "Manage", feature: "Endpoint Privilege Management (elevation rules and settings, certificate reusable settings)", status: "full", folders: ["ConfigurationPolicies", "ReusablePolicySettings"], note: SETTINGS_CATALOG },
  { id: "security-baselines", area: "Endpoint security", section: "Overview", feature: "Security baselines", status: "full", folders: ["EndpointSecurityIntents", "ConfigurationPolicies"], note: "Template based baselines with their settings, and baselines that are settings catalog policies." },
  { id: "threat-defense-connectors", area: "Endpoint security", section: "Setup", feature: "Microsoft Defender for Endpoint and Mobile Threat Defense connectors", status: "reference", folders: ["MobileThreatDefenseConnectors"], note: "Records the configured platforms and compliance settings. Reconnect the partner in Intune." },

  // Devices
  { id: "device-profiles", area: "Devices", section: "Configuration", feature: "Device configuration profiles (all platforms and templates, including Wi-Fi, VPN, certificates, custom OMA-URI and update rings)", status: "full", folders: ["DeviceConfigurations"], note: "Encrypted OMA-URI values are read in plain text; a profile whose value Microsoft returned masked cannot be restored from that backup." },
  { id: "settings-catalog", area: "Devices", section: "Configuration", feature: "Settings catalog policies (Windows, macOS, iOS/iPadOS, Linux)", status: "full", folders: ["ConfigurationPolicies"], note: "With all settings and assignments." },
  { id: "administrative-templates", area: "Devices", section: "Configuration", feature: "Administrative templates", status: "full", folders: ["GroupPolicyConfigurations"], note: "With every configured setting. A template that uses imported ADMX files restores only while the same files are imported in the tenant." },
  { id: "admx-import", area: "Devices", section: "Configuration", feature: "Import ADMX (imported ADMX and ADML files)", status: "reference", folders: ["ImportedAdmxFiles"], note: "File name, namespace, revision, languages and status. Microsoft Graph does not return the file content, so the files have to be imported again in Intune." },
  { id: "bios-configurations", area: "Devices", section: "Configuration", feature: "BIOS configurations", status: "full", folders: ["HardwareConfigurations"], note: "Whatever formats Microsoft Graph returns (documented: Dell, Surface, Surface Dock)." },
  { id: "compliance-policies", area: "Devices", section: "Compliance", feature: "Compliance policies (all platforms, including Android device administrator)", status: "full", folders: ["CompliancePolicies", "ComplianceSettingsPolicies"], note: "With their actions for noncompliance." },
  { id: "compliance-settings", area: "Devices", section: "Compliance", feature: "Compliance policy settings and notification templates", status: "full", folders: ["CompliancePolicySettings", "NotificationTemplates"], note: "The tenant-wide settings are replaced in place." },
  { id: "compliance-scripts", area: "Devices", section: "Compliance", feature: "Custom compliance scripts (Windows, Linux)", status: "full", folders: ["ComplianceScripts"], note: "" },
  { id: "platform-scripts", area: "Devices", section: "Scripts and remediations", feature: "Platform scripts (Windows PowerShell, macOS shell, macOS custom attributes) and remediations", status: "full", folders: ["PowerShellScripts", "ShellScripts", "CustomAttributeScripts", "Remediations"], note: "Linux scripts are settings catalog policies. Remediations provided by Microsoft are skipped." },
  { id: "windows-updates", area: "Devices", section: "Windows updates", feature: "Update rings, feature updates, expedited quality updates, hotpatch and driver updates", status: "full", folders: ["DeviceConfigurations", "FeatureUpdateProfiles", "QualityUpdateProfiles", "QualityUpdatePolicies", "DriverUpdateProfiles"], note: "Update rings are device configuration profiles." },
  { id: "autopatch", area: "Devices", section: "Windows updates", feature: "Windows Autopatch groups and release rings", status: "partial", folders: ["DeviceConfigurations", "FeatureUpdateProfiles"], note: "The update rings and feature update profiles Autopatch creates are backed up; Autopatch groups themselves are owned by the service." },
  { id: "automatic-enrollment", area: "Devices", section: "Enrollment", feature: "Automatic enrollment scopes (MDM and MAM user scope)", status: "full", since: "0.7.0", folders: ["MdmEnrollmentPolicies", "MamEnrollmentPolicies"], note: "A signed-in admin with an extra permission can restore the scope in place. TenuVault compares service URLs and leaves them unchanged." },
  { id: "co-management", area: "Devices", section: "Enrollment", feature: "Co-management authority", status: "full", folders: ["EnrollmentConfigurations"], note: "Backed up with enrollment configurations." },
  { id: "enrollment-configurations", area: "Devices", section: "Enrollment", feature: "Enrollment restrictions, Enrollment Status Page, Windows Hello for Business, Windows Backup and Restore, enrollment notifications", status: "full", folders: ["EnrollmentConfigurations", "NotificationTemplates"], note: "One collection holds every enrollment configuration subtype. Tenant defaults are replaced in place." },
  { id: "autopilot-profiles", area: "Devices", section: "Enrollment", feature: "Windows Autopilot deployment profiles", status: "full", folders: ["AutopilotProfiles"], note: "" },
  { id: "autopilot-preparation", area: "Devices", section: "Enrollment", feature: "Windows Autopilot device preparation policies", status: "partial", folders: ["ConfigurationPolicies"], note: "Settings and user group assignments are backed up and restored (lab verified). The device group is not: Microsoft Graph refuses to read or set it for an app." },
  { id: "autopilot-devices", area: "Devices", section: "Enrollment", feature: "Windows Autopilot devices", status: "partial", folders: ["AutopilotDevices"], note: "Group tag, user and device name are backed up and restored on registered devices. Microsoft Graph never returns the hardware hash, so a deleted device cannot be registered again." },
  { id: "corporate-identifiers", area: "Devices", section: "Enrollment", feature: "Corporate device identifiers", status: "full", folders: ["CorporateDeviceIdentifiers"], note: "IMEI, serial number, and manufacturer, model and serial number identifiers. A deleted identifier is imported again." },
  { id: "apple-push-certificate", area: "Devices", section: "Enrollment", feature: "Apple MDM push certificate", status: "reference", folders: ["ApplePushCertificate"], note: "Records the Apple ID, topic, serial number and expiry. Notifications warn before and at expiry. Renew the certificate in Intune with the same Apple ID." },
  { id: "apple-automated-enrollment", area: "Devices", section: "Enrollment", feature: "Apple automated device enrollment profiles (iOS/iPadOS and macOS)", status: "full", since: "0.7.0", folders: ["AppleAutomatedEnrollment"], note: "Restore profiles in place under an existing Apple token in the same tenant." },
  { id: "apple-enrollment-tokens", area: "Devices", section: "Enrollment", feature: "Apple automated device enrollment tokens", status: "reference", folders: ["AppleAutomatedEnrollment"], note: "Upload the Apple token in Intune before restoring its profiles." },
  { id: "apple-user-enrollment", area: "Devices", section: "Enrollment", feature: "Apple user enrollment profiles", status: "full", folders: ["AppleEnrollmentProfiles"], note: "" },
  { id: "android-enrollment", area: "Devices", section: "Enrollment", feature: "Android Enterprise enrollment profiles", status: "full", folders: ["AndroidEnrollmentProfiles"], note: "A restored profile gets a new enrollment token valid for 90 days." },
  { id: "managed-google-play", area: "Devices", section: "Enrollment", feature: "Managed Google Play", status: "reference", folders: ["ManagedGooglePlay"], note: "Records the owner and enrollment settings for connected tenants. Reconnect with a Google account in Intune." },
  { id: "enrollment-tools", area: "Devices", section: "Enrollment", feature: "Device enrollment managers, Activation Lock bypass codes, Apple Configurator", status: "none", folders: [], note: "Not configuration Microsoft Graph returns: accounts, per-device secrets or no documented resource." },
  { id: "device-organization", area: "Devices", section: "Organize devices", feature: "Device categories, assignment filters, device clean-up rules, policy sets", status: "full", folders: ["DeviceCategories", "AssignmentFilters", "DeviceCleanupRules", "PolicySets"], note: "Policy sets are restored last because they list other objects." },
  { id: "maintenance-windows", area: "Devices", section: "Windows updates", feature: "Maintenance windows for Windows updates", status: "full", folders: ["ConfigurationPolicies"], note: SETTINGS_CATALOG },
  { id: "device-management", area: "Devices", section: "Manage devices", feature: "eSIM activation codes, Android FOTA deployments, Group Policy analytics", status: "none", folders: [], note: "Microsoft documents eSIM pools, which contain carrier-issued activation codes. Zebra FOTA endpoints are undocumented." },
  { id: "windows-365-provisioning", area: "Devices", section: "Windows 365", feature: "Provisioning policies and user settings", status: "full", since: "0.7.0", folders: ["CloudPcProvisioningPolicies", "CloudPcUserSettings"], note: "Off by default. Turn on Windows 365 under Services and permissions." },
  { id: "windows-365-alerts", area: "Devices", section: "Windows 365", feature: "Alert rules", status: "partial", since: "0.7.0", folders: ["CloudPcAlertRules"], note: "Restored in place only. A deleted custom rule cannot be created again from a backup. Only a signed-in admin can read them." },
  { id: "windows-365-networks", area: "Devices", section: "Windows 365", feature: "Azure network connections", status: "reference", since: "0.7.0", folders: ["CloudPcNetworkConnections"], note: "A record of the connection. Microsoft Graph never returns the password of the domain join account." },
  { id: "windows-app", area: "Devices", section: "Windows 365", feature: "Windows App settings", status: "full", folders: ["ConfigurationPolicies"], note: SETTINGS_CATALOG },
  { id: "windows-365-images", area: "Devices", section: "Windows 365", feature: "Custom images, Cloud PC configurations and Remote Connection Experience", status: "none", folders: [], note: "The images are in Azure. Provisioning policies keep the ID of the image they use. We found no Microsoft Graph resource for Cloud PC configurations or Remote Connection Experience." },

  // Apps
  { id: "catalog-apps", area: "Apps", section: "All apps", feature: "Store, iOS volume purchase, web link, Microsoft 365, Edge, Defender and Enterprise App Catalog apps", status: "full", folders: ["Apps"], note: "Recreated without an installer, including legacy Microsoft Store apps." },
  { id: "installer-apps", area: "Apps", section: "All apps", feature: "Win32 and line-of-business apps (MSI, PKG, DMG, IPA, APK)", status: "partial", folders: ["Apps"], note: "App details, assignments, categories, dependencies and supersedence are backed up. Microsoft Graph does not return installer files; App Backup captures supported Win32 installers." },
  { id: "managed-store-apps", area: "Apps", section: "All apps", feature: "Managed Google Play and macOS volume purchase apps", status: "partial", folders: ["Apps"], note: "Backed up and replaced in place. They cannot be created from a backup: they come from Managed Google Play or a VPP token sync." },
  { id: "app-configuration-protection", area: "Apps", section: "App configuration and protection", feature: "App configuration policies and app protection policies (iOS/iPadOS, Android, Windows)", status: "full", folders: ["AppConfigurationPolicies", "ManagedAppConfigurations", "AppProtectionIOS", "AppProtectionAndroid", "AppProtectionWindows"], note: "With the apps they target." },
  { id: "ios-provisioning", area: "Apps", section: "Policy", feature: "iOS/iPadOS app provisioning profiles", status: "full", folders: ["IosProvisioningProfiles"], note: "Includes the profile file and assignments. Restore review and desktop backup alerts warn about expired and soon-to-expire profiles." },
  { id: "s-mode-policies", area: "Apps", section: "Policy", feature: "S mode supplemental policies", status: "reference", folders: ["SModeSupplementalPolicies"], note: "Backed up and compared. Restore is not available: Microsoft no longer documents how to write them." },
  { id: "app-categories", area: "Apps", section: "Organize apps", feature: "App categories", status: "full", folders: ["AppCategories"], note: "Built-in categories are skipped." },
  { id: "information-protection", area: "Apps", section: "Policy", feature: "Windows Information Protection (MDM)", status: "partial", folders: ["WindowsInformationProtectionMdm"], note: "Restores policies for enrolled devices when they do not depend on AppLocker files. The backup records references to those files." },
  { id: "ebooks", area: "Apps", section: "All apps", feature: "eBooks", status: "none", folders: [], note: "eBooks come from a VPP token sync." },
  { id: "selective-wipe", area: "Apps", section: "App selective wipe", feature: "Selective wipe requests", status: "none", folders: [], note: "An action, not configuration." },

  // Tenant administration
  { id: "custom-roles", area: "Tenant administration", section: "Roles", feature: "Custom Intune roles with their assignments", status: "full", folders: ["RoleDefinitions"], note: "Permissions, members and scopes." },
  { id: "built-in-role-assignments", area: "Tenant administration", section: "Roles", feature: "Assignments of built-in Intune roles", status: "partial", folders: ["BuiltInRoleAssignments"], note: "Restore recreates missing assignments. Assignments added since the backup are kept. Restoring an existing assignment puts its backed-up members, scope groups and scope tags back, which can remove members added to that assignment since the backup. An assignment created since the backup with the same name as a backed-up one is left as it is." },
  { id: "scope-tags", area: "Tenant administration", section: "Roles", feature: "Scope tags", status: "full", folders: ["ScopeTags"], note: "The built-in Default tag is skipped." },
  { id: "multi-admin-approval", area: "Tenant administration", section: "Multi Admin Approval", feature: "Access policies", status: "full", folders: ["MultiAdminApprovalPolicies"], note: "A restore needs a second administrator's approval." },
  { id: "company-portal", area: "Tenant administration", section: "End user experiences", feature: "Company Portal branding and terms and conditions", status: "full", folders: ["Branding", "TermsAndConditions"], note: "Logos included." },
  { id: "apple-vpp-tokens", area: "Tenant administration", section: "Connectors and tokens", feature: "Apple VPP tokens", status: "reference", folders: ["VppTokens"], note: "Records the token account, location and expiry. Notifications warn before and at expiry. Upload the token again in Intune." },
  { id: "certificate-connectors", area: "Tenant administration", section: "Connectors and tokens", feature: "Certificate connectors", status: "reference", folders: ["CertificateConnectors"], note: "Records the connector name, server and enrollment date." },
  { id: "compliance-partners", area: "Tenant administration", section: "Connectors and tokens", feature: "Device management and compliance partners", status: "reference", folders: ["DeviceManagementPartners", "ComplianceManagementPartners"], note: "Records the configured partners and their enrollment settings." },
  { id: "remote-assistance", area: "Tenant administration", section: "Connectors and tokens", feature: "Remote assistance partners (including TeamViewer)", status: "reference", folders: ["RemoteAssistancePartners"], note: "Records onboarded remote assistance partners." },
  { id: "derived-credentials", area: "Tenant administration", section: "Connectors and tokens", feature: "Derived credential settings", status: "partial", folders: ["DerivedCredentials"], note: "Backs up the issuer, help URL and notification type. Restore can create the setting in a tenant that has none." },
  { id: "microsoft-tunnel", area: "Tenant administration", section: "Microsoft Tunnel Gateway", feature: "Microsoft Tunnel configurations and sites", status: "full", since: "0.7.0", folders: ["MicrosoftTunnelConfigurations", "MicrosoftTunnelSites"], note: "Restore configurations before sites. Servers register through their own agents and are not backed up." },
  { id: "remote-help", area: "Tenant administration", section: "Remote Help", feature: "Remote Help settings", status: "partial", since: "0.7.0", folders: ["RemoteHelpSettings"], note: "In-place restore follows Microsoft’s documentation and has not been confirmed in a tenant." },
  { id: "windows-data", area: "Tenant administration", section: "Windows data", feature: "Windows data processor settings", status: "reference", since: "0.7.0", folders: ["WindowsDataProcessorSettings"], note: "An administrator must personally confirm the Windows license and consent to data processing in Intune." },
  { id: "cloud-pki", area: "Tenant administration", section: "Cloud PKI", feature: "Cloud PKI certification authorities", status: "reference", since: "0.7.0", folders: ["CloudPkiAuthorities"], note: "Off by default. Records authority settings and checks expiry dates for active and expired authorities. Signing requests, leaf certificates and versions are excluded." },
  { id: "tenant-operations", area: "Tenant administration", section: "Other", feature: "Audit logs, custom notifications, diagnostic settings, ServiceNow, Security Copilot and Intune agents", status: "none", folders: [], note: "Event logs, actions, Azure resources or features without a documented Microsoft Graph resource." },
]
