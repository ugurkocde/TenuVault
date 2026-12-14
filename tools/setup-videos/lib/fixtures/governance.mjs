/** @import { ApiHandler, FixtureBundle, FixtureHandlers, FixtureRequest, IpcHandler } from "../electron-host.mjs" */

export const clockSeed = "2026-12-09T10:00:00.000Z"

/**
 * Governance, Changes and Operations hubs for an MSP with three connected tenants: saved
 * framework scores, a hygiene scan, customizations and standard adoptions, an OpenIntuneBaseline
 * upgrade with a reviewed change set, and the health review with its endpoints. Electron
 * serializes the installer, so everything it uses is declared inside it.
 * @returns {FixtureHandlers}
 */
export function installGovernance() {
  const clockSeed = "2026-12-09T10:00:00.000Z"
  const contosoId = "11111111-2222-4333-8444-555555555551"
  const clientId = "11111111-2222-4333-8444-555555555552"
  const fabrikamId = "11111111-2222-4333-8444-555555555553"
  const northwindId = "11111111-2222-4333-8444-555555555554"
  const account = { tenantId: contosoId, clientId, username: "admin@contoso.example", name: "Contoso Admin" }
  /** @param {number} id @param {string} tenantId @param {string} name @param {string} domain */
  const tenantRecord = (id, tenantId, name, domain) => ({
    id, name, domain, status: "healthy", tags: [], configCount: 128,
    users: 0, devices: 0, policies: { compliance: 0, configuration: 128, apps: 0 },
    credentials: { tenantId, appId: clientId, clientSecret: "tenuvault-desktop-delegated-auth" },
    resources: { subscriptionId: "local", resourceGroupName: "local", storageAccountName: "tvlocal-" + name.toLowerCase().split(" ")[0], automationAccountName: "" },
  })
  const tenants = [
    tenantRecord(1, contosoId, "Contoso", "contoso.example"),
    tenantRecord(2, fabrikamId, "Fabrikam", "fabrikam.example"),
    tenantRecord(3, northwindId, "Northwind Traders", "northwind.example"),
  ]
  /** @type {Record<string, string>} */
  const names = { [contosoId]: "Contoso", [fabrikamId]: "Fabrikam", [northwindId]: "Northwind Traders" }
  const storage = new Map([
    ["tenuvault_tenants", JSON.stringify(tenants)],
    ["tenuvault_selected_tenant", "1"],
  ])
  const license = {
    tenantTrialsEnabled: false, hasKey: true, keyState: "active", persisted: true, offline: false, message: null,
    plan: "msp", tenantLimit: 25, communityTenantId: null,
    tenants: tenants.map(({ credentials }) => ({ tenantId: credentials.tenantId, signedIn: true, activated: true, entitled: true,
      source: "key", plan: "msp", expiresAt: "2027-06-30T10:00:00.000Z" })),
  }
  const selection = { services: ["intune", "conditionalAccess", "entra"] }
  const modules = selection.services.map(id => ({ id, enabled: true, access: "backup", areas: [] }))
  const granted = [
    "DeviceManagementConfiguration.ReadWrite.All", "DeviceManagementApps.ReadWrite.All", "DeviceManagementServiceConfig.ReadWrite.All",
    "DeviceManagementRBAC.ReadWrite.All", "DeviceManagementScripts.ReadWrite.All", "Policy.ReadWrite.ConditionalAccess", "Policy.Read.All",
    "Group.Read.All", "GroupMember.Read.All", "Directory.Read.All", "Application.Read.All",
  ]
  const health = {
    tenantId: contosoId, clientId, evaluatedAt: clockSeed, services: [], changes: [], since: null, granted,
    graph: { state: "healthy", checkedAt: clockSeed }, storage: { state: "local", checkedAt: null },
    reader: { state: "notSetUp", checkedAt: null },
  }
  /** @type {Record<string, IpcHandler>} */
  const ipcHandlers = {
    "auth:accounts": () => [account],
    "auth:connection": () => ({ ...account, graphScopes: granted }),
    "auth:tenuvaultAppAvailable": () => true,
    "license:status": () => license,
    "mcp:pendingAction": () => [],
    "mcp:status": () => ({ enabled: false, serverRunning: false, pendingCount: 0, mode: "read-only" }),
    "services:status": () => ({ tenantId: contosoId, modules, needsAccess: [], checkedAt: clockSeed }),
    "health:check": () => health,
    "health:report": () => health,
    "preferences:get": () => ({
      closedAppBackups: false, startAtLogin: false, keepRunningInTray: false, retentionDays: 30,
      firstBackupNoteSeen: true, autoUpdate: false, nightlyUpdates: false, autoUpdateManaged: false,
    }),
    "schedules:list": () => [],
    "schedules:refusals": () => [],
    "backgroundLaunch:status": () => ({ supported: false, installed: false, active: false }),
    "backups:inventoryProblem": () => null,
    "backups:settings": () => ({ localFolder: "TenuVault Backups", keyFingerprint: "XXXX-XXXX-XXXX-XXXX", recoveryExported: true, hasLocalBackups: true }),
    "backups:scope": () => ({ scope: { excluded: [] }, selection, saved: true }),
    "backups:failedAttempts": () => [],
    "backups:liveRuns": () => [],
    "diagnostics:status": () => ({ state: "declined", policy: false, reminder: { setup: false, signin: false } }),
    "diagnostics:record": () => undefined,
    "updates:status": () => ({ state: "not-available" }),
    "updates:whatsNew": () => ({ currentVersion: "0.6.5", lastSeenVersion: "0.6.5", entries: [], hasUnseen: false, announceStable: false, error: null }),
    "proxy:pending": () => [],
    "app:info": () => ({ version: "0.6.5", platform: "linux", trayIconLoaded: false }),
    // The shell mirrors its loaded tenant list on mount; the fixture only acknowledges known keys.
    "storage:set": (key, value) => {
      if (typeof key !== "string" || !storage.has(key) || typeof value !== "string") throw new Error("Unexpected governance fixture storage write.")
    },
  }

  // The main process runs on the real clock; writes are stamped a few minutes after the seed instead.
  let minute = 0
  const now = () => new Date(Date.parse(clockSeed) + 60_000 * ++minute).toISOString()
  /** @param {number} seed */
  const hash = seed => Array.from({ length: 64 }, (_value, index) => "0123456789abcdef"[(seed * 7 + index * 13 + (index >> 2)) % 16]).join("")

  // ---------------------------------------------------------------------------------------------
  // Baseline scores

  /** @param {Record<string, number>} counts */
  function baselineScore(counts) {
    const evaluated = counts.matching + counts.different + counts.missing
    const assessed = evaluated + counts.unknown
    const round = (/** @type {number} */ value) => Math.round(value * 10) / 10
    return { counts, evaluated, assessed, score: round(counts.matching / evaluated * 100), coverage: round(evaluated / assessed * 100), state: "scored", reason: null }
  }
  /** @param {string} assessedAt */
  function freshness(assessedAt) {
    const ageDays = Math.max(0, Math.floor((Date.parse(clockSeed) - Date.parse(assessedAt)) / 86_400_000))
    return { assessedAt, ageDays, stale: ageDays > 30 }
  }
  /** @param {string} runId @param {string} frameworkId @param {string} frameworkName @param {string} version @param {string[]} platforms @param {string} assessedAt */
  const identity = (runId, frameworkId, frameworkName, version, platforms, assessedAt) => ({
    runId, frameworkId, frameworkName, frameworkVersion: version, rulesetVersion: "2026.11", rulesetSha256: hash(runId.length),
    snapshotSha256: hash(runId.length + 3), profile: "Default", platforms, assessedAt,
  })
  /** @param {string} id @param {string} name @param {string} platform @param {"different" | "missing"} result @param {any} detail */
  function gap(id, name, platform, result, { level, score, reasons, setting, expected, observed, policy, assignment = "assigned", controls, mixed = false, countedAs }) {
    const policyId = policy ? "pol-" + id : null
    return {
      key: "gap-" + id, capabilityId: id, capabilityName: name, platform, capabilityStatus: result, result, mixed,
      settings: [{ settingId: setting, result, expected, observed, policyId, reason: null }], settingIds: [setting],
      policies: policy ? [{ policyId, policyName: policy, assignment }] : [], controls, unknownChecks: 0, limitations: [], countedAs,
      ranking: { level, score, reasons },
    }
  }
  const nistAt = "2026-12-08T16:00:00.000Z"
  const nistGaps = [
    gap("win-bitlocker-os", "BitLocker encryption for operating system drives", "windows", "different", {
      level: "critical", score: 92, reasons: ["Protects data at rest on every Windows device.", "An assigned policy sets a weaker value."],
      setting: "device_vendor_msft_bitlocker_requiredeviceencryption", expected: "Enabled", observed: "Disabled", policy: "WIN - BitLocker Encryption Baseline",
      controls: [{ id: "PR.DS-01", title: "Data at rest is protected", evidenceStrength: "direct" }],
      countedAs: "Counted different: an assigned policy sets another value.",
    }),
    gap("ca-admin-mfa", "Require MFA for administrator sign-ins", "tenant", "different", {
      level: "high", score: 84, reasons: ["Covers privileged accounts.", "The policy is in report-only mode."], mixed: true,
      setting: "conditionalAccess.state", expected: "On", observed: "Report-only", policy: "CA - Require MFA for Admins",
      controls: [{ id: "PR.AA-03", title: "Users, services and hardware are authenticated", evidenceStrength: "direct" }],
      countedAs: "Counted different: the policy is not enforced.",
    }),
    gap("win-defender-cloud", "Microsoft Defender cloud-delivered protection", "windows", "missing", {
      level: "high", score: 78, reasons: ["No assigned policy configures it."],
      setting: "device_vendor_msft_policy_config_defender_allowcloudprotection", expected: "Allowed", observed: null, policy: null,
      controls: [{ id: "DE.CM-09", title: "Computing hardware and software are monitored", evidenceStrength: "supporting" }],
      countedAs: "Counted missing: no assigned policy sets it.",
    }),
    gap("win-lsa-protection", "Local Security Authority protection", "windows", "different", {
      level: "medium", score: 61, reasons: ["Hardens credential storage."],
      setting: "device_vendor_msft_policy_config_lsa_configurelsaprotectedprocess", expected: "Enabled with UEFI lock", observed: "Disabled", policy: "WIN - Device Security",
      controls: [{ id: "PR.PS-01", title: "Configuration management practices are applied", evidenceStrength: "supporting" }],
      countedAs: "Counted different: an assigned policy sets another value.",
    }),
    gap("win-smartscreen", "SmartScreen for apps and files", "windows", "missing", {
      level: "medium", score: 55, reasons: ["No assigned policy configures it."],
      setting: "device_vendor_msft_policy_config_smartscreen_enablesmartscreenindefender", expected: "Enabled", observed: null, policy: null,
      controls: [{ id: "PR.PS-05", title: "Installation and execution of unauthorized software are prevented", evidenceStrength: "direct" }],
      countedAs: "Counted missing: no assigned policy sets it.",
    }),
  ]
  const nistCounts = { matching: 34, different: 5, missing: 3, unknown: 6, outsideScope: 2 }
  const nistLatest = {
    identity: identity("nist-run-1208", "nist-csf-2.0", "NIST CSF 2.0", "2.0", ["windows", "tenant"], nistAt), versionDetail: null,
    unit: "capability", uncheckedReferences: 2, freshness: freshness(nistAt), score: baselineScore(nistCounts), incompleteCollection: [],
    gapCount: nistCounts.different + nistCounts.missing, topGaps: nistGaps.slice(0, 3),
  }
  const isoAt = "2026-10-28T15:30:00.000Z"
  const isoCounts = { matching: 26, different: 8, missing: 4, unknown: 4, outsideScope: 1 }
  const isoLatest = {
    identity: identity("iso-run-1028", "iso-27001-2022", "ISO/IEC 27001:2022", "2022", ["windows", "macos", "tenant"], isoAt), versionDetail: null,
    unit: "capability", uncheckedReferences: 1, freshness: freshness(isoAt), score: baselineScore(isoCounts), incompleteCollection: [],
    gapCount: isoCounts.different + isoCounts.missing,
    topGaps: [nistGaps[1], { ...nistGaps[0], controls: [{ id: "A.8.24", title: "Use of cryptography", evidenceStrength: "direct" }] }],
  }
  /** @param {string} at @param {number} matching @param {number} unknown */
  const point = (at, matching, unknown) => {
    const scored = baselineScore({ matching, different: 42 - matching - 3, missing: 3, unknown, outsideScope: 2 })
    return { runId: "nist-" + at.slice(0, 10), assessedAt: at, score: scored.score, coverage: scored.coverage, partial: false }
  }
  const scoreFrameworks = [
    { frameworkId: "nist-csf-2.0", frameworkName: "NIST CSF 2.0", state: "scored", message: null, latest: nistLatest,
      trend: [point("2026-10-30T16:00:00.000Z", 28, 9), point("2026-11-12T16:00:00.000Z", 30, 8), point("2026-11-25T16:00:00.000Z", 32, 7), { runId: nistLatest.identity.runId, assessedAt: nistAt, score: nistLatest.score.score, coverage: nistLatest.score.coverage, partial: false }],
      incompatible: [], historyOnly: [] },
    { frameworkId: "iso-27001-2022", frameworkName: "ISO/IEC 27001:2022", state: "scored", message: null, latest: isoLatest,
      trend: [{ runId: "iso-run-0930", assessedAt: "2026-09-30T15:30:00.000Z", score: 63.2, coverage: 88.4, partial: false },
        { runId: isoLatest.identity.runId, assessedAt: isoAt, score: isoLatest.score.score, coverage: isoLatest.score.coverage, partial: false }],
      incompatible: [], historyOnly: [] },
    { frameworkId: "essential-eight", frameworkName: "Essential Eight", state: "not-assessed", message: "No saved comparison. Compare this framework on the Frameworks page first.",
      latest: null, trend: [], incompatible: [], historyOnly: [] },
  ]
  const matchingNames = [
    "Windows Firewall enabled for all profiles", "Screen lock after inactivity", "Windows Hello for Business", "Credential Guard",
    "Microsoft Defender real-time protection", "Attack surface reduction rules", "Windows Update for Business rings", "Removable storage control",
    "Microsoft Edge SmartScreen", "Block legacy authentication", "Require compliant devices for Office 365", "Sign-in risk policy",
    "User risk policy", "Password expiration disabled", "macOS FileVault", "macOS Gatekeeper", "macOS firewall", "iOS passcode required",
    "Android work profile passcode", "Device compliance grace period", "Local administrator password solution", "Secure Boot required",
    "Tamper protection", "Network protection", "Controlled folder access audit", "Exploit protection", "PowerShell script block logging",
    "Audit logon events", "Microsoft Edge updates", "Office macro restrictions", "Remote Desktop restrictions", "Guest account disabled",
    "Autoplay disabled", "Cloud backup of recovery keys",
  ]
  const unknownNames = ["Privileged identity reviews", "Emergency access accounts", "Device health attestation", "Log retention",
    "Security awareness training", "Supplier access reviews"]
  const outsideNames = ["Linux endpoint hardening", "Server baseline"]
  /** @param {string} name @param {string} result @param {string} reason @param {string | null} platform */
  const item = (name, result, reason, platform = "windows") => ({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name, kind: "capability", platform, result, reason })
  const detailItems = [
    ...nistGaps.slice(0, 5).map(entry => ({ id: entry.capabilityId, name: entry.capabilityName, kind: "capability", platform: entry.platform, result: entry.result, reason: entry.countedAs })),
    item("Microsoft Defender sample submission", "different", "Counted different: an assigned policy sends no samples."),
    item("Windows LAPS password age", "different", "Counted different: the assigned value is longer than expected."),
    item("Microsoft Edge password manager", "missing", "Counted missing: no assigned policy sets it."),
    ...unknownNames.map((name, index) => ({ ...item(name, "unknown", index < 2 ? "Framework reference without a configuration check." : "The evidence could not be read from the backup."), kind: index < 2 ? "reference" : "capability", platform: index < 2 ? null : "tenant" })),
    ...matchingNames.map(name => item(name, "matching", "Counted matching: an assigned policy sets the expected value.")),
    ...outsideNames.map(name => item(name, "outsideScope", "Outside the selected platforms.")),
  ].map((entry, index) => ({ ...entry, id: entry.id || "item-" + index }))
  const detailControls = [
    { id: "PR.AA-03", title: "Users, services and hardware are authenticated", status: "partialEvidence", capabilityIds: ["ca-admin-mfa"], gapCapabilityIds: ["ca-admin-mfa"], unavailable: null },
    { id: "PR.DS-01", title: "Data at rest is protected", status: "partialEvidence", capabilityIds: ["win-bitlocker-os"], gapCapabilityIds: ["win-bitlocker-os"], unavailable: null },
    { id: "PR.PS-01", title: "Configuration management practices are applied", status: "partialEvidence", capabilityIds: ["win-lsa-protection"], gapCapabilityIds: ["win-lsa-protection"], unavailable: null },
    { id: "PR.PS-05", title: "Installation and execution of unauthorized software are prevented", status: "noEvidence", capabilityIds: ["win-smartscreen"], gapCapabilityIds: ["win-smartscreen"], unavailable: null },
    { id: "DE.CM-09", title: "Computing hardware and software are monitored", status: "partialEvidence", capabilityIds: ["win-defender-cloud"], gapCapabilityIds: ["win-defender-cloud"], unavailable: null },
    { id: "GV.SC-07", title: "Supplier risks are understood and managed", status: "notAssessed", capabilityIds: [], gapCapabilityIds: [], unavailable: "no configuration check maps to this control" },
  ]
  /** @param {string} tenantId @param {string} frameworkId */
  function scoreDetail(tenantId, frameworkId) {
    const latest = frameworkId === "iso-27001-2022" ? isoLatest : nistLatest
    const fabrikam = tenantId === fabrikamId
    const score = fabrikam ? baselineScore({ matching: 31, different: 6, missing: 4, unknown: 8, outsideScope: 2 }) : latest.score
    const assessedAt = fabrikam ? "2026-12-07T14:00:00.000Z" : latest.freshness.assessedAt
    const items = fabrikam
      ? detailItems.map((entry, index) => index < 10 && entry.result === "matching" ? { ...entry, result: "unknown", reason: "The evidence could not be read from the backup." } : entry)
      : detailItems
    return {
      tenantId, tenantName: names[tenantId] ?? null,
      detail: {
        identity: { ...latest.identity, assessedAt }, versionDetail: null, unit: "capability", freshness: freshness(assessedAt), score,
        incompleteCollection: [], items, gaps: nistGaps, controls: detailControls, unassessedNote: null,
      },
    }
  }
  const portfolioScores = {
    formula: "Score = matching capabilities / evaluated capabilities",
    tenants: [
      { tenantId: fabrikamId, tenantName: "Fabrikam", error: null, frameworks: [
        { frameworkId: "nist-csf-2.0", frameworkName: "NIST CSF 2.0", state: "scored", message: null, score: 75.6, coverage: 83.7, unknown: 8, gapCount: 10, assessedAt: "2026-12-07T14:00:00.000Z", ageDays: 2, stale: false, partial: false, version: "2.0" },
        { frameworkId: "iso-27001-2022", frameworkName: "ISO/IEC 27001:2022", state: "scored", message: null, score: 71.1, coverage: 90.0, unknown: 5, gapCount: 13, assessedAt: "2026-12-01T11:00:00.000Z", ageDays: 8, stale: false, partial: true, version: "2022" },
      ] },
      { tenantId: northwindId, tenantName: "Northwind Traders", error: null, frameworks: [
        { frameworkId: "nist-csf-2.0", frameworkName: "NIST CSF 2.0", state: "scored", message: null, score: 62.5, coverage: 78.9, unknown: 11, gapCount: 15, assessedAt: "2026-10-21T09:00:00.000Z", ageDays: 49, stale: true, partial: false, version: "2.0" },
      ] },
    ],
  }

  // ---------------------------------------------------------------------------------------------
  // Conflicts and hygiene

  const scanAt = "2026-12-09T09:00:00.000Z"
  const backupId = "2026-12-09-0900"
  const rules = [
    { id: "conflicting-setting", name: "Conflicting settings", description: "Two policies that can reach the same devices set one setting to different values.", limits: "Group membership and filters are not collected, so overlaps stay possible unless both policies target the same group." },
    { id: "duplicate-profile", name: "Duplicate profiles", description: "Profiles with identical settings and platform.", limits: "Compares saved settings only." },
    { id: "unassigned-policy", name: "Unassigned policies", description: "Policies with no assignment.", limits: "Policies assigned through policy sets are not detected." },
    { id: "missing-group", name: "Broken group references", description: "Assignments or exclusions that point to a group that no longer exists.", limits: "Needs group read access." },
    { id: "deprecated-setting", name: "Deprecated settings", description: "Settings Microsoft lists as deprecated in the current Settings Catalog.", limits: "Checked against the catalog read during the scan." },
  ]
  /** @param {string} id @param {string} name @param {string} [folder] */
  const policy = (id, name, folder = "ConfigurationPolicies") => ({ folder, id, name })
  /** @param {any} finding */
  const findingOf = ({ id, title, summary, status = "open", ruleId, classification, severity, explanation, policies, settings = [], details = {}, review = null, history = [], seen = "2026-11-18T09:00:00.000Z" }) => ({
    id, title, summary, status, ruleId, classification, severity, explanation, policies, settings, details,
    evidenceSha256: hash(id.length + title.length), backupId, collectedAt: scanAt, firstSeenAt: seen, lastSeenAt: scanAt, review, history,
  })
  const bitlockerA = policy("pol-bitlocker-baseline", "WIN - BitLocker Encryption Baseline")
  const bitlockerB = policy("pol-bitlocker-laptops", "WIN - BitLocker Laptops")
  /** @type {any[]} */
  const findings = [
    findingOf({
      id: "hyg-bitlocker-method", title: "BitLocker encryption method differs for All devices", ruleId: "conflicting-setting", classification: "definite", severity: "high",
      summary: "Two assigned policies set different encryption methods.",
      explanation: "WIN - BitLocker Encryption Baseline and WIN - BitLocker Laptops are both assigned to All devices and set different encryption methods for operating system drives.",
      policies: [bitlockerA, bitlockerB],
      settings: [{ definitionId: "device_vendor_msft_bitlocker_encryptionmethodbydrivetype_osencryptiontype", values: [
        { policyId: bitlockerA.id, display: "XTS-AES 256-bit", valueSha256: hash(1) }, { policyId: bitlockerB.id, display: "XTS-AES 128-bit", valueSha256: hash(2) }] }],
      details: { "Shared target": "All devices" },
    }),
    findingOf({
      id: "hyg-ca-deleted-group", title: "CA - Block legacy authentication excludes a deleted group", ruleId: "missing-group", classification: "definite", severity: "high",
      summary: "An exclusion points to a group that no longer exists.",
      explanation: "The policy excludes the group Legacy Mail Pilot, which was not found in the tenant during the scan.",
      policies: [policy("pol-ca-legacy-auth", "CA - Block legacy authentication", "ConditionalAccessPolicies")], details: { "Missing group": "Legacy Mail Pilot" },
    }),
    findingOf({
      id: "hyg-edge-unassigned", title: "WIN - Legacy Edge Settings is not assigned", ruleId: "unassigned-policy", classification: "definite", severity: "low",
      summary: "The policy has no assignment.", explanation: "WIN - Legacy Edge Settings has no assignment, so it applies to no device.",
      policies: [policy("pol-legacy-edge", "WIN - Legacy Edge Settings")],
    }),
    findingOf({
      id: "hyg-defender-deprecated", title: "Deprecated setting in WIN - Defender Baseline", ruleId: "deprecated-setting", classification: "possible", severity: "medium",
      summary: "One setting is listed as deprecated.", explanation: "Allow Intrusion Prevention System is deprecated in the current Settings Catalog and no longer has an effect on supported Windows versions.",
      policies: [policy("pol-defender-baseline", "WIN - Defender Baseline")],
      settings: [{ definitionId: "device_vendor_msft_policy_config_defender_allowintrusionpreventionsystem", values: [{ policyId: "pol-defender-baseline", display: "Allowed", valueSha256: hash(3) }] }],
    }),
    findingOf({
      id: "hyg-wifi-duplicate", title: "Two Wi-Fi profiles have identical settings", ruleId: "duplicate-profile", classification: "possible", severity: "medium",
      summary: "Duplicate profiles for the office network.", explanation: "Office Wi-Fi and Office Wi-Fi (copy) contain the same settings for the same platform.",
      policies: [policy("pol-wifi-office", "Office Wi-Fi", "DeviceConfigurations"), policy("pol-wifi-office-copy", "Office Wi-Fi (copy)", "DeviceConfigurations")],
    }),
    findingOf({
      id: "hyg-ios-compliance", title: "Duplicate iOS compliance policies", ruleId: "duplicate-profile", classification: "possible", severity: "low", status: "acknowledged",
      summary: "Two compliance policies with the same rules.", explanation: "iOS - Compliance and iOS - Compliance Pilot contain the same rules.",
      policies: [policy("pol-ios-compliance", "iOS - Compliance", "CompliancePolicies"), policy("pol-ios-pilot", "iOS - Compliance Pilot", "CompliancePolicies")],
      review: { action: "acknowledge", by: "Contoso Admin", at: "2026-11-24T13:20:00.000Z", note: "Pilot policy is retired after the January rollout." },
    }),
    findingOf({
      id: "hyg-update-rings", title: "Windows Update rings set different deferral periods", ruleId: "conflicting-setting", classification: "possible", severity: "medium", status: "false-positive",
      summary: "Two rings set different quality update deferrals.", explanation: "Pilot and Broad update rings set different deferral periods.",
      policies: [policy("pol-ring-pilot", "WIN - Update Ring Pilot", "DeviceConfigurations"), policy("pol-ring-broad", "WIN - Update Ring Broad", "DeviceConfigurations")],
      review: { action: "false-positive", by: "Contoso Admin", at: "2026-11-20T10:05:00.000Z", note: "Rings target separate pilot and broad device groups." },
    }),
  ]
  const scan = {
    id: "scan-1209", createdAt: "2026-12-09T09:12:00.000Z", backupId, collectedAt: scanAt, completeness: "complete", partialReason: null,
    covered: ["ConfigurationPolicies", "DeviceConfigurations", "CompliancePolicies", "ConditionalAccessPolicies", "AppProtectionWindows", "Scripts", "AutopilotProfiles", "EndpointSecurity"],
    notCollected: [], itemCount: 128, unreadableItems: 0, unknowns: [], groupResolution: { state: "resolved", reason: null },
    catalog: { state: "checked", checkedAt: "2026-12-09T09:11:00.000Z", total: 18_542, reason: null },
    counts: { definite: 3, possible: 2 },
  }
  /** @type {any[]} */
  const scans = [scan]
  const hygieneList = () => ({ rules, scans, findings, total: findings.length })
  const fleet = { tenants: [
    { tenantId: fabrikamId, name: "Fabrikam", latestScan: { collectedAt: "2026-12-08T21:00:00.000Z", completeness: "complete", notCollected: 0, unknowns: 0 },
      counts: { openDefinite: 1, openPossible: 4, acknowledged: 2, falsePositive: 1, resolved: 6 },
      queue: [{ id: "f1", title: "Two policies set different Defender cloud block levels", ruleId: "conflicting-setting", severity: "high", collectedAt: "2026-12-08T21:00:00.000Z" }] },
    { tenantId: northwindId, name: "Northwind Traders", latestScan: { collectedAt: "2026-12-02T21:00:00.000Z", completeness: "partial", notCollected: 1, unknowns: 2 },
      counts: { openDefinite: 4, openPossible: 3, acknowledged: 0, falsePositive: 0, resolved: 2 },
      queue: [{ id: "n1", title: "CA - Require MFA excludes a deleted group", ruleId: "missing-group", severity: "high", collectedAt: "2026-12-02T21:00:00.000Z" }] },
  ] }

  // ---------------------------------------------------------------------------------------------
  // Customizations, standards and adoptions

  /** @param {any} record */
  const stored = record => ({ tenantId: contosoId, createdAt: "2026-10-20T09:00:00.000Z", updatedAt: "2026-11-02T09:00:00.000Z", ...record })
  const customizations = [
    stored({ id: "cust-kiosk-camera", title: "Camera allowed on kiosk devices", status: "active", summary: "Documented customization.",
      installId: "install-oib-windows", baselineReference: "OpenIntuneBaseline Windows v3.5", policyName: "WIN - Device Restrictions",
      settingKey: "device_vendor_msft_policy_config_camera_allowcamera", value: "Allowed", reason: "Kiosks run the badge scanner app.",
      owner: "Endpoint team", expiresAt: "2026-12-01T00:00:00.000Z", version: 2, updatedAt: "2026-09-01T09:00:00.000Z" }),
    stored({ id: "cust-meeting-lock", title: "Longer screen lock on meeting room PCs", status: "active", summary: "Documented customization.",
      installId: "install-oib-windows", baselineReference: "OpenIntuneBaseline Windows v3.5", policyName: "Win - OIB - Device Security",
      settingKey: "device_vendor_msft_policy_config_localpoliciessecurityoptions_interactivelogon_machineinactivitylimit", value: "600",
      reason: "Presenters lose the screen during long meetings.", owner: "Workplace team", expiresAt: "2027-03-31T00:00:00.000Z", version: 1 }),
    stored({ id: "cust-usb-imaging", title: "USB storage allowed for imaging", status: "retired", summary: "Retired customization.",
      installId: null, baselineReference: null, policyName: "WIN - Device Restrictions", settingKey: "device_vendor_msft_policy_config_storage_removablediskdenywriteaccess",
      value: "Allowed", reason: "Imaging moved to network boot.", owner: "Endpoint team", expiresAt: null, version: 3 }),
  ]
  /** @param {string} name @param {string} label @param {"string" | "integer" | "choice" | "reference"} type @param {any} [extra] */
  const parameter = (name, label, type, extra = {}) => ({ name, label, type, required: false, default: null, min: null, max: null, maxLength: null, options: [], renamedFrom: null, description: "", ...extra })
  /** @param {string} key @param {string} name */
  const standardPolicy = (key, name) => ({ key, name, description: "", platforms: "windows10", technologies: "mdm", templateId: "", settings: [] })
  const standardBase = { status: "published", tenantId: "shared", createdAt: "2026-09-15T09:00:00.000Z", updatedAt: "2026-09-15T09:00:00.000Z",
    source: { type: "manual", reference: "Settings Catalog exports, Contoso security team", commit: null, platform: null } }
  const workstationPolicies = [standardPolicy("workstation-security", "Workstation security"), standardPolicy("workstation-updates", "Workstation updates"), standardPolicy("workstation-edge", "Microsoft Edge security")]
  const standards = [
    { ...standardBase, id: "std-workstation-v2", title: "Secure Workstation v2", summary: "Windows workstation standard.", standardKey: "secure-workstation", version: 2,
      previousVersionId: "std-workstation-v1", changeNotes: "Adds SmartScreen enforcement and a 10 minute screen lock.", createdAt: "2026-11-28T09:00:00.000Z",
      parameters: [parameter("screen-lock-minutes", "Screen lock (minutes)", "integer", { required: true, default: 10, min: 1, max: 60 }), parameter("update-deferral-days", "Quality update deferral (days)", "integer", { default: 3, min: 0, max: 30 })],
      policies: workstationPolicies, contentHash: hash(21) },
    { ...standardBase, id: "std-workstation-v1", title: "Secure Workstation v1", summary: "Windows workstation standard.", standardKey: "secure-workstation", version: 1,
      previousVersionId: null, changeNotes: "First version from the Contoso security team exports.",
      parameters: [parameter("screen-lock-minutes", "Screen lock (minutes)", "integer", { required: true, default: 15, min: 1, max: 60 }), parameter("update-deferral-days", "Quality update deferral (days)", "integer", { default: 3, min: 0, max: 30 })],
      policies: workstationPolicies.slice(0, 2), contentHash: hash(22) },
    { ...standardBase, id: "std-ios-v1", title: "Managed iPhone v1", summary: "iOS device standard.", standardKey: "managed-iphone", version: 1,
      previousVersionId: null, changeNotes: "Passcode, encryption and app protection for company iPhones.", parameters: [parameter("min-passcode-length", "Minimum passcode length", "integer", { default: 6, min: 4, max: 16 })],
      policies: [standardPolicy("ios-restrictions", "iOS restrictions")], contentHash: hash(23) },
  ]
  const workstationDiff = [
    { policyKey: "workstation-edge", settingKey: null, change: "added", message: "Policy Microsoft Edge security added." },
    { policyKey: "workstation-security", settingKey: "device_vendor_msft_policy_config_smartscreen_enablesmartscreenindefender", change: "added", message: "Workstation security: SmartScreen for apps and files added." },
    { policyKey: "workstation-security", settingKey: "screen-lock-minutes", change: "changed", message: "Parameter Screen lock (minutes): default 15 changed to 10." },
  ]
  const exceptions = [
    { policyKey: "workstation-security", settingDefinitionId: "device_vendor_msft_policy_config_defender_puaprotection", reason: "Audit mode while the finance app is certified.", approver: "Security lead", expiresAt: "2026-11-30T00:00:00.000Z", status: "approved" },
    { policyKey: "workstation-updates", settingDefinitionId: "device_vendor_msft_policy_config_update_deferqualityupdatesperiodindays", reason: "Lab devices patch a week later.", approver: "Security lead", expiresAt: "2027-02-28T00:00:00.000Z", status: "approved" },
  ]
  const assessedAt = "2026-12-08T18:00:00.000Z"
  const adoption = {
    ...stored({ id: "adopt-workstation", title: "Secure Workstation", status: "adopted", summary: "Adopted v1; v2 is available. Preview the upgrade." }),
    standardKey: "secure-workstation", versionId: "std-workstation-v1", version: 1, adoptedVersionId: "std-workstation-v1", adoptedVersion: 1, adoptedAt: "2026-10-01T09:00:00.000Z",
    parameters: { "screen-lock-minutes": 15, "update-deferral-days": 7 }, overlay: { settings: [], removals: [], exceptions }, overlayVersion: 3,
    mappings: [{ policyKey: "workstation-security", objectId: "pol-workstation-security" }, { policyKey: "workstation-updates", objectId: "pol-workstation-updates" }],
    migrationNotes: [], pending: null, adoptedParameters: { "screen-lock-minutes": 15, "update-deferral-days": 7 }, adoptedOverlay: { settings: [], removals: [] },
    adoptedChangeSetId: "cs-workstation-v1", previousAdopted: null,
    lastAssessment: { at: assessedAt, versionId: "std-workstation-v1", counts: { match: 46, differs: 2, missing: 0, extra: 1, excepted: 2 },
      policies: [{ policyKey: "workstation-security", state: "assessed", deviations: 2, message: null }, { policyKey: "workstation-updates", state: "assessed", deviations: 0, message: null }] },
  }
  /** @param {string} tenantId @param {string} title @param {any} change */
  const adoptionState = (tenantId, title, change) => ({ id: "state-" + tenantId.slice(-1) + "-" + title.length, tenantId, standardKey: "secure-workstation", title, status: "adopted",
    adoptedVersion: 1, configuredVersion: 1, latestVersion: 2, pendingUpgrade: true, deviations: 2, unknownPolicies: 0, assessedAt, freshness: "fresh", ...change })
  const contosoState = adoptionState(contosoId, "Secure Workstation", {})
  const portfolioAdoptions = { tenants: [
    { tenantId: contosoId, name: "Contoso", adoptions: [contosoState] },
    { tenantId: fabrikamId, name: "Fabrikam", adoptions: [adoptionState(fabrikamId, "Secure Workstation", { adoptedVersion: 2, configuredVersion: 2, pendingUpgrade: false, deviations: 0 }),
      adoptionState(fabrikamId, "Managed iPhone", { standardKey: "managed-iphone", latestVersion: 1, pendingUpgrade: false, deviations: 1 })] },
    { tenantId: northwindId, name: "Northwind Traders", adoptions: [adoptionState(northwindId, "Secure Workstation", { deviations: null, unknownPolicies: null, assessedAt: null, freshness: "unknown" })] },
  ] }
  const adoptionPreview = {
    adoptionId: adoption.id, version: { id: "std-workstation-v2", title: "Secure Workstation v2", latest: true, latestTitle: "Secure Workstation v2" }, adoptedVersion: 1,
    parameters: { "screen-lock-minutes": 15, "update-deferral-days": 7 }, problems: [{ kind: "warning", policyKey: "workstation-edge", settingKey: null, message: "Microsoft Edge security has no customer policy yet; a new policy is created." }],
    migrationNotes: [], versionDiff: workstationDiff,
    policies: [
      { key: "workstation-security", name: "Workstation security", action: "update", objectId: "pol-workstation-security", truncated: false,
        diff: [{ path: "SmartScreen for apps and files", change: "added", after: "Enabled" }] },
      { key: "workstation-updates", name: "Workstation updates", action: "none", objectId: "pol-workstation-updates", truncated: false, diff: [] },
      { key: "workstation-edge", name: "Microsoft Edge security", action: "create", objectId: null, truncated: false,
        diff: [{ path: "Configure Microsoft Defender SmartScreen", change: "added", after: "Enabled" }, { path: "Prevent bypassing SmartScreen prompts for sites", change: "added", after: "Enabled" }] },
    ],
    ready: true, notice: "Preview of Secure Workstation v2 with this customer's parameters and overlay. Nothing is written until a change set is approved and applied.",
  }

  // ---------------------------------------------------------------------------------------------
  // Baseline upgrades

  const installedPolicies = [["defender", "Win - OIB - Defender Antivirus"], ["device-security", "Win - OIB - Device Security"], ["edge", "Win - OIB - Microsoft Edge"]]
    .map(([key, name]) => ({ key, name, folder: "ConfigurationPolicies", objectId: "pol-oib-" + key, sourceId: "oib-src-35", sourceReference: "OpenIntuneBaseline Windows v3.5", supported: true, note: null }))
  const install = {
    id: "install-oib-windows", tenantId: contosoId, createdAt: "2026-10-14T12:00:00.000Z", updatedAt: "2026-11-02T09:00:00.000Z",
    title: "OpenIntuneBaseline Windows", status: "tracked", summary: "12 policies deployed from OpenIntuneBaseline Windows v3.5 on Oct 14, 2026; 2 settings customized since.",
    kind: "install", origin: { type: "quickstart", runId: "oib-run-1014" }, platform: "windows", commit: "3f9c2a1", reference: "OpenIntuneBaseline Windows v3.5",
    sourceId: "oib-src-35", policies: installedPolicies, customizationVersion: 3, customizationHash: hash(31), latestKnownRelease: null, lastUpgradeId: null,
  }
  const release = { platform: "windows", tag: "v3.6", commit: "8d4e7b0", reference: "OpenIntuneBaseline Windows v3.6", publishedAt: "2026-12-02T08:00:00.000Z" }
  const cloudBlock = "device_vendor_msft_policy_config_defender_cloudblocklevel"
  const sampleConsent = "device_vendor_msft_policy_config_defender_submitsamplesconsent"
  const pua = "device_vendor_msft_policy_config_defender_puaprotection"
  const inactivity = "device_vendor_msft_policy_config_localpoliciessecurityoptions_interactivelogon_machineinactivitylimit"
  const lsa = "device_vendor_msft_policy_config_lsa_configurelsaprotectedprocess"
  const settingNames = { settings: {
    [cloudBlock]: "Cloud Block Level", [sampleConsent]: "Submit Samples Consent", [pua]: "PUA Protection",
    [inactivity]: "Interactive logon: Machine inactivity limit", [lsa]: "Configure LSA Protected Process",
  }, options: {}, categories: {
    [cloudBlock]: "Defender", [sampleConsent]: "Defender", [pua]: "Defender", [inactivity]: "Local Policies Security Options", [lsa]: "LSA",
  } }
  /** @param {string} key @param {string} kind @param {string} base @param {string} local @param {string} upstream @param {string | null} [note] */
  const decision = (key, kind, base, local, upstream, note = null) => ({ key, kind, needsResolution: kind === "conflict", base, local, upstream, note })
  /** @param {any[]} settings @param {number} unchanged */
  function comparisonOf(settings, unchanged) {
    /** @type {Record<string, number>} */
    const counts = { unchanged, "upstream-added": 0, "upstream-removed": 0, "upstream-changed": 0, "local-kept": 0, converged: 0, conflict: 0, "type-changed": 0, unsupported: 0, "unknown-base": 0 }
    for (const setting of /** @type {Array<{ kind: string }>} */ (settings)) counts[setting.kind]++
    return { settings: [...settings, decision("unchanged-a", "unchanged", "", "", "")], fields: [], blockers: [], counts }
  }
  const comparison = {
    id: "cmp-oib-36", tenantId: contosoId, createdAt: "2026-12-09T09:58:00.000Z", updatedAt: "2026-12-09T09:58:00.000Z",
    title: "Comparison with v3.6", status: "frozen", summary: "Frozen three-way comparison.", kind: "comparison", upgradeId: "upgrade-oib-36",
    policies: [
      { key: "defender", comparison: comparisonOf([
        decision(cloudBlock, "conflict", "High", "High plus", "Zero tolerance", "The tenant and the release changed this value differently."),
        decision(sampleConsent, "upstream-changed", "Send safe samples automatically", "Send safe samples automatically", "Send all samples automatically"),
        decision(pua, "local-kept", "Block", "Audit mode", "Block", "Only the tenant changed it, so it stays."),
      ], 38) },
      { key: "device-security", comparison: comparisonOf([
        decision(inactivity, "local-kept", "900", "600", "900", "Only the tenant changed it, so it stays."),
        decision(lsa, "upstream-changed", "Enabled with UEFI lock", "Enabled with UEFI lock", "Enabled without UEFI lock"),
      ], 24) },
      { key: "edge", comparison: comparisonOf([], 31) },
    ],
  }
  /** @param {string} key @param {string} name @param {number} unresolved @param {any} [extra] */
  const upgradePolicy = (key, name, unresolved, extra = {}) => {
    const compared = comparison.policies.find(entry => entry.key === key)?.comparison ?? null
    return { key, name, kind: "matched", mode: "three-way", objectId: "pol-oib-" + key, localHash: hash(key.length), counts: compared?.counts ?? null, blockers: [],
      resolutions: {}, unresolved, choice: null, documented: [], batch: null, outcome: null, createdId: null, previous: { sourceId: "oib-src-35", objectId: "pol-oib-" + key }, resultingDeviations: null, ...extra }
  }
  /** @type {any} */
  let upgrade = null
  /** @type {any} */
  let changeSet = null
  let upgradeCompared = false
  const changeOperations = [
    { key: "op-1", folder: "ConfigurationPolicies", action: "update", targetId: "pol-oib-defender", name: "Win - OIB - Defender Antivirus",
      source: { label: "OpenIntuneBaseline Windows v3.6" }, proposedHash: hash(41), setsAssignments: false, assignmentsHash: null, diffTruncated: false,
      diff: [{ path: "Submit Samples Consent", change: "changed", before: "Send safe samples automatically", after: "Send all samples automatically", definitionId: sampleConsent }] },
    { key: "op-2", folder: "ConfigurationPolicies", action: "update", targetId: "pol-oib-device-security", name: "Win - OIB - Device Security",
      source: { label: "OpenIntuneBaseline Windows v3.6" }, proposedHash: hash(42), setsAssignments: false, assignmentsHash: null, diffTruncated: false,
      diff: [{ path: "Configure LSA Protected Process", change: "changed", before: "Enabled with UEFI lock", after: "Enabled without UEFI lock", definitionId: lsa }] },
  ]
  function upgradeRecord() {
    if (!upgrade) {
      upgrade = {
        id: "upgrade-oib-36", tenantId: contosoId, createdAt: "2026-12-09T09:58:00.000Z", updatedAt: "2026-12-09T09:58:00.000Z",
        title: "OpenIntuneBaseline Windows v3.5 to v3.6", status: "review", summary: "1 conflicting edit to resolve. 2 tenant customizations are kept, 2 release changes are taken.",
        installId: install.id, mode: "three-way", from: { commit: install.commit, reference: install.reference, sourceId: install.sourceId },
        to: { platform: "windows", commit: release.commit, reference: release.reference, sourceId: "oib-src-36" }, comparisonId: comparison.id, comparedAt: "2026-12-09T09:58:00.000Z",
        policies: [
          upgradePolicy("defender", "Win - OIB - Defender Antivirus", 1, { documented: [] }),
          upgradePolicy("device-security", "Win - OIB - Device Security", 0, { documented: [inactivity] }),
          upgradePolicy("edge", "Win - OIB - Microsoft Edge", 0),
        ],
        unresolved: 1, batches: [], customizationVersionFrom: 3, customizationVersionTo: null, resultingCustomizationHash: null, finalized: false,
      }
    }
    return upgrade
  }
  const reviewer = "Contoso Admin"
  function preview() {
    const approved = changeSet.status === "approved"
    return {
      id: changeSet.id, status: changeSet.status, contentHash: changeSet.contentHash, targetFingerprint: hash(51), observedAt: "2026-12-09T10:00:00.000Z",
      operations: changeOperations.map(operation => ({ key: operation.key, folder: operation.folder, action: operation.action, name: operation.name, targetId: operation.targetId,
        targetState: "present", fingerprint: hash(operation.key.length), diff: operation.diff, diffTruncated: false, blockers: [], warnings: [], irreversible: [],
        result: changeSet.results[operation.key] })),
      affectedObjects: changeOperations.map(({ name, targetId, action }) => ({ name, id: targetId, action })),
      blockers: [], irreversible: [], unsupportedRecovery: [],
      approval: approved ? { valid: true, reason: null } : { valid: false, reason: "Not approved yet." },
      notice: "The live tenant matches the state recorded when the change set was created. Assignments are not changed.",
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Health review

  const counts = (/** @type {Partial<Record<string, number>>} */ values) => ({ critical: 0, high: 0, medium: 0, low: 0, unknown: 0, ...values })
  /** @param {any} finding */
  const healthFinding = ({ id, family, check, severity, state = "open", title, reason, observedAt, link, owner = null, firstSeenAt = "2026-12-05T09:00:00.000Z", acknowledgedAt = null, occurrence = 1 }) => ({
    id, key: check + ":" + id, family, check, severity, state, title, reason, observedAt, evidenceAt: observedAt, firstSeenAt, lastSeenAt: "2026-12-09T08:00:00.000Z",
    resolvedAt: state === "resolved" ? "2026-12-08T08:00:00.000Z" : null, occurrence, owner, acknowledgedAt, acknowledgedBy: acknowledgedAt ? "Contoso Admin" : null, link,
    history: [{ at: firstSeenAt, actor: null, reason: "Found by a scheduled review" }],
  })
  /** @type {any[]} */
  const healthFindings = [
    healthFinding({ id: "hr-backup-stale", family: "backup", check: "backup-age", severity: "critical", title: "Entra ID backup is 52 hours old",
      reason: "The newest successful Entra ID backup finished 52 hours ago; the critical threshold is 48 hours.", observedAt: "2026-12-07T06:00:00.000Z", link: "/portal/backup?tab=backup", owner: "Endpoint team" }),
    healthFinding({ id: "hr-upgrade-pending", family: "signals", check: "standard-upgrade", severity: "medium", title: "Secure Workstation v2 is waiting for adoption",
      reason: "Adopted v1; v2 was published on Nov 28, 2026.", observedAt: "2026-12-08T18:00:00.000Z", link: "/portal/governance/standards" }),
    healthFinding({ id: "hr-hygiene-definite", family: "signals", check: "hygiene-definite", severity: "high", title: "3 open definite hygiene findings",
      reason: "From the hygiene scan of backup 2026-12-09-0900.", observedAt: scanAt, link: "/portal/governance/hygiene", owner: "Contoso Admin" }),
    healthFinding({ id: "hr-deviation-expired", family: "signals", check: "deviation-expired", severity: "medium", title: "2 accepted deviations have expired",
      reason: "Camera allowed on kiosk devices expired Dec 1, 2026; a PUA protection exception expired Nov 30, 2026.", observedAt: "2026-12-09T08:00:00.000Z", link: "/portal/governance/deviations" }),
    healthFinding({ id: "hr-score-stale", family: "signals", check: "score-stale", severity: "low", title: "ISO/IEC 27001:2022 score is stale",
      reason: "The newest comparison is 41 days old.", observedAt: isoAt, link: "/portal/governance/scores", acknowledgedAt: "2026-12-08T10:00:00.000Z" }),
    healthFinding({ id: "hr-backup-intune", family: "backup", check: "backup-age", severity: "high", state: "resolved", title: "Intune backup was 30 hours old",
      reason: "A newer backup resolved it.", observedAt: "2026-12-08T06:00:00.000Z", link: "/portal/backup?tab=backup" }),
  ]
  const run = {
    id: "run-1209-0800", status: "completed", summary: "5 open findings: 1 critical, 1 high, 2 medium, 1 low.", trigger: "scheduled",
    startedAt: "2026-12-09T08:00:00.000Z", finishedAt: "2026-12-09T08:00:04.000Z", missedWindows: 0,
    checks: [{ family: "backup", evaluated: true, detail: "3 services" }, { family: "signals", evaluated: true, detail: "Upgrades, hygiene, deviations and scores" }],
    counts: counts({ critical: 1, high: 1, medium: 2, low: 1 }), deliveries: [{ endpoint: "Service desk webhook", ok: true, attempts: 1, error: null }],
  }
  /** @type {any[]} */
  const webhookDeliveries = [{ at: "2026-12-09T08:00:05.000Z", ok: true, attempts: 1, status: 202, error: null, findings: 2, test: false }]
  /** @type {any[]} */
  const endpoints = [
    { id: "ep-local", kind: "local", title: "This computer", enabled: true, url: null, headerName: null, hasSecretHeader: false, minSeverity: "high",
      includeTenantName: false, includeIdentifiers: false, lastDelivery: { at: "2026-12-09T08:00:05.000Z", ok: true, attempts: 1, status: null, error: null, findings: 1, test: false }, deliveries: [] },
    { id: "ep-webhook", kind: "webhook", title: "Service desk webhook", enabled: true, url: "https://hooks.contoso.example/tenuvault/health", headerName: "X-Contoso-Token",
      hasSecretHeader: true, minSeverity: "medium", includeTenantName: true, includeIdentifiers: false, lastDelivery: webhookDeliveries[0], deliveries: webhookDeliveries },
  ]
  const healthStatus = () => ({
    schedule: { enabled: true, intervalHours: 24, lastReviewAt: run.finishedAt, lastAttemptAt: run.startedAt, lastOutcome: "completed", nextDueAt: "2026-12-10T08:00:00.000Z" },
    readiness: { state: "ready", message: "Reviews run on schedule while TenuVault is running and signed in.", signedIn: true, licensed: true,
      note: "Reviews read stored backups and work signals only. They run while TenuVault is open; a missed window runs once when it starts again." },
    lastRun: run, counts: counts({ critical: 1, high: 1, medium: 2, low: 1 }), thresholds: { backupWarningHours: 26, backupCriticalHours: 48 }, endpoints,
  })
  const payload = JSON.stringify({
    schema: "tenuvault.health-review/v1", sentAt: "2026-12-09T10:00:00.000Z", tenant: { name: "Contoso", ref: "t-7f3a" }, review: { ref: "r-1209", trigger: "scheduled", outcome: "completed" },
    counts: { critical: 1, high: 1, medium: 2, low: 1, unknown: 0 },
    findings: [
      { key: "backup-age:t-7f3a:e1", check: "backup-age", severity: "critical", firstSeenAt: "2026-12-05T09:00:00.000Z", evidenceAt: "2026-12-07T06:00:00.000Z" },
      { key: "hygiene-definite:t-7f3a:h3", check: "hygiene-definite", severity: "high", firstSeenAt: "2026-12-05T09:00:00.000Z", evidenceAt: scanAt },
      { key: "standard-upgrade:t-7f3a:s1", check: "standard-upgrade", severity: "medium", firstSeenAt: "2026-12-05T09:00:00.000Z", evidenceAt: "2026-12-08T18:00:00.000Z" },
      { key: "deviation-expired:t-7f3a:d2", check: "deviation-expired", severity: "medium", firstSeenAt: "2026-12-05T09:00:00.000Z", evidenceAt: "2026-12-09T08:00:00.000Z" },
    ],
  }, null, 2)
  const healthPortfolio = { tenants: [
    { tenantId: fabrikamId, name: "Fabrikam", signedIn: true, scheduleEnabled: true, lastReviewAt: "2026-12-09T07:00:00.000Z", lastOutcome: "completed",
      nextDueAt: "2026-12-10T07:00:00.000Z", lastRunStatus: "completed", counts: counts({ medium: 2, low: 1 }), owners: ["Fabrikam IT"] },
    { tenantId: northwindId, name: "Northwind Traders", signedIn: true, scheduleEnabled: true, lastReviewAt: "2026-12-08T22:00:00.000Z", lastOutcome: "partial",
      nextDueAt: "2026-12-09T22:00:00.000Z", lastRunStatus: "partial", counts: counts({ critical: 2, high: 1, unknown: 1 }), owners: ["Service desk", "Contoso Admin"] },
  ] }

  // ---------------------------------------------------------------------------------------------
  // Routes

  /** @param {FixtureRequest} request */
  function postBody(request) {
    if (request.method !== "POST" || !request.body) throw new Error("Expected a governance fixture POST request.")
    const body = /** @type {Record<string, any>} */ (JSON.parse(new TextDecoder().decode(request.body)))
    if (body.tenantId && !names[body.tenantId]) throw new Error("Unknown governance fixture tenant.")
    return body
  }
  /** @param {Record<string, any>} body */
  const onContoso = body => {
    if (body.tenantId !== contosoId) throw new Error("Only the selected tenant has governance fixture records.")
  }
  /** @param {string} route @param {Record<string, (body: Record<string, any>) => unknown>} actions @returns {ApiHandler} */
  const actionRoute = (route, actions) => request => {
    const body = postBody(request)
    const handler = actions[String(body.action)]
    if (!handler) throw new Error(route + " fixture has no action " + body.action)
    return handler(body)
  }

  /** @type {Record<string, ApiHandler>} */
  const apiRoutes = {
    "/api/scores": actionRoute("/api/scores", {
      summary: body => {
        onContoso(body)
        return { tenantId: contosoId, tenantName: "Contoso", formula: "Score = matching capabilities / evaluated capabilities", staleAfterDays: 30, scoringChanged: false, frameworks: scoreFrameworks }
      },
      detail: body => scoreDetail(body.tenantId, body.frameworkId),
      "portfolio-summary": body => {
        onContoso(body)
        return portfolioScores
      },
    }),
    "/api/frameworks": actionRoute("/api/frameworks", {
      "workspace-load": () => ({ history: [], recommendationList: null }),
      "native-jobs": () => ({ jobs: [] }),
      "assess-jobs": () => ({ jobs: [] }),
    }),
    "/api/hygiene": actionRoute("/api/hygiene", {
      list: body => {
        onContoso(body)
        return hygieneList()
      },
      get: body => {
        onContoso(body)
        const finding = findings.find(entry => entry.id === body.findingId)
        if (!finding) throw new Error("Finding not found.")
        return { finding, rule: rules.find(rule => rule.id === finding.ruleId), scan: scans[0] }
      },
      // A rescan reads the same latest complete backup, so it records a new scan with the same findings.
      scan: body => {
        onContoso(body)
        scans.unshift({ ...scan, id: "scan-1209-rescan", createdAt: now() })
        return hygieneList()
      },
      acknowledge: body => {
        onContoso(body)
        const index = findings.findIndex(entry => entry.id === body.findingId && entry.status === "open")
        if (index < 0) throw new Error("Only an open finding can be acknowledged.")
        const at = now()
        const review = { action: "acknowledge", by: "Contoso Admin", at, note: String(body.note ?? "") }
        findings[index] = { ...findings[index], status: "acknowledged", review,
          history: [...findings[index].history, { at, actor: "Contoso Admin", reason: "Acknowledged" + (review.note ? ": " + review.note : ""), snapshot: { status: "acknowledged", evidenceSha256: findings[index].evidenceSha256 } }] }
        return { finding: findings[index] }
      },
      "portfolio-summary": body => {
        onContoso(body)
        return fleet
      },
    }),
    "/api/standards": actionRoute("/api/standards", {
      "list-customizations": body => {
        onContoso(body)
        return { customizations }
      },
      "create-customization": body => {
        onContoso(body)
        for (const field of ["title", "settingKey", "reason", "owner"]) {
          if (typeof body[field] !== "string" || !body[field].trim()) throw new Error("A customization needs " + field + ".")
        }
        if (body.expiresAt !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(body.expiresAt)) throw new Error("Unexpected re-review date.")
        const at = now()
        const customization = stored({ id: "cust-" + customizations.length, title: body.title, status: "active", summary: "Documented customization.",
          installId: null, baselineReference: null, policyName: body.policyName || null, settingKey: body.settingKey, value: body.value || null,
          reason: body.reason, owner: body.owner, expiresAt: body.expiresAt ? body.expiresAt + "T00:00:00.000Z" : null, version: 1, createdAt: at, updatedAt: at })
        customizations.unshift(customization)
        return { customization }
      },
      "revise-customization": body => {
        onContoso(body)
        const index = customizations.findIndex(entry => entry.id === body.id && entry.status === "active")
        if (index < 0 || typeof body.owner !== "string" || !body.owner.trim() || body.value !== undefined) throw new Error("Only an active customization's owner can be revised.")
        customizations[index] = { ...customizations[index], owner: body.owner, version: customizations[index].version + 1, updatedAt: now() }
        return { customization: customizations[index] }
      },
      "list-standards": () => ({ standards }),
      "standard-create": body => {
        const key = String(body.standardKey ?? "")
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key) || standards.some(entry => entry.standardKey === key)) throw new Error("Unexpected standard key.")
        if (body.source?.type !== "manual" || !Array.isArray(body.policies) || !body.policies.length || !Array.isArray(body.parameters)) throw new Error("Unexpected standard source.")
        const created = { ...standardBase, id: "std-" + key + "-v1", title: body.name + " v1", summary: "New standard.", standardKey: key, version: 1,
          previousVersionId: null, changeNotes: body.changeNotes, createdAt: now(), source: { ...standardBase.source, reference: body.source.reference },
          parameters: body.parameters.map((/** @type {any} */ entry) => parameter(entry.name, entry.label, entry.type, { required: !!entry.required, default: entry.default ?? null })),
          policies: body.policies.map((/** @type {any} */ entry) => standardPolicy(String(entry.name).toLowerCase().replace(/[^a-z0-9]+/g, "-"), entry.name)), contentHash: hash(24) }
        standards.unshift(created)
        return { standard: created }
      },
      "standard-configure": body => {
        onContoso(body)
        if (body.id !== adoption.id || body.versionId !== "std-workstation-v2") throw new Error("Unexpected adoption configuration.")
        Object.assign(adoption, { versionId: "std-workstation-v2", version: 2, updatedAt: now(), summary: "Adopted v1; configured for v2. Preview the effective settings.",
          mappings: [...adoption.mappings, { policyKey: "workstation-edge", objectId: null }] })
        Object.assign(contosoState, { configuredVersion: 2 })
        return { adoption }
      },
      "list-adoptions": body => {
        onContoso(body)
        return { adoptions: [{ ...adoption, state: contosoState }] }
      },
      "get-adoption": body => {
        onContoso(body)
        if (body.id !== adoption.id) throw new Error("Adoption not found.")
        return { adoption, state: contosoState, changeSets: [] }
      },
      "get-standard-diff": body => {
        if (body.fromId !== "std-workstation-v1" || body.toId !== "std-workstation-v2") throw new Error("Unknown standard versions.")
        return { diff: workstationDiff }
      },
      "standard-preview": body => {
        onContoso(body)
        return adoptionPreview
      },
      "portfolio-adoptions": body => {
        onContoso(body)
        return portfolioAdoptions
      },
    }),
    "/api/baseline-upgrades": actionRoute("/api/baseline-upgrades", {
      list: body => {
        onContoso(body)
        return { installs: [upgradeCompared ? { ...install, latestKnownRelease: { commit: release.commit, reference: release.reference, tag: release.tag, checkedAt: clockSeed } } : install],
          upgrades: upgradeCompared ? [upgradeRecord()] : [] }
      },
      sources: body => {
        onContoso(body)
        return { runs: [{ runId: "oib-run-1014", platform: "windows", reference: install.reference, createdAt: install.createdAt, policies: 12, recorded: true }] }
      },
      releases: body => {
        onContoso(body)
        if (body.installId !== install.id) throw new Error("Unknown installed baseline.")
        return { releases: [release] }
      },
      compare: body => {
        onContoso(body)
        if (body.installId !== install.id || body.commit !== release.commit) throw new Error("Unexpected baseline comparison.")
        upgradeCompared = true
        return { upgrade: upgradeRecord() }
      },
      get: body => {
        onContoso(body)
        if (!upgradeCompared || body.id !== "upgrade-oib-36") throw new Error("Upgrade not found.")
        return { upgrade: upgradeRecord(), comparison, changeSets: changeSet ? [changeSet] : [], settingNames }
      },
      resolve: body => {
        onContoso(body)
        const record = upgradeRecord()
        const choices = /** @type {Array<{ policyKey: string, settingKey: string, choice: string }>} */ (body.settings)
        if (choices.length !== 1 || choices[0].policyKey !== "defender" || choices[0].settingKey !== cloudBlock || choices[0].choice !== "local") throw new Error("Unexpected resolution.")
        upgrade = { ...record, status: "ready", unresolved: 0, summary: "All conflicts resolved. 3 tenant customizations are kept, 2 release changes are taken.",
          policies: record.policies.map((/** @type {any} */ entry) => entry.key === "defender" ? { ...entry, unresolved: 0, resolutions: { [cloudBlock]: "local" } } : entry) }
        return { upgrade }
      },
      "create-change-set": body => {
        onContoso(body)
        if (upgradeRecord().status !== "ready") throw new Error("Resolve every conflict first.")
        changeSet = {
          id: "cs-oib-36", tenantId: contosoId, createdAt: "2026-12-09T10:00:00.000Z", updatedAt: "2026-12-09T10:00:00.000Z",
          history: [{ at: "2026-12-09T10:00:00.000Z", actor: reviewer, reason: "Created from the baseline upgrade" }],
          title: "Upgrade OpenIntuneBaseline Windows to v3.6", status: "in-review", summary: "2 policy updates.", kind: "change",
          origin: { workflow: "baseline-upgrade", recordId: "upgrade-oib-36" }, targetTenantId: contosoId, sourceTenantId: null, sourceVersion: "OpenIntuneBaseline Windows v3.6",
          ticket: null, operations: changeOperations, dependencies: [], proposalId: "proposal-oib-36", contentHash: hash(61), review: null, preChange: null,
          results: Object.fromEntries(changeOperations.map(({ key }) => [key, { status: "pending", objectId: null, message: null, readBack: null, attempts: 0, at: null }])),
          rollbackOf: null, attempts: 0, lastError: null,
        }
        upgrade = { ...upgradeRecord(), status: "change-set", batches: [{ changeSetId: changeSet.id, operations: { "op-1": "defender", "op-2": "device-security" } }],
          policies: upgradeRecord().policies.map((/** @type {any} */ entry) => entry.key === "edge" ? entry : { ...entry, batch: changeSet.id, outcome: "pending" }) }
        return { upgrade, changeSet }
      },
      "change-preview": body => {
        onContoso(body)
        if (!changeSet || body.changeSetId !== changeSet.id) throw new Error("Change set not found.")
        return preview()
      },
      "change-approve": body => {
        onContoso(body)
        if (!changeSet || changeSet.status !== "in-review" || body.contentHash !== changeSet.contentHash) throw new Error("This change set cannot be approved.")
        const at = now()
        changeSet = { ...changeSet, status: "approved", updatedAt: at,
          review: { decision: "approved", contentHash: changeSet.contentHash, targetFingerprint: body.targetFingerprint, operationFingerprints: {}, observedAt: at,
            reviewer: body.reviewer || reviewer, actor: reviewer, note: body.note || null, decidedAt: at },
          history: [...changeSet.history, { at, actor: reviewer, reason: "Approved" }] }
        return { changeSet }
      },
      "change-apply": body => {
        onContoso(body)
        if (!changeSet || changeSet.status !== "approved" || body.confirm !== true) throw new Error("Approve the change set first.")
        const at = now()
        changeSet = { ...changeSet, status: "applied", updatedAt: at, attempts: 1,
          preChange: { capturedAt: at, backupFolder: "2026-12-09-1001 pre-change", captureId: "capture-oib-36",
            objects: changeOperations.map(({ key, targetId, name }) => ({ key, objectId: targetId, name, state: "present", redacted: false, sameNameIds: [] })) },
          results: Object.fromEntries(changeOperations.map(({ key, targetId }) => [key, { status: "verified", objectId: targetId, message: "Written and read back; the settings match.", readBack: "match", attempts: 1, at }])),
          history: [...changeSet.history, { at, actor: reviewer, reason: "Applied: 2 verified" }] }
        upgrade = { ...upgradeRecord(), status: "applied", customizationVersionTo: 4, finalized: true, summary: "Applied v3.6. 2 policies updated and verified; your customizations were kept.",
          policies: upgradeRecord().policies.map((/** @type {any} */ entry) => entry.batch ? { ...entry, outcome: "verified" } : entry) }
        return { changeSet }
      },
    }),
    "/api/health-review": actionRoute("/api/health-review", {
      "get-status": body => {
        onContoso(body)
        return healthStatus()
      },
      "list-findings": body => {
        onContoso(body)
        return { findings: healthFindings }
      },
      "set-finding-owner": body => {
        onContoso(body)
        const finding = healthFindings.find(entry => entry.id === body.findingId)
        if (!finding || (body.owner !== null && typeof body.owner !== "string")) throw new Error("Finding not found.")
        finding.owner = body.owner
        finding.history = [...finding.history, { at: now(), actor: "Contoso Admin", reason: "Owner set to " + (body.owner ?? "nobody") }]
        return { finding }
      },
      "preview-payload": body => {
        onContoso(body)
        return { body: payload, kind: "webhook" }
      },
      "test-endpoint": body => {
        onContoso(body)
        const endpoint = endpoints.find(entry => entry.id === body.endpointId)
        if (!endpoint) throw new Error("Endpoint not found.")
        const delivery = { at: now(), ok: true, attempts: 1, status: endpoint.kind === "webhook" ? 202 : null, error: null, findings: 0, test: true }
        endpoint.lastDelivery = delivery
        endpoint.deliveries = [delivery, ...endpoint.deliveries]
        return { delivery }
      },
      "portfolio-status": body => {
        onContoso(body)
        return healthPortfolio
      },
    }),
    "/api/drift-scan": actionRoute("/api/drift-scan", { jobs: () => ({ jobs: [] }) }),
    "/api/restore-backup": request => {
      if (postBody(request).approvalAction !== "detect") throw new Error("Unexpected restore fixture action.")
      return { enabled: false }
    },
  }
  return { ipcHandlers, apiRoutes, storage }
}

/** @param {string} hash @returns {FixtureBundle} */
export function loadGovernanceFixture(hash) {
  return {
    clockSeed, hash, install: installGovernance,
    replacements: { tenantId: "11111111-2222-4333-8444-555555555551", tenantName: "Contoso", userEmail: "admin@contoso.example", userDisplayName: "Contoso Admin", verifiedDomains: ["contoso.example"] },
  }
}
