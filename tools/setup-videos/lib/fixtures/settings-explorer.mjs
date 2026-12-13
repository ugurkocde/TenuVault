import { extendReadOnlyFixture } from "./batch-read-only.mjs"

/** @import { FixtureBundle, FixtureHandlers, FixtureRequest } from "../electron-host.mjs" */

// Serialized into Electron: keep every value inside the function.
/** @param {FixtureHandlers} handlers */
function installSettingsExplorer({ apiRoutes }) {
  const tenantId = "11111111-2222-4333-8444-555555555551"
  const clientId = "11111111-2222-4333-8444-555555555552"
  const scannedAt = "2026-12-09T10:00:00.000Z"
  const defender = "Defender"
  const antivirus = "Microsoft Defender Antivirus"
  const catalog = [
    { id: "device_vendor_msft_policy_config_defender_allowrealtimemonitoring", name: "Allow Realtime Monitoring",
      category: `${defender} › Real-time protection`,
      description: "Allows or disallows Microsoft Defender Antivirus real-time monitoring. Turning it off leaves files unscanned when they are opened or downloaded.",
      options: ["Not allowed. Turns off real-time monitoring.", "Allowed. Turns on and runs the real-time monitoring service."] },
    { id: "device_vendor_msft_policy_config_defender_allowbehaviormonitoring", name: "Allow Behavior Monitoring",
      category: `${defender} › Real-time protection`,
      description: "Allows or disallows Microsoft Defender Antivirus behavior monitoring.",
      options: ["Not allowed", "Allowed"] },
    { id: "device_vendor_msft_policy_config_defender_allowonaccessprotection", name: "Allow On Access Protection",
      category: `${defender} › Real-time protection`,
      description: "Allows or disallows scanning of files when they are accessed.",
      options: ["Not allowed", "Allowed"] },
    { id: "device_vendor_msft_policy_config_defender_realtimescandirection", name: "Real Time Scan Direction",
      category: `${defender} › Real-time protection`,
      description: "Controls which file activity real-time protection scans.",
      options: ["Monitor all files (bi-directional)", "Monitor incoming files", "Monitor outgoing files"] },
    { id: "device_vendor_msft_policy_config_defender_cloudblocklevel", name: "Cloud Block Level",
      category: `${defender} › Cloud protection`,
      description: "Sets how aggressively Microsoft Defender Antivirus blocks and scans suspicious files.",
      options: ["Not configured", "High", "High plus", "Zero tolerance"] },
    { id: "device_vendor_msft_policy_config_defender_allowcloudprotection", name: "Allow Cloud Protection",
      category: `${defender} › Cloud protection`,
      description: "Allows or disallows cloud-delivered protection.",
      options: ["Not allowed", "Allowed"] },
    { id: "user_vendor_msft_policy_config_defender_allowscriptscanning", name: "Allow Script Scanning (User)",
      category: `${defender} › Scanning`,
      description: "Allows or disallows script scanning for this user.",
      options: ["Not allowed", "Allowed"] },
    { id: "com.apple.managedclient.preferences_enforcementlevel", name: "Real-time protection (macOS)",
      category: `${antivirus} › Antivirus engine`,
      description: "Turns real-time protection on or off for Microsoft Defender on macOS.",
      options: ["Enabled", "Disabled"] },
    { id: "linux_mdatp_managed_antivirusengine_enablerealtimeprotection", name: "Enable real-time protection (Linux)",
      category: `${antivirus} › Antivirus engine`,
      description: "Turns real-time protection on or off for Microsoft Defender on Linux.",
      options: ["Enabled", "Disabled"] },
    { id: "device_vendor_msft_bitlocker_requiredeviceencryption", name: "Require Device Encryption",
      category: "BitLocker",
      description: "Requires BitLocker encryption on the device.",
      options: ["Disabled", "Enabled"] },
  ]
  const realtime = catalog[0].id
  const usage = {
    [realtime]: [
      { name: "Win - OIB - ES - Defender Antivirus - D - AV Configuration", assignment: "assigned", values: ["Allowed"],
        id: "policy-oib-defender-av", folder: "ConfigurationPolicies", oib: true },
      { name: "Contoso - Defender Antivirus - Pilot", assignment: "assigned", values: ["Allowed"],
        id: "policy-contoso-av-pilot", folder: "ConfigurationPolicies", oib: false },
      { name: "Contoso - Kiosk Exceptions", assignment: "unassigned", values: ["Not allowed"],
        id: "policy-contoso-kiosk", folder: "ConfigurationPolicies", oib: false },
    ],
    [catalog[4].id]: [
      { name: "Win - OIB - ES - Defender Antivirus - D - AV Configuration", assignment: "assigned", values: ["High"],
        id: "policy-oib-defender-av", folder: "ConfigurationPolicies", oib: true },
    ],
    [catalog[1].id]: [
      { name: "Win - OIB - ES - Defender Antivirus - D - AV Configuration", assignment: "assigned", values: ["Allowed"],
        id: "policy-oib-defender-av", folder: "ConfigurationPolicies", oib: true },
    ],
  }
  let scanned = false

  /** @param {FixtureRequest} request */
  function postBody(request) {
    if (request.method !== "POST" || !request.body) throw new Error("Expected a Settings Explorer fixture POST request.")
    return /** @type {Record<string, unknown>} */ (JSON.parse(new TextDecoder().decode(request.body)))
  }
  /** @param {Record<string, unknown>} body */
  function checkTenant(body) {
    if (body.tenantId !== tenantId) throw new Error("Unknown Settings Explorer fixture tenant.")
  }
  /** @param {string} id */
  function scopeOf(id) {
    if (id.startsWith("device_")) return "Device"
    if (id.startsWith("user_")) return "User"
    if (id.startsWith("com.apple.")) return "Apple"
    if (id.startsWith("linux_")) return "Linux"
    return null
  }

  apiRoutes["/api/oib"] = async request => {
    const body = postBody(request)
    switch (body.action) {
      case "settings-explorer-categories":
        return { available: true, categories: [...new Set(catalog.map(setting => setting.category))].sort() }
      case "settings-explorer-get":
        return catalog.find(setting => setting.id === body.id) ?? null
      case "settings-explorer-search": {
        const words = String(body.query ?? "").toLowerCase().split(/\s+/).filter(Boolean)
        if (body.configured) checkTenant(body)
        if (body.configured && !scanned) return { available: true, entries: [], total: 0, page: 0, scanned: false }
        const entries = catalog.filter(setting => {
          const text = [setting.name, setting.description, setting.category, setting.id].join(" ").toLowerCase()
          return words.every(word => text.includes(word))
            && (!body.category || setting.category === body.category)
            && (!body.scope || scopeOf(setting.id) === body.scope)
            && (!body.configured || Object.hasOwn(usage, setting.id))
        })
        if (body.page !== 0) throw new Error("The Settings Explorer fixture has one page.")
        return { available: true, entries, total: entries.length, page: 0, ...(body.configured ? { scanned: true } : {}) }
      }
      case "settings-explorer-usage": {
        checkTenant(body)
        const id = String(body.id)
        return scanned
          ? { scannedAt, partial: false, policies: Object.hasOwn(usage, id) ? usage[/** @type {keyof typeof usage} */ (id)] : [] }
          : { scannedAt: null, partial: false, policies: [] }
      }
      case "oib-conflict-scan":
        checkTenant(body)
        if (body.appId !== clientId) throw new Error("Unknown Settings Explorer fixture app.")
        // Leave the scan status on screen briefly, as a real scan would.
        await new Promise(resolve => setTimeout(resolve, 1800))
        scanned = true
        return { saved: true, scannedAt }
      default:
        throw new Error("Read-only Settings Explorer fixture forbids action: " + String(body.action))
    }
  }
}

/** @returns {FixtureBundle} */
export function loadSettingsExplorerFixture() {
  return extendReadOnlyFixture("/portal/settings-explorer", installSettingsExplorer)
}
