import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureBundle, FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */

/**
 * A tracked Windows OpenIntuneBaseline deployment in Contoso, shared by Existing Deployment
 * (FV-43), Assignments (FV-44) and Policy Validation (FV-45). It builds on the FV-11 approach:
 * the release and tenant comparison come from this fixture, and every write the flows offer
 * stops at review, except the local drift acceptance of FV-45, which the fixture confirms.
 * @param {FixtureHandlers} handlers
 */
function installOibManage({ apiRoutes, ipcHandlers }) {
  const tenantId = "11111111-2222-4333-8444-555555555551"
  const clientId = "11111111-2222-4333-8444-555555555552"
  const tag = "windows-v3.7"
  const commit = "c".repeat(40)
  const versions = {
    main: { commit: "a".repeat(40) },
    platforms: [{ platform: "windows", status: "available" }],
    releases: [{
      platform: "windows", tag, commit, version: "3.7",
      channel: "stable", prerelease: false, branch: "main", releaseDate: "2026-11-24",
    }],
  }
  const policy = (/** @type {string} */ file, /** @type {string} */ name, /** @type {string} */ scope) => ({
    source: "WINDOWS/SettingsCatalog/" + file + ".json", name, folder: "ConfigurationPolicies", policyType: "SettingsCatalog",
    scope, previousVersions: [], replacements: [], conflicts: [], skuRequirements: "", licenseRequirements: "", status: "active",
  })
  const bitlocker = policy("bitlocker", "Win - OIB - SC - Device Security - D - BitLocker (OS Disk) - v3.7", "device")
  const defender = policy("defender", "Win - OIB - SC - Defender Antivirus - D - Configuration - v3.7", "device")
  const laps = policy("laps", "Win - OIB - SC - Windows LAPS - D - Configuration - v3.7", "device")
  const edge = policy("edge-security", "Win - OIB - SC - Microsoft Edge - U - Security - v3.7", "user")
  const extensions = policy("edge-extensions", "Win - OIB - SC - Microsoft Edge - U - Extensions - v3.7", "user")
  const catalog = {
    platform: "windows", tag, commit, version: "3.7", reference: "Windows v3.7", source: "OpenIntuneBaseline",
    license: "GPL-3.0", manifest: true, deprecated: [], policies: [bitlocker, defender, laps, edge, extensions],
  }
  const tenantPolicy = (/** @type {string} */ id, /** @type {string} */ name) => ({ id, name, folder: "ConfigurationPolicies" })
  const targets = {
    bitlocker: tenantPolicy("policy-bitlocker", "Win - OIB - SC - Device Security - D - BitLocker (OS Disk) - v3.6"),
    defender: tenantPolicy("policy-defender", "Win - OIB - SC - Defender Antivirus - D - Configuration - v3.7"),
    laps: tenantPolicy("policy-laps", "Win - OIB - SC - Windows LAPS - D - Configuration - v3.6"),
    edge: tenantPolicy("policy-edge-security", "Win - OIB - SC - Microsoft Edge - U - Security - v3.7"),
  }
  const lapsAcceptance = {
    id: "acceptance-laps", acceptedAt: "2026-11-27T09:30:00.000Z", owner: "admin@contoso.example",
    reason: "Service desk rotates passwords monthly",
  }
  const comparison = {
    tenantId, platform: "windows", commit, reference: catalog.reference,
    comparedAt: "2026-12-09T09:00:00.000Z", tenantPolicyCount: 41, deprecated: [],
    matches: [
      { source: bitlocker.source, status: "outdated", method: "oibid", tenant: targets.bitlocker, legacy: [], tenantVersion: "3.6", oibVersion: "3.7" },
      { source: defender.source, status: "current", method: "oibid", tenant: targets.defender, legacy: [] },
      { source: laps.source, status: "outdated", method: "oibid", tenant: targets.laps, legacy: [], tenantVersion: "3.6", oibVersion: "3.7", accepted: lapsAcceptance },
      { source: edge.source, status: "current", method: "oibid", tenant: targets.edge, legacy: [] },
      { source: extensions.source, status: "missing", legacy: [] },
    ],
  }

  const groups = [
    { id: "group-pilot-devices", displayName: "Contoso Pilot Devices", kind: "security", dynamic: false, counts: { users: 0, devices: 24, groups: 0 } },
    { id: "group-windows-devices", displayName: "Contoso Windows Devices", kind: "security", dynamic: true, counts: { users: 0, devices: 412, groups: 0 } },
    { id: "group-pilot-users", displayName: "Contoso Pilot Users", kind: "security", dynamic: false, counts: { users: 18, devices: 0, groups: 0 } },
    { id: "group-kiosk-devices", displayName: "Contoso Kiosk Devices", kind: "security", dynamic: false, counts: { users: 0, devices: 9, groups: 0 } },
  ]
  const groupNames = Object.fromEntries(groups.map(group => [group.id, group.displayName]))
  const publicGroup = (/** @type {typeof groups[number]} */ group) => ({ id: group.id, displayName: group.displayName, kind: group.kind, dynamic: group.dynamic })
  const assignedTo = (/** @type {string} */ groupId) => ({ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId } })
  const currentAssignments = {
    [targets.bitlocker.id]: [assignedTo("group-windows-devices")],
    [targets.defender.id]: [assignedTo("group-windows-devices")],
    [targets.laps.id]: [],
    [targets.edge.id]: [assignedTo("group-pilot-users")],
  }

  /** @param {string} id @param {string} label @param {string} oibValue @param {string} tenantValue @param {object} [extra] */
  const diff = (id, label, oibValue, tenantValue, extra = {}) => ({
    settingDefinitionId: id, label, oibValue, tenantValue, tenantValueHash: "hash-" + id, ...extra,
  })
  const encryption = diff("device_vendor_msft_bitlocker_encryptionmethodbydrivetype", "Encryption method for operating system drives", "XTS-AES 256-bit", "XTS-AES 128-bit")
  const startup = diff("device_vendor_msft_bitlocker_systemdrivesrequirestartupauthentication", "Require additional authentication at startup", "TPM and startup PIN", "TPM only")
  const rotation = diff("device_vendor_msft_bitlocker_configurerecoverypasswordrotation", "Configure recovery password rotation", "Refresh on for Entra joined devices", "", { tenantValueHash: undefined })
  const lapsAge = diff("device_vendor_msft_laps_policies_passwordagedays", "Password age days", "14", "30", { accepted: lapsAcceptance })
  /** @type {{ startup?: { id: string, acceptedAt: string, reason: string, owner: string } }} */
  const accepted = {}
  const results = () => [
    {
      source: bitlocker.source, name: bitlocker.name, folder: bitlocker.folder, tenantPolicyId: targets.bitlocker.id, tenantPolicyName: targets.bitlocker.name,
      status: "drifted", acceptedCount: accepted.startup ? 1 : 0,
      result: {
        totalOib: 12, totalTenant: 11, matched: accepted.startup ? 10 : 9, compliant: false,
        mismatches: [encryption, accepted.startup ? { ...startup, accepted: accepted.startup } : startup], oibOnly: [rotation], tenantOnly: [],
      },
    },
    {
      source: defender.source, name: defender.name, folder: defender.folder, tenantPolicyId: targets.defender.id, tenantPolicyName: targets.defender.name,
      status: "compliant", result: { totalOib: 38, totalTenant: 38, matched: 38, compliant: true, mismatches: [], oibOnly: [], tenantOnly: [] },
    },
    {
      source: laps.source, name: laps.name, folder: laps.folder, tenantPolicyId: targets.laps.id, tenantPolicyName: targets.laps.name,
      status: "accepted", acceptedCount: 1,
      result: { totalOib: 6, totalTenant: 6, matched: 6, compliant: false, mismatches: [lapsAge], oibOnly: [], tenantOnly: [] },
    },
    {
      source: edge.source, name: edge.name, folder: edge.folder, tenantPolicyId: targets.edge.id, tenantPolicyName: targets.edge.name,
      status: "compliant", result: { totalOib: 21, totalTenant: 21, matched: 21, compliant: true, mismatches: [], oibOnly: [], tenantOnly: [] },
    },
  ]
  const run = (/** @type {string} */ runId, /** @type {string} */ validatedAt) => ({
    runId, tenantId, platform: "windows", commit, reference: catalog.reference, validatedAt, validationVersion: 1, selection: "all", results: results(),
  })
  const earlier = { ...run("validation-earlier", "2026-12-01T08:15:00.000Z") }
  const history = [earlier]

  const healthCheck = ipcHandlers["health:check"]
  const servicesStatus = ipcHandlers["services:status"]
  ipcHandlers["health:check"] = async (...args) => ({
    .../** @type {object} */ (await healthCheck(...args)),
    granted: ["DeviceManagementConfiguration.ReadWrite.All"],
  })
  ipcHandlers["services:status"] = async (...args) => ({
    .../** @type {object} */ (await servicesStatus(...args)),
    optional: [{ id: "groupRead", granted: true, permissions: ["GroupMember.Read.All"], missing: [] }],
  })

  /** @param {FixtureRequest} request */
  function postBody(request) {
    if (request.method !== "POST" || !request.body) throw new Error("Expected an OIB fixture POST request.")
    return /** @type {Record<string, unknown>} */ (JSON.parse(new TextDecoder().decode(request.body)))
  }
  /** @param {Record<string, unknown>} body */
  function assertRelease(body) {
    if (body.platform !== "windows" || body.commit !== commit || (body.tag !== undefined && body.tag !== tag)) {
      throw new Error("Unknown OIB fixture release.")
    }
  }
  /** @param {unknown} value */
  const ids = value => Array.isArray(value) ? value.map(String) : []
  /** @param {unknown} items */
  function readAssignments(items) {
    const list = Array.isArray(items) ? /** @type {{ source: string, targetId: string }[]} */ (items) : []
    return {
      groupsReadable: true, groupNames, filterNames: {},
      policies: list.map(item => {
        const target = Object.values(targets).find(entry => entry.id === item.targetId)
        if (!target || !(item.targetId in currentAssignments)) throw new Error("Unknown OIB fixture policy.")
        return { source: item.source, targetId: item.targetId, name: target.name, folder: target.folder, assignments: currentAssignments[item.targetId], inherited: 0 }
      }),
    }
  }

  apiRoutes["/api/restore-backup"] = request => {
    const body = postBody(request)
    if (body.tenantId !== tenantId) throw new Error("Unknown OIB approval fixture tenant.")
    if (body.approvalAction === "detect") return { enabled: false }
    if (body.approvalAction === "list") return { records: [] }
    throw new Error("Read-only OIB fixture forbids this approval action.")
  }
  apiRoutes["/api/oib"] = request => {
    const body = postBody(request)
    if (body.action === "oib-versions") return versions
    if (body.action === "oib-downloads") return { downloads: [] }
    if (body.tenantId !== tenantId || (body.appId !== undefined && body.appId !== clientId)) {
      throw new Error("Unknown OIB fixture tenant.")
    }
    switch (body.action) {
      case "oib-load": assertRelease(body); return catalog
      case "oib-compare": assertRelease(body); return comparison
      case "oib-runs": return { runs: [] }
      case "oib-progress": return null
      case "oib-backup-options": return { recent: null }
      case "oib-filters": return { filters: [] }
      case "oib-policy-settings": throw new Error("The settings list is not part of this walkthrough.")
      case "oib-policy-changes": {
        assertRelease(body)
        if (body.source !== bitlocker.source || body.targetId !== targets.bitlocker.id) throw new Error("Unknown OIB fixture comparison.")
        return {
          source: bitlocker.source, name: bitlocker.name, folder: bitlocker.folder,
          tenantPolicyId: targets.bitlocker.id, tenantPolicyName: targets.bitlocker.name, supported: true, removal: "removed", unchanged: 9,
          counts: { changed: 2, added: 1, removed: 0 },
          changed: [
            { id: encryption.settingDefinitionId, label: encryption.label, before: ["XTS-AES 128-bit"], after: ["XTS-AES 256-bit"], category: "BitLocker" },
            { id: startup.settingDefinitionId, label: startup.label, before: ["TPM only"], after: ["TPM and startup PIN"], category: "BitLocker" },
          ],
          added: [{ id: rotation.settingDefinitionId, label: rotation.label, lines: ["Refresh on for Entra joined devices"], category: "BitLocker" }],
          removed: [],
        }
      }
      case "oib-review-update": {
        assertRelease(body)
        const items = Array.isArray(body.items) ? /** @type {{ source: string, targetId?: string }[]} */ (body.items) : []
        if (!items.every(item => item.source === bitlocker.source && item.targetId === targets.bitlocker.id)) throw new Error("Unknown OIB fixture update.")
        if (body.kind === "fix") return { reviews: [], skipped: [] }
        return {
          skipped: [],
          reviews: items.length ? [{
            source: bitlocker.source, name: bitlocker.name, fingerprint: "review-bitlocker", baseKnown: true, kept: 0, updated: 2,
            conflicts: [{
              key: startup.settingDefinitionId, label: startup.label, mine: "TPM only", upstream: "TPM and startup PIN",
              note: "Changed in the tenant and in the new version.", defaultChoice: "upstream",
            }],
            removed: [], warnings: [], blockers: [],
          }] : [],
        }
      }
      case "oib-groups": {
        const query = typeof body.query === "string" ? body.query.trim().toLowerCase() : ""
        return { readable: true, groups: query ? groups.filter(group => group.displayName.toLowerCase().startsWith(query)).map(publicGroup) : [] }
      }
      case "oib-group-lookup": {
        const wanted = ids(body.ids)
        return { readable: true, groups: groups.filter(group => wanted.includes(group.id)).map(publicGroup), missing: wanted.filter(id => !(id in groupNames)) }
      }
      case "oib-group-counts":
        return { counts: Object.fromEntries(groups.filter(group => ids(body.ids).includes(group.id)).map(group => [group.id, group.counts])) }
      case "oib-assignments-read": assertRelease(body); return readAssignments(body.items)
      case "oib-assignment-snapshot":
        assertRelease(body)
        return { tenantId, platform: "windows", commit, reference: catalog.reference, readAt: "2026-12-09T09:00:00.000Z", deployed: 4, assigned: 3, unassigned: 1, unreadable: 0 }
      case "oib-validations": return { runs: history }
      case "oib-validate": {
        assertRelease(body)
        if (body.selection !== "all") throw new Error("Only Validate all is part of this walkthrough.")
        const latest = run("validation-latest", "2026-12-09T09:55:00.000Z")
        history.unshift(latest)
        return { ...latest, saved: true }
      }
      case "oib-accept": {
        assertRelease(body)
        const settings = Array.isArray(body.settings) ? /** @type {{ key: string }[]} */ (body.settings) : []
        if (body.source !== bitlocker.source || settings.length !== 1 || settings[0]?.key !== startup.settingDefinitionId) {
          throw new Error("Only the startup authentication acceptance is part of this walkthrough.")
        }
        accepted.startup = { id: "acceptance-startup", acceptedAt: "2026-12-09T09:58:00.000Z", owner: "admin@contoso.example", reason: String(body.reason ?? "") }
        return results()[0]
      }
      default: throw new Error("OIB fixture forbids action: " + String(body.action))
    }
  }
}

/** @param {string} hash @returns {FixtureBundle} */
function load(hash) {
  return extendReadOnlyFixture(hash, installOibManage)
}

export const loadOibExistingFixture = () => load("/portal/oib/manage/existing")
export const loadOibAssignmentsFixture = () => load("/portal/oib/manage/assignments")
export const loadOibValidationFixture = () => load("/portal/oib/validate")
