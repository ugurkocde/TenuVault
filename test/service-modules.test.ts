import { describe, expect, it } from "vitest"
import { INTUNE_TYPES } from "../src/shared/intune/registry"
import { LEGACY_FOLDERS } from "../src/shared/intune/scope"
import { checkModules, MODULE_BY_ID, DEFAULT_SELECTION, disabledFolders, missingPermissions, MODULES, moduleForFolder, restorePermissionBlocker, writePermissionBlocker, type GrantedPermissions, type ServiceModule } from "../src/shared/services/modules"
import { grantedPermissions } from "../src/shared/services/token"
import { ModuleSettings } from "../src/main/services/settings"
import { servicesStatus } from "../src/main/services/status"
import { memoryStore } from "./helpers"

const token = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`
const delegated = (...scopes: string[]): GrantedPermissions => ({ kind: "delegated", permissions: new Set(scopes) })

/** The delegated permissions New-TenuVaultDesktopApp.ps1 grants by default. */
const SETUP_DEFAULT = [
  "User.Read", "Organization.Read.All", "Policy.Read.All",
  "DeviceManagementConfiguration.ReadWrite.All", "DeviceManagementApps.ReadWrite.All", "DeviceManagementServiceConfig.ReadWrite.All",
  "DeviceManagementScripts.ReadWrite.All", "DeviceManagementRBAC.ReadWrite.All", "DeviceManagementManagedDevices.Read.All",
]

const optionalIntune = MODULE_BY_ID.get("intune")!.areas.filter(area => area.optIn).flatMap(area => area.folders)

describe("Service modules", () => {
  it("puts every registry type in exactly one module area", () => {
    const owners = new Map<string, number>()
    for (const module of MODULES) for (const area of module.areas) for (const folder of area.folders) owners.set(folder, (owners.get(folder) ?? 0) + 1)
    for (const type of INTUNE_TYPES) expect(owners.get(type.folder), type.folder).toBe(1)
    // A folder without a registry type is one of a later Entra type.
    const backedUp = new Set(INTUNE_TYPES.map((type) => type.folder))
    for (const folder of owners.keys()) if (!backedUp.has(folder)) expect(["entra"], folder).toContain(moduleForFolder(folder)!.module.id)
    for (const id of ["intune", "conditionalAccess"]) for (const folder of MODULES.find((module) => module.id === id)!.areas.flatMap((area) => area.folders)) expect(backedUp.has(folder), folder).toBe(true)
  })

  it("reads delegated scopes and application roles from a token without verifying it", () => {
    expect(grantedPermissions(token({ scp: "User.Read Policy.Read.All" }))).toEqual({ kind: "delegated", permissions: new Set(["User.Read", "Policy.Read.All"]) })
    expect(grantedPermissions(token({ roles: ["Policy.Read.All", 7] }))).toEqual({ kind: "application", permissions: new Set(["Policy.Read.All"]) })
    for (const unreadable of [undefined, "", "opaque", "a.!!!.b", token({ aud: "x" })]) expect(grantedPermissions(unreadable)).toBeUndefined()
  })

  it("covers Intune backup and restore with the default setup, except restoring device categories", () => {
    const [intune] = checkModules(delegated(...SETUP_DEFAULT))
    expect(intune!.backup).toBe("ready")
    expect(intune!.restore).toBe("partial")
    const devices = intune!.areas.find((area) => area.folders.includes("DeviceCategories"))!
    expect(devices).toMatchObject({ backup: true, restore: false, missingRestore: [["DeviceManagementManagedDevices.ReadWrite.All"]] })
  })

  it("does not require restore permissions for the Cloud PKI inventory", () => {
    const permissions = delegated(...SETUP_DEFAULT, "DeviceManagementManagedDevices.ReadWrite.All", "DeviceManagementCloudCA.Read.All")
    const [intune] = checkModules(permissions, MODULES, { services: ["intune"], areas: { intune: ["cloudPki"] } })
    expect(intune).toMatchObject({ backup: "ready", restore: "ready" })
    expect(intune!.areas.find(area => area.label === "Cloud PKI")).toMatchObject({ backup: true, restore: false })
  })

  it("treats read-only consent as backup without restore, and names what is missing", () => {
    const [intune] = checkModules(delegated("DeviceManagementConfiguration.Read.All"))
    expect(intune!.backup).toBe("partial")
    expect(intune!.restore).toBe("missing")
    const apps = intune!.areas.find((area) => area.label === "Apps and app protection")!
    expect(apps.missingBackup).toEqual([["DeviceManagementApps.Read.All", "DeviceManagementApps.ReadWrite.All"]])
  })

  it("never blocks an Intune restore on the mapping: Graph stays the judge for a service without a token pre-check", () => {
    expect(moduleForFolder("deviceconfigurations")?.module.id).toBe("intune")
    expect(restorePermissionBlocker("DeviceConfigurations", delegated())).toBeUndefined()
    expect(restorePermissionBlocker("DeviceConfigurations", undefined)).toBeUndefined()
  })

  it("blocks an unsupported folder in a write batch with the restore message", () => {
    const granted = delegated(...SETUP_DEFAULT)
    const folder = "EntraDevices"
    const message = restorePermissionBlocker(folder, granted)
    expect(message).toMatch(/cannot be restored through Microsoft Graph/)
    expect(writePermissionBlocker(["DeviceConfigurations", folder], granted)).toBe(message)
  })

  it.each(["EntraDevices", "UnmappedFolder"])("blocks writes to %s when permissions are unknown", (folder) => {
    expect(writePermissionBlocker([folder], undefined)).toMatch(/could not verify the permissions/)
    expect(writePermissionBlocker([], undefined)).toBeUndefined()
  })

  it("leaves Windows 365 and Cloud PKI out of Intune backups for a tenant that has made no choice", () => {
    expect(DEFAULT_SELECTION.services).toEqual(["intune"])
    expect(disabledFolders(DEFAULT_SELECTION).slice(optionalIntune.length, optionalIntune.length + 3)).toEqual(["NamedLocations", "AuthenticationStrengths", "ConditionalAccessPolicies"])
    expect(disabledFolders(DEFAULT_SELECTION)).toEqual([...optionalIntune, ...MODULES.filter(module => module.id !== "intune").flatMap(module => module.areas.flatMap(area => area.folders))])
    for (const type of INTUNE_TYPES.filter(type => moduleForFolder(type.folder)?.module.id === "intune")) {
      expect(disabledFolders(DEFAULT_SELECTION).includes(type.folder)).toBe(optionalIntune.includes(type.folder))
    }
  })

  it("leaves out the folders of a service that is off, and of an opt-in area that is off", () => {
    const foldersOf = (...ids: string[]) => MODULES.filter((module) => ids.includes(module.id)).flatMap((module) => module.areas.flatMap((area) => area.folders))
    expect(disabledFolders({ services: ["conditionalAccess"] })).toEqual(foldersOf("intune", "entra"))
    expect(disabledFolders({ services: ["conditionalAccess"] }).slice(0, foldersOf("intune").length)).toEqual(foldersOf("intune"))
    // With every service on, only the opt-in areas nobody turned on are left out.
    const entra = MODULES.find((module) => module.id === "entra")!
    const optIn = entra.areas.filter((area) => area.optIn)
    expect(optIn.map((area) => area.id)).toEqual(["groups", "usersAndDevices"])
    expect(disabledFolders({ services: ["intune", "conditionalAccess", "entra"] })).toEqual([...optionalIntune, ...optIn.flatMap((area) => area.folders)])
    expect(disabledFolders({ services: ["intune", "conditionalAccess", "entra"], areas: { intune: ["windows365", "cloudPki"], entra: optIn.map((area) => area.id) } })).toEqual([])
    // An opt-in area follows its own switch, not only its service.
    expect(disabledFolders({ services: ["entra"] })).toContain("Groups")
    expect(disabledFolders({ services: ["entra"], areas: { entra: ["groups"] } })).not.toContain("Groups")
    expect(disabledFolders({ services: [], areas: { entra: ["groups"] } })).toContain("Groups")
  })

  it("gives every area a key that is unique within its service", () => {
    for (const module of MODULES) expect(new Set(module.areas.map((area) => area.id)).size, module.id).toBe(module.areas.length)
  })
})

/** Folder names that are taken: a second owner would mix two services' files in one backup folder. */
function folderCollisions(modules: readonly ServiceModule[]): string[] {
  // Backups made before 0.6 hold these folders; DeviceCompliancePolicies is the name older backups used for compliance policies.
  const taken = new Set([...INTUNE_TYPES.filter(type => ["intune", "conditionalAccess"].includes(moduleForFolder(type.folder)!.module.id)).map((type) => type.folder), ...LEGACY_FOLDERS, "DeviceCompliancePolicies"].map((folder) => folder.toLowerCase()))
  const seen = new Set<string>()
  const collisions: string[] = []
  for (const module of modules) {
    for (const folder of module.areas.flatMap((area) => area.folders)) {
      const key = folder.toLowerCase()
      const reusesOlder = (module.id === "entra") && taken.has(key)
      if (seen.has(key) || reusesOlder) collisions.push(`${module.id}/${folder}`)
      seen.add(key)
    }
  }
  return collisions
}

describe("Folder names across services", () => {
  it("are unique without case, and the new services take no folder an existing type or an older backup uses", () => {
    expect(folderCollisions(MODULES)).toEqual([])
  })

  it("would catch a new service reusing RoleDefinitions or Branding in another case", () => {
    const withFolders = (id: string, folders: string[]) => MODULES.map((module) => (module.id === id ? { ...module, areas: [{ ...module.areas[0]!, folders }] } : module))
    expect(folderCollisions(withFolders("entra", ["roleDefinitions"]))).toEqual(["entra/roleDefinitions"])
    expect(folderCollisions(withFolders("entra", ["BRANDING"]))).toEqual(["entra/BRANDING"])
    expect(folderCollisions(withFolders("entra", ["devicecompliancepolicies"]))).toEqual(["entra/devicecompliancepolicies"])
    // Two new services may not share a folder either.
    const both = MODULES.map((module) => (module.id !== "intune" ? { ...module, areas: [{ ...module.areas[0]!, folders: ["Shared"] }] } : module))
    expect(folderCollisions(both)).toEqual(["entra/Shared"])
  })
})

describe("Module settings", () => {
  it("keeps Intune on until the admin turns it off, and refuses a service it does not know", () => {
    const settings = new ModuleSettings(memoryStore())
    expect(settings.get("Tenant").intune).toEqual({ enabled: true, connection: "default", access: "backup", areas: { windows365: false, cloudPki: false } })
    expect(settings.set("tenant", "intune", false).intune.enabled).toBe(false)
    expect(() => settings.set("tenant", "unknown", true)).toThrow(/turned on or off/)
    expect(() => settings.set("tenant", "intune", "no")).toThrow(/turned on or off/)
  })

  it("survives an unreadable saved value", () => {
    const store = memoryStore()
    store.set("services.modules", "{not json")
    expect(new ModuleSettings(store).selection("tenant").services).toEqual(["intune"])
  })
})

describe("Services status", () => {
  it("counts Windows 365 permissions for Intune only when its switch is on", async () => {
    const settings = new ModuleSettings(memoryStore())
    const check = async () => (await servicesStatus("tenant", settings, async () => ({
      accessToken: token({ scp: SETUP_DEFAULT.join(" ") }),
    }))).modules.find(module => module.id === "intune")!.check!
    const off = await check()
    expect(off.backup).toBe("ready")
    expect(off.areas.some(area => area.label === "Windows 365")).toBe(false)
    settings.setArea("tenant", "intune", "windows365", true)
    expect(settings.selection("tenant").areas?.intune).toEqual(["windows365"])
    const on = await check()
    expect(on.backup).toBe("partial")
    expect(on.areas.find(area => area.label === "Windows 365")).toMatchObject({
      backup: false, restore: false, missingBackup: [["CloudPC.Read.All", "CloudPC.ReadWrite.All"]],
    })
    settings.setArea("tenant", "intune", "windows365", false)
    expect(await check()).toEqual(off)
  })

  it("checks the token TenuVault holds and only refreshes it when asked", async () => {
    const calls: boolean[] = []
    const graph = async (force: boolean) => {
      calls.push(force)
      return { accessToken: token({ scp: SETUP_DEFAULT.join(" "), iat: 1_800_000_000 }) }
    }
    const status = await servicesStatus("tenant", new ModuleSettings(memoryStore()), graph)
    expect(status.checkedAt).toBe(new Date(1_800_000_000_000).toISOString())
    expect(status.modules.find((module) => module.id === "intune")).toMatchObject({ enabled: true, check: { backup: "ready" } })
    await servicesStatus("tenant", new ModuleSettings(memoryStore()), graph, true)
    expect(calls).toEqual([false, true])
  })

  it("reports a sign-in problem instead of failing", async () => {
    const status = await servicesStatus("tenant", new ModuleSettings(memoryStore()), async () => { throw new Error("Sign in again to continue.") })
    expect(status.error).toBe("Sign in again to continue.")
    expect(status.modules.every((module) => module.check === null)).toBe(true)
  })
})

describe("Messages that lead to Services and permissions", () => {
  it("links the card's name and leaves other messages as text", async () => {
    const { createElement } = await import("react")
    const { renderToStaticMarkup } = await import("react-dom/server")
    const { MemoryRouter } = await import("react-router-dom")
    const { LinkedMessage } = await import("../src/portal/components/linked-message")
    const render = (text: string) => renderToStaticMarkup(createElement(MemoryRouter, null, createElement(LinkedMessage, { text })))
    expect(render("Restoring needs a permission. Services and permissions shows how to add it.")).toBe(
      'Restoring needs a permission. <a class="font-medium underline underline-offset-2" href="/portal/settings?section=services" data-discover="true">Services and permissions</a> shows how to add it.',
    )
    expect(render("Created a [Restored] copy")).toBe("Created a [Restored] copy")
    // An error of Microsoft Graph can name a policy like the card.
    for (const text of ["Policy Services and permissions was refused", "Policy Services and permissions in Settings Pilot was refused"]) expect(render(text)).toBe(text)
  })

  it("links the card and not a policy with its name in every language", async () => {
    const { createElement } = await import("react")
    const { renderToStaticMarkup } = await import("react-dom/server")
    const { MemoryRouter } = await import("react-router-dom")
    const { LinkedMessage } = await import("../src/portal/components/linked-message")
    const { setLanguage, uiKnown } = await import("../src/renderer/lib/i18n")
    try {
      for (const language of ["de", "fr", "es", "nl", "tr"] as const) {
        setLanguage(language)
        const page = uiKnown("Services and permissions")
        const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(LinkedMessage, {
          text: `Microsoft refused to change Entra Conditional Access (Policy ${page} was refused). The TenuVault app registration needs the Policy.ReadWrite.ConditionalAccess permission with admin consent, and your account an admin role that may change it: Security Administrator. Services and permissions in Settings shows what is missing.`,
        })))
        expect(html, language).not.toContain("needs the")
        expect(html.match(/<a /g), language).toHaveLength(1)
        expect(html, language).toContain(`>${page}</a>`)
        expect(html.indexOf(page), language).toBeLessThan(html.indexOf("<a "))
        expect(html).not.toMatch(/[\ue000-\ue003]/)
      }
    } finally {
      setLanguage("en")
    }
  })
})

describe("The fix offered on Services and permissions", () => {
  it("names the read permission too when backup is not ready, as the fewest permissions that close every gap", async () => {
    const [, conditionalAccess] = checkModules({ kind: "delegated", permissions: new Set(["Policy.ReadWrite.ConditionalAccess"]) })
    expect(missingPermissions({ check: conditionalAccess! })).toEqual([["Policy.Read.All"]])
    const [, readOnly] = checkModules({ kind: "delegated", permissions: new Set() })
    // Every other group contains one of these two, so granting both closes every gap.
    expect(missingPermissions({ check: readOnly! })).toEqual([["Policy.Read.All"], ["Policy.ReadWrite.ConditionalAccess"]])
    // Alternatives that no smaller group covers are kept as they are.
    const [, strengthsOnly] = checkModules({ kind: "delegated", permissions: new Set(["Policy.Read.All"]) })
    expect(missingPermissions({ check: strengthsOnly! })).toEqual([["Policy.ReadWrite.ConditionalAccess"]])
  })
})
