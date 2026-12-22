import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureBundle, FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */

// Serialized into Electron: keep every value inside the function. Saved comparisons are seeded,
// and Compare again runs a comparison job in fixture memory without reading any tenant.
/** @param {FixtureHandlers} handlers */
function installNativeFramework({ apiRoutes }) {
  const tenantId = "11111111-2222-4333-8444-555555555551"
  const clientId = "11111111-2222-4333-8444-555555555552"
  const frameworkId = "cyber-essentials"
  const frameworkName = "Cyber Essentials"
  const scope = { platforms: ["windows", "macos", "tenant"] }
  const assigned = { state: "assigned", targets: ["All devices"], exclusions: [], filters: [], coverage: "unverified" }
  const allUsers = { ...assigned, targets: ["All users"] }
  const unknown = { ...assigned, state: "unknown", targets: [] }

  /** @param {string} id @param {string} platform @param {string} name @param {string} description @param {string} status @param {any[]} checks @param {string[]} [limitations] */
  const capability = (id, platform, name, description, status, checks, limitations = []) => ({
    capability: { id, platform, name, description, signals: [] }, status, evidence: [], limitations, checks,
  })
  /** @param {"matches" | "different" | "missing"} result @param {string} settingId @param {string} expectedValue @param {string | null} actualValue @param {string} [policyName] @param {object} [assignment] */
  const checked = (result, settingId, expectedValue, actualValue, policyName, assignment = assigned) => ({
    assessmentStatus: "checked", result, settingId, expectedValue, actualValue,
    ...(policyName ? { policyId: "policy-" + policyName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""), policyName, assignment } : {}),
  })

  /** @param {{ bitlocker: string, legacy: boolean }} state */
  function capabilities(state) {
    return [
      capability("win-firewall", "windows", "Windows Firewall on for every profile", "The firewall is turned on for domain, private and public networks.", "enforced",
        [checked("matches", "vendor_msft_firewall_mdmstore_publicprofile_enablefirewall", "true", "true", "Win - OIB - ES - Windows Firewall - D - Configuration")]),
      capability("win-defender", "windows", "Microsoft Defender real-time protection", "Real-time protection scans files when they are opened or downloaded.", "enforced",
        [checked("matches", "device_vendor_msft_policy_config_defender_allowrealtimemonitoring", "Allowed", "Allowed", "Win - OIB - ES - Defender Antivirus - D - AV Configuration")]),
      capability("win-bitlocker", "windows", "BitLocker encryption of the OS drive", "The operating system drive is encrypted with a strong cipher.", state.bitlocker === "XTS-AES 256-bit" ? "enforced" : "partialConfiguration",
        [checked(state.bitlocker === "XTS-AES 256-bit" ? "matches" : "different", "device_vendor_msft_bitlocker_encryptionmethodbydrivetype_osencryptiontype", "XTS-AES 256-bit", state.bitlocker, "Win - OIB - SC - Device Security - D - BitLocker (OS Disk)")]),
      capability("win-screen-lock", "windows", "Lock the screen after inactivity", "Devices lock after at most 15 minutes without input.", "partialConfiguration",
        [checked("different", "device_vendor_msft_policy_config_devicelock_maxinactivitytimedevicelock", "At most 15 minutes", "30 minutes", "Contoso - Device Lock")]),
      capability("win-updates", "windows", "Quality update deadline", "Security updates install within 14 days of release.", "noEvidence",
        [checked("missing", "qualityUpdateDeadline", "At most 14 days", null)]),
      capability("win-autoplay", "windows", "Turn off AutoPlay", "AutoPlay is turned off for every drive.", "collectionIncomplete",
        [{ assessmentStatus: "unableToCheck", result: null, settingId: "Autoplay policies › Turn off Autoplay", expectedValue: "Enabled, all drives", actualValue: null,
          reason: "Administrative templates could not be read, so this setting could not be checked." }]),
      capability("mac-filevault", "macos", "FileVault disk encryption", "FileVault encrypts the startup disk.", "enforced",
        [checked("matches", "com.apple.mcx.filevault2_enable", "On", "On", "macOS - OIB - Disk Encryption")]),
      capability("mac-firewall", "macos", "macOS firewall", "The application firewall is turned on.", "assignmentUnknown",
        [checked("matches", "com.apple.security.firewall_enablefirewall", "true", "true", "macOS - Firewall", unknown)],
        ["The assignments of this policy could not be read."]),
      capability("ca-mfa", "tenant", "MFA for all users and cloud apps", "Conditional Access requires multifactor authentication for every user.", "enforced",
        [checked("matches", "conditionalAccessMfaAllApps", "Require MFA, all cloud apps", "Require MFA, all cloud apps", "CA - Require MFA for All Users", allUsers)]),
      capability("ca-legacy", "tenant", "Block legacy authentication", "Conditional Access blocks clients that cannot do modern authentication.", state.legacy ? "enforced" : "noEvidence",
        [state.legacy
          ? checked("matches", "conditionalAccessBlockLegacyAuth", "Block legacy clients", "Block legacy clients", "CA - Block Legacy Authentication", allUsers)
          : checked("missing", "conditionalAccessBlockLegacyAuth", "Block legacy clients", null)]),
      capability("ios-passcode", "ios", "Device passcode on iPhone and iPad", "iOS and iPadOS devices require a passcode.", "notApplicable",
        [{ assessmentStatus: "outsideScope", result: null, settingId: "iosCompliancePolicy.passcodeRequired", expectedValue: "true", actualValue: null, reason: "iOS / iPadOS is outside the selected scope." }]),
    ]
  }

  /** @param {string} id @param {string} title @param {string} summary @param {string[]} capabilityIds @param {string} status @param {object} [extra] */
  const control = (id, title, summary, capabilityIds, status, extra = {}) => ({
    control: { id, title, summary }, capabilityIds, enforcedCapabilityIds: [], status, unassessedAspects: [], excludedCapabilityIds: [], ...extra,
  })
  const controls = [
    control("FW-1", "Firewalls", "Every device has a firewall turned on.", ["win-firewall", "mac-firewall"], "evidenceFound"),
    control("SC-1", "Secure configuration", "Devices are configured to reduce vulnerabilities.", ["win-bitlocker", "win-screen-lock", "win-autoplay", "mac-filevault"], "partialEvidence"),
    control("SUM-1", "Security update management", "Security updates install promptly.", ["win-updates"], "noEvidence"),
    control("UAC-1", "User access control", "Accounts use strong authentication.", ["ca-mfa", "ca-legacy"], "partialEvidence"),
    control("MP-1", "Malware protection", "Anti-malware protects every device.", ["win-defender"], "evidenceFound"),
    control("UAC-2", "Separate administrator accounts", "Administrators use separate accounts for administrative work.", [], "notAssessed", {
      unavailableCheck: { assessmentStatus: "unableToCheck", result: null, settingId: "", expectedValue: "", actualValue: null,
        reason: "Needs account evidence outside Intune and Conditional Access policies." },
    }),
  ]
  const coverage = [
    { family: "settingsCatalog", collectedPolicies: 21, recognizedPolicies: 6, unsupportedPolicies: 15, status: "complete", errors: [] },
    { family: "compliancePolicies", collectedPolicies: 4, recognizedPolicies: 1, unsupportedPolicies: 3, status: "complete", errors: [] },
    { family: "administrativeTemplates", collectedPolicies: 0, recognizedPolicies: 0, unsupportedPolicies: 0, status: "incomplete",
      errors: ["Administrative templates could not be read: the request was refused."] },
    { family: "conditionalAccessPolicies", collectedPolicies: 9, recognizedPolicies: 2, unsupportedPolicies: 7, status: "complete", errors: [] },
  ]

  /** @param {string} runId @param {string} generatedAt @param {{ bitlocker: string, legacy: boolean }} state @param {string} snapshot */
  const run = (runId, generatedAt, state, snapshot) => ({
    schemaVersion: 1, runId, tenantId, frameworkId,
    sourceCommit: "4b7e2a9c1d6f3e8b5a0c7d2e9f4a1b6c3d8e5f0a",
    snapshotSha256: snapshot.repeat(8), rulesetSha256: "5c0e8a3f".repeat(8),
    licenseNotice: "Contains public sector information licensed under the Open Government Licence v3.0.",
    assessment: {
      generatedAt, disclaimer: "Configuration evidence only.", capabilities: capabilities(state), scope, collectionCoverage: coverage,
      frameworks: [{
        framework: { id: "cyber-essentials-v3", name: frameworkName, version: "Requirements v3.2", totalRequirements: 21,
          note: "Device and Conditional Access requirements only." },
        controls,
        summary: { totalControls: 6, withEvidence: 2, partial: 2, withoutEvidence: 1, notApplicable: 0, notAssessed: 1, conflicting: 0, applicableControls: 6 },
      }],
      provenance: { rulesetVersion: "2026.11", detectorVersion: 3, collectedAt: generatedAt, collectionStartedAt: generatedAt,
        deviceState: "notCollected", effectiveAccess: "unverified" },
    },
  })
  const history = [
    run("run-dec-02", "2026-12-02T09:00:00.000Z", { bitlocker: "XTS-AES 256-bit", legacy: true }, "a1b2c3d4"),
    run("run-nov-25", "2026-11-25T09:00:00.000Z", { bitlocker: "XTS-AES 256-bit", legacy: true }, "e5f6a7b8"),
  ]
  /** @type {any} */
  let job = null
  let polls = 0

  /** @param {FixtureRequest} request */
  function postBody(request) {
    if (request.method !== "POST" || !request.body) throw new Error("Expected a framework fixture POST request.")
    return /** @type {Record<string, any>} */ (JSON.parse(new TextDecoder().decode(request.body)))
  }
  /** @param {Record<string, any>} body */
  function checkTarget(body) {
    if (body.tenantId !== tenantId || body.frameworkId !== frameworkId || (body.appId !== undefined && body.appId !== clientId)) {
      throw new Error("Unknown framework fixture target.")
    }
  }
  const steps = [["collecting", 30, "Reading Settings Catalog policies"], ["collecting", 55, "Reading Conditional Access policies"],
    ["evaluating", 80, "Comparing 11 capabilities"], ["saving", 95, "Saving the comparison"]]

  apiRoutes["/api/frameworks"] = request => {
    const body = postBody(request)
    switch (body.action) {
      case "assess-jobs":
        return { jobs: [] }
      case "native-jobs": {
        if (!job) return { jobs: [] }
        if (job.status === "running") {
          const next = steps[polls++]
          if (next) Object.assign(job, { step: next[0], percent: next[1], detail: next[2] })
          else {
            history.unshift(run("run-dec-09", "2026-12-09T10:01:30.000Z", { bitlocker: "XTS-AES 128-bit", legacy: false }, "c9d0e1f2"))
            Object.assign(job, { status: "completed", percent: 100, detail: "Comparison saved", finishedAt: "2026-12-09T10:01:30.000Z", runId: "run-dec-09" })
          }
        }
        return { jobs: [job] }
      }
      case "native-info":
        if (body.frameworkId !== frameworkId) throw new Error("Unknown framework fixture.")
        return { rights: { edition: "Requirements v3.2", sourceContentLicense: "Open Government Licence v3.0", contentMode: "independent-reference", strategies: [] } }
      case "native-history":
        checkTarget(body)
        return { history, persistent: true, scoringChanged: false, currentRunIds: history.map(item => item.runId) }
      case "native-start":
        checkTarget(body)
        if (job || JSON.stringify(body.scope?.platforms) !== JSON.stringify(scope.platforms)) throw new Error("Unexpected framework fixture comparison.")
        job = { jobId: "job-cyber-essentials", tenantId, frameworkId, frameworkName, status: "running", step: "connecting",
          detail: "Connecting to the tenant", percent: 5, startedAt: "2026-12-09T10:01:20.000Z" }
        return { job }
      default:
        throw new Error("Read-only framework fixture forbids action: " + String(body.action))
    }
  }
  apiRoutes["/api/scores"] = request => {
    const body = postBody(request)
    if (body.action !== "detail" || body.tenantId !== tenantId || body.frameworkId !== frameworkId) throw new Error("Unexpected scores fixture request.")
    const latest = body.runId === "run-dec-09"
    return { tenantId, tenantName: "Contoso", detail: { score: { score: latest ? 44.4 : 66.7, coverage: 81.8 } } }
  }
}

/** @returns {FixtureBundle} */
export function loadNativeFrameworkFixture() {
  return extendReadOnlyFixture("/portal/frameworks/cyber-essentials", installNativeFramework)
}
