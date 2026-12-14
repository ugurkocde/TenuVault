import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureBundle, FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */

// Serialized into Electron: keep every value inside the function. The bundled UK NCSC Windows pack
// is answered from fixture memory (nothing is downloaded), and Run comparison returns a saved
// assessment of the pack against fictional Contoso Settings Catalog policies without reading a tenant.
/** @param {FixtureHandlers} handlers */
function installPolicyPack({ apiRoutes }) {
  const tenantId = "11111111-2222-4333-8444-555555555551"
  const clientId = "11111111-2222-4333-8444-555555555552"
  const frameworkId = "ncsc-dsg"
  const reference = "UK NCSC Device Security Guidance 2025 Windows Settings Catalog · 681e075"
  const commit = "681e07584d3f7a84549ff26bda83e4f1480703f6"
  const platforms = "windows10"
  const technologies = "mdm,microsoftSense"
  const D = "device_vendor_msft_policy_config_"
  const choiceType = "#microsoft.graph.deviceManagementConfigurationChoiceSettingInstance"
  const simpleType = "#microsoft.graph.deviceManagementConfigurationSimpleSettingInstance"
  const groupType = "#microsoft.graph.deviceManagementConfigurationGroupSettingCollectionInstance"

  /** @param {string} id @param {string} option @param {any[]} [children] */
  const choice = (id, option, children = []) => ({ "@odata.type": choiceType, settingDefinitionId: id, choiceSettingValue: { value: id + "_" + option, children } })
  /** @param {string} id @param {number} value */
  const integer = (id, value) => ({ "@odata.type": simpleType, settingDefinitionId: id,
    simpleSettingValue: { "@odata.type": "#microsoft.graph.deviceManagementConfigurationIntegerSettingValue", value } })
  /** @param {string} id @param {any[]} children */
  const group = (id, children) => ({ "@odata.type": groupType, settingDefinitionId: id, groupSettingCollectionValue: [{ children }] })
  /** Like comparable() in src/shared/frameworks/policies.ts: sorted keys without OData annotations. @param {any} value @returns {any} */
  const comparable = value => Array.isArray(value) ? value.map(comparable)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .filter(([key, item]) => item !== null && !key.includes("@odata.")).map(([key, item]) => [key, comparable(item)]))
      : value

  const asr = D + "defender_attacksurfacereductionrules"
  /** @param {Record<string, string>} rules */
  const asrRules = rules => group(asr, Object.entries(rules).map(([rule, mode]) => choice(asr + "_" + rule, mode)))
  const recommendedAsr = {
    blockexecutionofpotentiallyobfuscatedscripts: "block", blockwin32apicallsfromofficemacros: "block",
    blockexecutablefilesrunningunlesstheymeetprevalenceagecriteria: "block", blockofficeapplicationsfromcreatingexecutablecontent: "block",
    blockabuseofexploitedvulnerablesigneddrivers: "block", blockcredentialstealingfromwindowslocalsecurityauthoritysubsystem: "block",
  }

  // Each pack policy: its name, settings (setting, tenant state) and the Contoso policy that holds them.
  // Tenant states: "match", "missing", ["differ", tenant instance] or "review" (the pack recommends another value elsewhere).
  /** @typedef {{ setting: any, state: any }} Entry */
  /** @param {string} prefix @param {string[]} tokens @param {(index: number) => any} state @returns {Entry[]} */
  const fill = (prefix, tokens, state) => tokens.map((token, index) => ({ setting: choice(prefix + token, "1"), state: state(index) }))
  /** @param {number} every @returns {(index: number) => string} */
  const missingEvery = every => index => index % every === every - 1 ? "missing" : "match"

  const packs = [
    { name: "2025-NCSC-ASR", tenant: "Win - OIB - ES - Attack Surface Reduction - D - ASR Rules", entries: [
      { setting: asrRules(recommendedAsr), state: ["differ", asrRules({ ...recommendedAsr, blockexecutionofpotentiallyobfuscatedscripts: "audit", blockwin32apicallsfromofficemacros: "audit" })] },
      ...fill(D + "defender_", ["enablecontrolledfolderaccess", "allowonaccessprotection", "allowintrusionpreventionsystem", "allowscanningnetworkfiles",
        "allowuseruiaccess", "disablelocaladminmerge", "enablelowcpupriority", "hideexclusionsfromlocaladmins", "hideexclusionsfromlocalusers",
        "meteredconnectionupdates", "oobeenablertpandsigupdate", "randomizescheduletasktimes", "allowdatagramprocessingonwinserver",
        "allownetworkprotectiondownlevel", "allowswitchtoasyncinspection", "disablednsovertcpparsing", "disablehttpparsing", "disablesshparsing"],
      missingEvery(6)),
    ] },
    { name: "2025-NCSC-App-Control-for-Business", tenant: "", entries: fill("device_vendor_msft_policy_config_applicationcontrol_", [
      "builtincontrols", "trust_apps", "audit_mode", "managedinstaller", "smartappcontrol", "policies_options"], () => "missing") },
    { name: "2025-NCSC-BitLocker", tenant: "Win - OIB - SC - Device Security - D - BitLocker (OS Disk)", entries: [
      { setting: choice("device_vendor_msft_bitlocker_requiredeviceencryption", "1"), state: "match" },
      { setting: choice("device_vendor_msft_bitlocker_systemdrivesrequirestartupauthentication", "1"), state: "match" },
      { setting: integer("device_vendor_msft_bitlocker_systemdrivesminimumpinlength", 8), state: ["differ", integer("device_vendor_msft_bitlocker_systemdrivesminimumpinlength", 6)] },
      { setting: choice("device_vendor_msft_bitlocker_systemdrivesrecoveryoptions", "1"), state: "match" },
      { setting: choice("device_vendor_msft_bitlocker_fixeddrivesrequireencryption", "1"), state: "missing" },
      { setting: choice("device_vendor_msft_bitlocker_removabledrivesrequireencryption", "1"), state: "missing" },
      ...fill("device_vendor_msft_bitlocker_", ["allowwarningforotherdiskencryption", "allowstandarduserencryption", "configurerecoverypasswordrotation",
        "encryptionmethodbydrivetype", "fixeddrivesrecoveryoptions", "identificationfield", "systemdrivesenhancedpin", "systemdrivesdisallowstandarduserscanchangepin",
        "systemdrivesencryptiontype", "fixeddrivesencryptiontype", "removabledrivesconfigurebde", "removabledrivesexcludedfromencryption",
        "systemdrivesenableprebootrecovery", "systemdrivesrecoverymessage", "systemdrivesrecoveryurl", "rotaterecoverypasswords"], missingEvery(5)),
    ] },
    { name: "2025-NCSC-Defender-Antivirus", tenant: "Win - OIB - ES - Defender Antivirus - D - AV Configuration", entries: [
      { setting: choice(D + "defender_allowrealtimemonitoring", "1"), state: "match" },
      { setting: choice(D + "defender_allowcloudprotection", "1"), state: "match" },
      { setting: choice(D + "defender_cloudblocklevel", "4"), state: ["differ", choice(D + "defender_cloudblocklevel", "2")] },
      { setting: integer(D + "defender_cloudextendedtimeout", 50), state: ["differ", integer(D + "defender_cloudextendedtimeout", 10)] },
      { setting: choice(D + "defender_submitsamplesconsent", "1"), state: "review" },
      { setting: choice(D + "defender_puaprotection", "1"), state: "review" },
      { setting: choice(D + "defender_enablenetworkprotection", "1"), state: "review" },
      { setting: integer(D + "defender_avgcpuloadfactor", 50), state: "review" },
      { setting: choice(D + "defender_schedulescanday", "0"), state: "review" },
      { setting: integer(D + "defender_signatureupdateinterval", 4), state: ["differ", integer(D + "defender_signatureupdateinterval", 8)] },
      { setting: integer(D + "defender_daystoretaincleanedmalware", 90), state: "missing" },
      ...fill(D + "defender_", ["allowarchivescanning", "allowbehaviormonitoring", "allowemailscanning", "allowfullscanonmappednetworkdrives",
        "allowfullscanremovabledrivescanning", "allowioavprotection", "allowscriptscanning", "checkforsignaturesbeforerunningscan",
        "disablecatchupfullscan", "disablecatchupquickscan", "realtimescandirection", "scanparameter", "schedulequickscantime",
        "schedulescantime", "signatureupdatefallbackorder", "disableblockatfirstseen", "allowscanningnetworkfilesonaccess",
        "enablefilehashcomputation", "remediationactionlowseverity", "remediationactionmoderateseverity", "remediationactionhighseverity",
        "remediationactionsevereseverity", "threatseveritydefaultaction", "disablegradualrelease", "enginesupdateschannel",
        "platformupdateschannel", "securityintelligenceupdateschannel"], missingEvery(4)),
    ] },
    { name: "2025-NCSC-Defender", tenant: "Win - OIB - ES - Defender for Endpoint - D - Configuration", entries: [
      { setting: choice(D + "defender_submitsamplesconsent", "3"), state: "review" },
      { setting: choice(D + "defender_puaprotection", "2"), state: "review" },
      { setting: choice(D + "defender_enablenetworkprotection", "2"), state: "review" },
      { setting: integer(D + "defender_avgcpuloadfactor", 30), state: "review" },
      { setting: choice(D + "defender_schedulescanday", "8"), state: "review" },
      ...fill("device_vendor_msft_windowsadvancedthreatprotection_", ["configuration_samplesharing", "configuration_telemetryreportingfrequency",
        "onboarding_fromconnector", "configuration_devicetagging", "health_onboardingstate", "offboarding_status", "configuration_autoir"], missingEvery(3)),
    ] },
    { name: "2025-NCSC-Device-Control", tenant: "Win - OIB - ES - Device Control - D - Removable Storage", entries: fill(D + "deviceinstallation_", [
      "preventinstallationofmatchingdeviceids", "preventinstallationofmatchingdevicesetupclasses", "preventdevicemetadatafromnetwork",
      "preventinstallationofmatchingdeviceinstanceids", "allowinstallationofmatchingdeviceids", "allowadministratoroverridedevicerestrictionpolicies",
      "enableinstallationpolicylayering", "preventinstallationofdevicesnotdescribedbyotherpolicysettings"], index => index < 5 ? "match" : "missing") },
    { name: "2025-NCSC-Edge", tenant: "Contoso - Microsoft Edge security", unassigned: true, entries: fill("device_vendor_msft_policy_config_microsoft_edge~policy~microsoft_edge_", [
      "smartscreenenabled", "smartscreenpuaenabled", "preventsmartscreenpromptoverride",
      "preventsmartscreenpromptoverrideforfiles", "sitepersite", "sslerroroverrideallowed",
      "typosquattingcheckerenabled", "downloadrestrictions", "passwordmanagerenabled",
      "builtindnsclientenabled", "dnsoverhttpsmode", "browsersignin",
      "syncdisabled", "importsavedpasswords", "autofilladdressenabled",
      "autofillcreditcardenabled", "extensioninstallblocklist", "blockexternalextensions",
      "developertoolsavailability", "internetexplorerintegrationlevel", "insecureprivatenetworkrequestsallowed",
      "sharedarraybufferunrestrictedaccessallowed", "authschemes", "basicauthoverhttpenabled",
      "ntlmv2enabled", "nativemessaginguserlevelhosts", "audiosandboxenabled",
      "enhancesecuritymode", "screencaptureallowed", "savingbrowserhistorydisabled",
      "inprivatemodeavailability", "showrecommendationsenabled", "personalizationreportingenabled",
      "diagnosticdata", "trackingprevention", "alternateerrorpagesenabled",
      "networkpredictionoptions", "resolvenavigationerrorsusewebservice", "hubssidebarenabled",
      "edgeshoppingassistantenabled", "spotlightexperiencesandrecommendationsenabled"], missingEvery(7)) },
    { name: "2025-NCSC-General", tenant: "Win - OIB - SC - Device Security - D - Security Hardening", entries: [
      { setting: choice(D + "localpoliciessecurityoptions_useraccountcontrol_behavioroftheelevationpromptforstandardusers", "0"),
        state: ["differ", choice(D + "localpoliciessecurityoptions_useraccountcontrol_behavioroftheelevationpromptforstandardusers", "1")] },
      ...fill(D, ["devicelock_devicepasswordenabled", "devicelock_mindevicepasswordlength", "devicelock_maxinactivitytimedevicelock",
        "devicelock_devicepasswordhistory", "devicelock_maxdevicepasswordfailedattempts", "localpoliciessecurityoptions_accounts_limitlocalaccountuseofblankpasswordstoconsolelogononly",
        "localpoliciessecurityoptions_interactivelogon_donotdisplaylastsignedin", "localpoliciessecurityoptions_interactivelogon_machineinactivitylimit",
        "localpoliciessecurityoptions_networkaccess_donotallowanonymousenumerationofsamaccounts", "localpoliciessecurityoptions_networksecurity_lanmanagerauthenticationlevel",
        "localpoliciessecurityoptions_useraccountcontrol_runalladministratorsinadminapprovalmode", "localpoliciessecurityoptions_useraccountcontrol_switchtothesecuredesktopwhenpromptingforelevation",
        "lanmanworkstation_enableinsecureguestlogons", "lanmanserver_auditclientdoesnotsupportencryption", "credentialsdelegation_remotehostallowsdelegationofnonexportablecredentials",
        "credentialsui_disablepasswordreveal", "credentialsui_enumerateadministrators", "deviceguard_enablevirtualizationbasedsecurity", "deviceguard_lsacfgflags",
        "deviceguard_requireplatformsecurityfeatures", "dmaguard_deviceenumerationpolicy", "kerberos_pkinithashalgorithmconfiguration", "lanmanworkstation_requireencryption",
        "mssecurityguide_configuresmbv1server", "mssecurityguide_enablestructuredexceptionhandlingoverwriteprotection", "mslegacy_ipv6sourceroutingprotectionlevel",
        "remotedesktopservices_donotallowpasswordsaving", "remotedesktopservices_promptforpassworduponconnection", "smartscreen_enablesmartscreeninshell",
        "windowslogon_allowautomaticrestartsignon", "wirelessdisplay_requirepinforpairing", "autoplay_disallowautoplayfornonvolumedevices"], missingEvery(4)),
    ] },
    { name: "2025-NCSC-Windows-Security-Experience", tenant: "Win - OIB - ES - Windows Security Experience - D - Configuration", entries: fill(D + "windowsdefendersecuritycenter_", [
      "disableaccountprotectionui", "disableappbrowserui", "disabledevicesecurityui", "disablefamilyui", "disablehealthui",
      "disablenetworkui", "disablenotifications", "hideransomwaredatarecovery"], missingEvery(5)) },
  ]
  const totalSettings = packs.reduce((sum, pack) => sum + pack.entries.length, 0)
  if (totalSettings !== 187) throw new Error("The NCSC fixture pack must hold 187 root settings, not " + totalSettings + ".")

  // Pinned file hashes from src/main/frameworks/ncsc.ts.
  const hashes = /** @type {Record<string, string>} */ ({"2025-NCSC-ASR.json": "bd962026a1ad1bdb3f0c6de41f7836fb14a49b93e8eef3976e8202e6e29f6db4", "2025-NCSC-App-Control-for-Business.json": "82ec2b8eabbbf72414348d86d6589504bc049ec8d667d94ebaeff08b1a887700", "2025-NCSC-BitLocker.json": "e4c793fe2160a95646da7ba043473d25336babce15de632a3a0e3f1f2f260a0c", "2025-NCSC-Defender-Antivirus.json": "289a052bf1778d1e50a616127a7b9b1f85224601fba0c9858835229931c9c9db", "2025-NCSC-Defender.json": "049a13610f9984b5452da1b6e2d6f070d38dae86cf4528ab7e5a13f145509aed", "2025-NCSC-Device-Control.json": "4374b5a31ae149248293f20d3640f4560dfb3b33c45f54fda642c2ed57e9b7b6", "2025-NCSC-Edge.json": "b2e9a94ecd98ba9e13b2e8f7de9803f974fa80cb172bfea2cf965f3de40f09e6", "2025-NCSC-General.json": "5ceb5de8549b8edd30d29a14729226e4bd869d00358a3af806ad0a3c1a00b2b7", "2025-NCSC-Windows-Security-Experience.json": "e6b5f091679efb1f3edecf6ae414ccb503be3ebb445aba76737804ccacebf0ea"})
  const provenance = (/** @type {string} */ file) => ({
    schemaVersion: 1, publisher: "UK National Cyber Security Centre",
    source: "https://github.com/ukncsc/Device-Security-Guidance-Configuration-Packs/blob/" + commit + "/Microsoft/Windows/MDM/Configurations/SettingsCatalog/" + file,
    commit, version: "2025", profile: "Windows Settings Catalog", license: "Apache-2.0", copyright: "Crown Copyright",
    sha256: hashes[file],
    modifications: "Decoded from UTF-16; export metadata, IDs, assignments and scope tags removed for comparison",
    verification: "SHA-256 of the pinned source file checked at load; retained exports are not signed",
  })
  const policies = packs.map(pack => ({
    provenance: provenance(pack.name + ".json"),
    name: pack.name, platforms, technologies, description: "UK NCSC Device Security Guidance 2025, Windows Settings Catalog.",
    settings: pack.entries.map(entry => ({ settingInstance: entry.setting })),
  }))

  const assigned = { state: "configured", targets: [{ kind: "allDevices" }], limitations: [] }
  const unassigned = { state: "unassigned", targets: [], limitations: [] }
  /** @param {string} name @param {boolean} [isUnassigned] */
  const policyId = (name, isUnassigned) => ({ policyId: "policy-" + name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""), policyName: name,
    targeting: isUnassigned ? unassigned : assigned, applicability: "unavailable", enforcement: "unavailable" })
  const findings = packs.flatMap((pack, policyIndex) => pack.entries.map((entry, settingIndex) => {
    const recommended = comparable(entry.setting)
    const observedValue = entry.state === "match" ? recommended : Array.isArray(entry.state) ? comparable(entry.state[1]) : null
    const reviewObserved = entry.state === "review" ? [{ ...policyId(packs[4].tenant), value: comparable(packs[3].entries.find(item => item.setting.settingDefinitionId === entry.setting.settingDefinitionId)?.setting) }] : []
    const observed = observedValue ? [{ ...policyId(pack.tenant, pack.unassigned), value: observedValue }] : reviewObserved
    const status = entry.state === "review" ? "Review" : entry.state === "missing" ? "Missing" : Array.isArray(entry.state) ? "Different" : "Present"
    return { key: policyIndex + ":" + settingIndex, policyIndex, settingIndex, policyName: pack.name, settingId: entry.setting.settingDefinitionId, status, recommended, observed }
  }))

  /** @type {any[]} */
  const history = []
  let saved = { policies: /** @type {any[]} */ ([]), reference: "", updatedAt: "" }
  const view = () => ({ version: 1, tenantId, frameworkId, policies: saved.policies, reference: saved.reference, updatedAt: saved.updatedAt,
    history, capacity: { count: history.length, limit: 50, full: false, reason: null } })

  /** @param {FixtureRequest} request */
  function postBody(request) {
    if (request.method !== "POST" || !request.body) throw new Error("Expected a policy pack fixture POST request.")
    return /** @type {Record<string, any>} */ (JSON.parse(new TextDecoder().decode(request.body)))
  }
  /** @param {Record<string, any>} body */
  function checkTarget(body) {
    if (body.tenantId !== tenantId || body.frameworkId !== frameworkId || (body.appId !== undefined && body.appId !== clientId)) {
      throw new Error("Unknown policy pack fixture target.")
    }
  }

  apiRoutes["/api/frameworks"] = async request => {
    const body = postBody(request)
    switch (body.action) {
      case "assess-jobs":
      case "native-jobs":
        return { jobs: [] }
      case "load-ncsc":
        await new Promise(resolve => setTimeout(resolve, 1500))
        return { policies, reference, source: "https://github.com/ukncsc/Device-Security-Guidance-Configuration-Packs/tree/" + commit,
          license: "Apache-2.0 · Crown Copyright · UK National Cyber Security Centre",
          licenseUrl: "https://github.com/ukncsc/Device-Security-Guidance-Configuration-Packs/blob/" + commit + "/LICENSE", notAssessed: [] }
      case "workspace-load":
        checkTarget(body)
        return view()
      case "workspace-save":
        checkTarget(body)
        if (typeof body.reference !== "string" || !Array.isArray(body.policies)) throw new Error("Invalid policy pack workspace.")
        saved = { policies: body.policies, reference: body.reference, updatedAt: "2026-12-09T10:00:40.000Z" }
        return view()
      case "assess": {
        checkTarget(body)
        if (body.reference !== reference || !Array.isArray(body.policies) || body.policies.length !== policies.length) throw new Error("Unexpected policy pack comparison.")
        await new Promise(resolve => setTimeout(resolve, 4500))
        const assessment = { runId: "run-ncsc-dec-09", tenantId, frameworkId, reference, assessedAt: "2026-12-09T10:01:30.000Z", policyCount: 34, findings }
        history.unshift({ assessment, policies })
        return assessment
      }
      default:
        throw new Error("Read-only policy pack fixture forbids action: " + String(body.action))
    }
  }
}

/** @returns {FixtureBundle} */
export function loadPolicyPackFixture() {
  return extendReadOnlyFixture("/portal/frameworks/ncsc-dsg", installPolicyPack)
}
