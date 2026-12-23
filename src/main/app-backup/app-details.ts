import { readMacContentFile } from "./macos-content"
import { macAppScripts, macAppSettings, object, script } from "./app-settings"
import { isInstallerType, isMacInstaller, WIN32 } from "../../shared/app-sources/installers"
import type { IntuneAppAssignment, IntuneAppDetails } from "../../shared/app-sources/types"
import { sourceTenant } from "../app-sources/store"
import { appMetadataGet, appText, appIcon, appDate } from "./graph-read"

async function collection(url: string, token: string, fetchImpl: typeof fetch): Promise<unknown[]> {
  const result: unknown[] = [], seen = new Set<string>(), root = new URL(url).pathname
  while (url) {
    const path = new URL(url)
    if (path.pathname !== root || seen.has(url) || seen.size >= 20) throw new Error("Intune returned an invalid detail continuation.")
    seen.add(url)
    const body = await appMetadataGet(url, token, fetchImpl)
    if (!Array.isArray(body.value)) throw new Error("Intune returned an invalid detail list.")
    result.push(...body.value)
    if (result.length > 2000) throw new Error("Intune detail list exceeded its limit.")
    if (body["@odata.nextLink"] !== undefined && typeof body["@odata.nextLink"] !== "string") throw new Error("Intune returned an invalid detail continuation.")
    url = body["@odata.nextLink"] as string ?? ""
  }
  return result
}

export async function readAppBackupDetails(tenant: string, appId: string, tokenForTenant: (tenant: string) => Promise<string>, fetchImpl: typeof fetch): Promise<IntuneAppDetails> {
  const id = sourceTenant(appId), token = await tokenForTenant(sourceTenant(tenant))
  if (!token) throw new Error("Reconnect this tenant's Microsoft session to read app details.")
  const base = `https://graph.microsoft.com/beta/deviceAppManagement/mobileApps/${id}`
  // Graph rejects a single-app projection containing casts to sibling app types.
  const row = await appMetadataGet(base, token, fetchImpl)
  const appType = row["@odata.type"]
  if (!isInstallerType(appType) || sourceTenant(row.id) !== id || typeof row.displayName !== "string") throw new Error("This is not a supported installer in the selected tenant.")
  const experience = object(row.installExperience), scripts = macAppScripts(row)
  const rules: IntuneAppDetails["rules"] = []
  for (const raw of appType === WIN32 && Array.isArray(row.rules) ? row.rules.slice(0,100) : []) {
    const rule = object(raw), type = appText(rule["@odata.type"], 150).replace("#microsoft.graph.win32LobApp", ""), purpose = appText(rule.ruleType, 40)
    if (type.includes("PowerShellScript") && scripts.length < 8) scripts.push(script(rule, purpose === "requirement" ? "requirement" : "detection"))
    const properties: Record<string, string | number | boolean | null> = Object.create(null)
    for (const [name, value] of Object.entries(rule).slice(0,30)) {
      if (["@odata.type", "scriptContent", "content"].includes(name)) continue
      if (typeof value === "string") properties[name] = value.slice(0,4096)
      else if (typeof value === "boolean" || typeof value === "number" || value === null) properties[name] = value
    }
    rules.push({ type, purpose, properties })
  }
  let scriptWarning: string | null = null, assignments: IntuneAppAssignment[] | null = null, assignmentWarning: string | null = null
  let macContentVersion: string | null = null
  let packageBytes = typeof row.size === "number" && Number.isSafeInteger(row.size) && row.size >= 0 ? row.size : null
  await Promise.all([
    (async () => {
      if (!isMacInstaller(appType)) return
      // The app size is encrypted. Only report an installer size verified against its committed file.
      packageBytes = null
      try {
        const file = await readMacContentFile(row, token, fetchImpl)
        packageBytes = file.size
        macContentVersion = appText(row.committedContentVersion, 20)
      } catch { /* File access can be denied independently of app and assignment reads. */ }
    })(),
    (async () => {
      if (appType !== WIN32) return
      const references = [[row.activeInstallScript,"install"], [row.activeUninstallScript,"uninstall"]] as const
      if (!references.some(([ref]) => typeof object(ref).targetId === "string")) return
      try {
        const version = appText(row.committedContentVersion, 100)
        if (!/^[0-9]+$/.test(version)) throw new Error("The app has no readable committed script version.")
        const rows = await collection(`${base}/microsoft.graph.win32LobApp/contentVersions/${version}/scripts`, token, fetchImpl)
        for (const [ref, kind] of references) {
          const target = object(ref).targetId
          if (typeof target !== "string") continue
          const found = rows.find(raw => object(raw).id === target)
          if (!found) { scripts.push({ id: "", name: `${kind} script`, kind, content: null, signatureCheck: null, runAs32Bit: null }); scriptWarning = "An active script was not returned by Intune." }
          else scripts.push(script(found, kind))
        }
      } catch (error) { scriptWarning = error instanceof Error ? error.message : "Install scripts could not be read." }
    })(),
    (async () => {
      try {
        assignments = (await collection(`${base}/assignments`, token, fetchImpl)).map(raw => {
          const item = object(raw), target = object(item.target)
          return { intent: appText(item.intent, 100), target: appText(target["@odata.type"], 150).replace("#microsoft.graph.", ""), groupId: appText(target.groupId, 100) || null, filterId: appText(target.deviceAndAppManagementAssignmentFilterId, 100) || null, filterType: appText(target.deviceAndAppManagementAssignmentFilterType, 100) || null }
        })
      } catch (error) { assignmentWarning = error instanceof Error ? error.message : "Assignments could not be read." }
    })()
  ])
  if (!scriptWarning && scripts.some(item => item.content === null)) scriptWarning = "One or more scripts have unavailable content or an unsupported text encoding. They cannot be downloaded."
  return {
    appType, ...(isMacInstaller(appType) ? { mac: macAppSettings(row), macContentVersion } : {}),
    id, name: appText(row.displayName,300), publisher: appText(row.publisher,300), version: appText(appType === WIN32 ? row.displayVersion : row.primaryBundleVersion,200) || null, icon: appIcon(row.largeIcon), modifiedAt: appDate(row.lastModifiedDateTime), installContext: appText(experience.runAsAccount,40) || null,
    description: appText(row.description,32768), createdAt: appDate(row.createdDateTime), fileName: appText(row.fileName,300) || null, packageBytes,
    installCommand: appText(row.installCommandLine) || null, uninstallCommand: appText(row.uninstallCommandLine) || null, restartBehavior: appText(experience.deviceRestartBehavior,100) || null, maxRunTimeMinutes: typeof experience.maxRunTimeInMinutes === "number" ? experience.maxRunTimeInMinutes : null,
    scripts, scriptWarning, assignments, assignmentWarning, rules
  }
}
