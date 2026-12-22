import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureBundle, FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */

// Serialized into Electron: keep every value inside the function. The baseline lives in this
// fixture's memory only; saving a version or a rebase never reaches a tenant.
/** @param {FixtureHandlers} handlers */
function installCustomBaselines({ apiRoutes }) {
  const tenantId = "11111111-2222-4333-8444-555555555551"
  const baselineId = "baseline-contoso-windows"
  const createdAt = "2026-11-20T09:00:00.000Z"
  const actor = "Contoso Admin"
  const oldCommit = "3f9c2e1b7d4a6058c1e9b2f7a3d8c5e0f1a2b3c4"
  const newCommit = "8e1d4c7a2b9f3e6d5c0a1b8f7e2d9c4a3b6f5e1d"
  const provenance = (/** @type {string} */ commit, /** @type {string} */ reference) => ({
    platform: "windows", commit, reference, sourceId: "source-" + commit.slice(0, 7), backupFolder: null, collectedAt: null,
  })
  const oldBase = provenance(oldCommit, "Windows v3.6")
  const newBase = provenance(newCommit, "Windows v3.7")

  const av = "ConfigurationPolicies:win-oib-es-defender-antivirus-d-av-configuration"
  const bitlocker = "ConfigurationPolicies:win-oib-sc-device-security-d-bitlocker-os-disk"
  const edge = "ConfigurationPolicies:win-oib-sc-microsoft-edge-u-security"
  const tamper = "ConfigurationPolicies:win-oib-sc-windows-security-d-tamper-protection"
  const prefix = "device_vendor_msft_policy_config_defender_"
  const cloudBlock = prefix + "cloudblocklevel"
  const realtime = prefix + "allowrealtimemonitoring"
  const timeout = prefix + "cloudextendedtimeout"
  const samples = prefix + "submitsamplesconsent"
  const cloudBlockOptions = [["0", "Default State"], ["2", "High"], ["4", "High Plus"], ["6", "Zero Tolerance"]]
  const names = {
    settings: {
      [cloudBlock]: "Cloud Block Level", [realtime]: "Allow Realtime Monitoring",
      [timeout]: "Cloud Extended Timeout", [samples]: "Submit Samples Consent",
    },
    options: Object.fromEntries([
      ...cloudBlockOptions.map(([value, label]) => [cloudBlock + "_" + value, label]),
      [realtime + "_0", "Not allowed"], [realtime + "_1", "Allowed"],
      [samples + "_1", "Send safe samples automatically"], [samples + "_3", "Send all samples automatically"],
    ]),
    categories: Object.fromEntries([cloudBlock, realtime, timeout, samples].map(id => [id, "Defender"])),
  }

  /** @param {string} definitionId @param {string} raw @param {Array<string[]>} options */
  const choice = (definitionId, raw, options) => ({
    key: definitionId, definitionId, label: names.settings[definitionId] ?? definitionId, nonPortable: null, category: "Defender",
    leaves: [{
      path: "", definitionId, label: names.settings[definitionId] ?? definitionId, kind: "choice", value: raw.slice(definitionId.length + 1), raw,
      options: null, valueLabel: names.options[raw], choices: options.map(([value, label]) => ({ value: definitionId + "_" + value, label })),
    }],
  })
  /** @param {string} definitionId @param {number} value */
  const integer = (definitionId, value) => ({
    key: definitionId, definitionId, label: names.settings[definitionId], nonPortable: null, category: "Defender",
    leaves: [{ path: "", definitionId, label: names.settings[definitionId], kind: "integer", value, raw: null, options: null }],
  })
  /** @param {string} id @param {string} label @param {string} category @param {string} value */
  const readOnly = (id, label, category, value) => ({
    key: id, definitionId: id, label, nonPortable: null, category,
    leaves: [{ path: "", definitionId: id, label, kind: "string", value, raw: null, options: null }],
  })

  /** @param {{ cloudBlock: string, timeout: number, tamper: boolean }} content */
  function policies(content) {
    const list = [
      { key: av, name: "Win - OIB - ES - Defender Antivirus - D - AV Configuration", platforms: "windows10", technologies: "mdm,microsoftSense", nonPortable: [],
        settings: [
          choice(cloudBlock, cloudBlock + "_" + content.cloudBlock, cloudBlockOptions),
          choice(realtime, realtime + "_1", [["0", "Not allowed"], ["1", "Allowed"]]),
          integer(timeout, content.timeout),
          choice(samples, samples + "_1", [["1", "Send safe samples automatically"], ["3", "Send all samples automatically"]]),
        ] },
      { key: bitlocker, name: "Win - OIB - SC - Device Security - D - BitLocker (OS Disk)", platforms: "windows10", technologies: "mdm", nonPortable: [],
        settings: [
          readOnly("device_vendor_msft_bitlocker_requiredeviceencryption", "Require Device Encryption", "BitLocker", "Enabled"),
          readOnly("device_vendor_msft_bitlocker_encryptionmethodbydrivetype", "Choose drive encryption method and cipher strength", "BitLocker", "XTS-AES 256-bit"),
        ] },
      { key: edge, name: "Win - OIB - SC - Microsoft Edge - U - Security", platforms: "windows10", technologies: "mdm", nonPortable: [],
        settings: [
          readOnly("user_vendor_msft_policy_config_microsoft_edge_smartscreenenabled", "Configure Microsoft Defender SmartScreen", "Microsoft Edge › SmartScreen settings", "Enabled"),
        ] },
    ]
    if (content.tamper) list.push({ key: tamper, name: "Win - OIB - SC - Windows Security - D - Tamper Protection", platforms: "windows10", technologies: "mdm", nonPortable: [],
      settings: [readOnly("device_vendor_msft_defender_configuration_tamperprotection", "Tamper Protection", "Defender", "On")] })
    return list
  }

  const versionContent = [
    { note: "Customized from OpenIntuneBaseline Windows v3.6.", cloudBlock: "2", timeout: 50, tamper: false, base: oldBase, createdAt },
    { note: "Raise the cloud extended timeout for slow branch offices.", cloudBlock: "2", timeout: 50, tamper: false, base: oldBase, createdAt: "2026-12-02T14:30:00.000Z" },
  ]
  const latest = () => versionContent[versionContent.length - 1]
  /** @type {any[]} */
  const rebases = []
  // Fixed times that follow the seeded renderer clock (2026-12-09T10:00Z).
  let minute = 0
  const now = () => `2026-12-09T10:${String(++minute).padStart(2, "0")}:00.000Z`

  function baseline() {
    const current = versionContent.length
    const base = latest().base
    return {
      id: baselineId, tenantId, createdAt, updatedAt: latest().createdAt,
      kind: "baseline", title: "Contoso Windows standard", status: "active", origin: "oib", name: "Contoso Windows standard",
      summary: `${policies(latest()).length} policies, version ${current}`,
      provenance: base, currentVersion: current,
      versions: versionContent.map((entry, index) => ({
        version: index + 1, versionId: `${baselineId}-v${index + 1}`, name: "Contoso Windows standard", note: entry.note,
        createdAt: entry.createdAt, actor, contentHash: String(index + 1).repeat(64), policies: policies(entry).length, base: entry.base,
      })),
      excluded: [{ name: "Win - OIB - Compliance - Device Health", reason: "Compliance policies are not part of a custom baseline." }],
      latestKnownRelease: base.commit === oldCommit ? { commit: newCommit, reference: "Windows v3.7", tag: "windows-v3.7", checkedAt: createdAt } : null,
      deployments: [],
    }
  }
  /** @param {number} number */
  function version(number) {
    const entry = versionContent[number - 1]
    if (!entry) throw new Error("Unknown custom baseline fixture version.")
    return {
      id: `${baselineId}-v${number}`, tenantId, createdAt: entry.createdAt, updatedAt: entry.createdAt,
      kind: "version", title: `Version ${number}`, status: "frozen", summary: entry.note, baselineId, version: number,
      name: "Contoso Windows standard", note: entry.note, base: entry.base, contentHash: String(number).repeat(64),
      policies: policies(entry),
    }
  }
  const kiosk = {
    id: "baseline-contoso-kiosk", tenantId, createdAt, updatedAt: createdAt, kind: "baseline", title: "Contoso kiosk standard",
    status: "active", origin: "snapshot", name: "Contoso kiosk standard", summary: "6 policies, version 1",
    provenance: { platform: null, commit: null, reference: "Backup of Dec 1, 2026", sourceId: null, backupFolder: "backup-dec-01", collectedAt: "2026-12-01T09:00:00.000Z" },
    currentVersion: 1, versions: [], excluded: [], latestKnownRelease: null, deployments: [],
  }

  /** @param {FixtureRequest} request */
  function postBody(request) {
    if (request.method !== "POST" || !request.body) throw new Error("Expected a custom baseline fixture POST request.")
    const body = /** @type {Record<string, any>} */ (JSON.parse(new TextDecoder().decode(request.body)))
    if (body.tenantId !== tenantId) throw new Error("Unknown custom baseline fixture tenant.")
    return body
  }
  /** @param {string} id */
  function rebase(id) {
    const found = rebases.find(entry => entry.id === id)
    if (!found) throw new Error("Unknown custom baseline fixture rebase.")
    return found
  }

  apiRoutes["/api/custom-baselines"] = request => {
    const body = postBody(request)
    switch (body.action) {
      case "list":
        return { baselines: [baseline(), kiosk], deployments: [], comparisons: [] }
      case "get":
        if (body.kind !== undefined || body.id !== baselineId) throw new Error("Read-only custom baseline fixture has one baseline.")
        return { baseline: baseline(), version: version(body.version ?? versionContent.length), rebases, settingNames: names }
      case "save-version": {
        const current = latest()
        if (body.id !== baselineId || body.fromVersion !== versionContent.length || typeof body.note !== "string" || !body.note.trim()) {
          throw new Error("Unexpected custom baseline fixture save.")
        }
        const next = { ...current, note: body.note.trim(), createdAt: now() }
        for (const edit of body.edits) {
          if (edit.type !== "set" || edit.policyKey !== av || edit.settingKey !== cloudBlock || !String(edit.value).startsWith(cloudBlock + "_")) {
            throw new Error("Unexpected custom baseline fixture edit.")
          }
          next.cloudBlock = String(edit.value).slice(cloudBlock.length + 1)
        }
        versionContent.push(next)
        return { baseline: baseline() }
      }
      case "rebase-compare": {
        if (body.id !== baselineId || body.commit !== newCommit || rebases.length) throw new Error("Unexpected custom baseline fixture comparison.")
        const local = latest().cloudBlock
        rebases.push({
          id: "rebase-windows-v3-7", tenantId, createdAt: now(), updatedAt: now(), kind: "rebase",
          title: "Update to Windows v3.7", summary: "1 setting needs a decision.", status: "review", baselineId,
          fromVersion: versionContent.length, toVersion: null, upstream: newBase, unresolved: 1,
          entries: [
            { key: av, name: "Win - OIB - ES - Defender Antivirus - D - AV Configuration", kind: "matched", blockers: [], choice: null, resolutions: {}, unresolved: 1,
              comparison: {
                blockers: [], fields: [],
                counts: { unchanged: 2, conflict: 1, "upstream-changed": 1 },
                settings: [
                  { key: cloudBlock, kind: "conflict", needsResolution: true, base: cloudBlock + "_2", local: cloudBlock + "_" + local, upstream: cloudBlock + "_4", note: null },
                  { key: timeout, kind: "upstream-changed", needsResolution: false, base: "50", local: "50", upstream: "41", note: null },
                  { key: realtime, kind: "unchanged", needsResolution: false, base: realtime + "_1", local: realtime + "_1", upstream: realtime + "_1", note: null },
                ],
              } },
            { key: tamper, name: "Win - OIB - SC - Windows Security - D - Tamper Protection", kind: "added", comparison: null, blockers: [], choice: "include", resolutions: {}, unresolved: 0 },
            { key: bitlocker, name: "Win - OIB - SC - Device Security - D - BitLocker (OS Disk)", kind: "matched", blockers: [], choice: null, resolutions: {}, unresolved: 0,
              comparison: { blockers: [], fields: [], counts: { unchanged: 2 }, settings: [] } },
          ],
        })
        return { rebase: rebases[0] }
      }
      case "rebase-resolve": {
        const found = rebase(body.rebaseId)
        const [decision] = body.settings
        if (body.settings.length !== 1 || body.policies.length || decision.policyKey !== av || decision.settingKey !== cloudBlock || decision.choice !== "local") {
          throw new Error("Unexpected custom baseline fixture decision.")
        }
        found.entries[0].resolutions = { [cloudBlock]: "local" }
        found.entries[0].unresolved = 0
        Object.assign(found, { unresolved: 0, status: "ready", summary: "Every difference is resolved.", updatedAt: now() })
        return { rebase: found }
      }
      case "rebase-apply": {
        const found = rebase(body.rebaseId)
        if (found.status !== "ready") throw new Error("The custom baseline fixture rebase is not ready.")
        const current = latest()
        versionContent.push({ ...current, note: "Updated to OpenIntuneBaseline Windows v3.7.", timeout: 41, tamper: true, base: newBase, createdAt: now() })
        Object.assign(found, { status: "applied", toVersion: versionContent.length, summary: `Saved as version ${versionContent.length}.`, updatedAt: now() })
        return { baseline: baseline() }
      }
      default:
        throw new Error("Read-only custom baseline fixture forbids action: " + String(body.action))
    }
  }
}

/** @returns {FixtureBundle} */
export function loadCustomBaselinesFixture() {
  return extendReadOnlyFixture("/portal/baselines", installCustomBaselines)
}
