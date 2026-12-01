import { readFileSync } from "node:fs"
import { transformSync } from "esbuild"
import { describe, expect, it } from "vitest"
import { ConnectionCapabilities } from "../src/main/auth/connection-capabilities"
import { connectionChoice } from "../src/main/auth/connection-coverage"
import { ModuleSettings } from "../src/main/services/settings"
import { admittedPermissionPacks, resourcePackScopes, servicePack, tenantPermissionPacks } from "../src/shared/services/permission-packs"
import { TENUVAULT_CLIENT_ID, type TenantConnection } from "../src/shared/tenant-connection"

const TENANT = "8c6f2b1e-4d3a-4f7b-9e21-6a5d0c3b7f14"
const NOW = "2026-11-29T12:00:00.000Z"
const PACK_REQUIRED = "This tenant has no restore access for this service yet. Choose Add access in the restore or deployment review, then try again."
const jwt = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`
const NO_FEATURES = { azure: false, audit: false }
const backupScopes = resourcePackScopes(tenantPermissionPacks({ intune: { access: "backup" } }, NO_FEATURES), "graph")
// A tenant switched to the TenuVault app on an earlier 0.6 build, which read a missing Intune level as restore.
const earlierBuild = resourcePackScopes(tenantPermissionPacks({ intune: { access: "restore" } }, NO_FEATURES), "graph")

/** The packs and capabilities exactly as the main process wires them, with the tenant's stored choice. */
function wired(graphScopes: string[]) {
  const main = readFileSync(new URL("../src/main/index.ts", import.meta.url), "utf8")
  const slice = (from: string, to: string) => main.slice(main.indexOf(from), main.indexOf(to, main.indexOf(from)))
  const source = [
    slice("  const capabilities = new ConnectionCapabilities(", "  const auth: AuthManager"),
    slice("  const packFeatures = ", "  const consentPlan = "),
  ].join("\n")
  const saved = new Map<string, string>()
  const moduleSettings = new ModuleSettings({ get: key => saved.get(key) ?? null, set: (key, value) => { saved.set(key, value) }, delete: key => { saved.delete(key) } })
  // The 0.5.x tenant stored no level, which now reads as backup.
  moduleSettings.setChoice(TENANT, { intune: { access: "backup" } })
  const record: TenantConnection = { version: 1, clientId: TENUVAULT_CLIENT_ID, method: "tenuvaultApp", origin: "legacy", createdAt: NOW, updatedAt: NOW, graphScopes }
  const context = {
    ConnectionCapabilities, connectionChoice, tenantPermissionPacks, admittedPermissionPacks, moduleSettings,
    connections: { get: () => record }, license: { tenuvaultAppEnabled: async () => true, connectMethodEnabledNow: () => true },
    tenantProfile: () => null, records: { list: () => [] }, DOMAINS: { notificationAuditWatch: "watch" }, LOCAL_STORAGE_PREFIX: "tvlocal-",
  }
  return new Function(...Object.keys(context), `${transformSync(source, { loader: "ts" }).code}\nreturn { capabilities, currentPacks, admittedPacks }`)(...Object.values(context)) as {
    capabilities: ConnectionCapabilities
    currentPacks: (tenant: string) => ReturnType<typeof tenantPermissionPacks>
    admittedPacks: (tenant: string) => ReturnType<typeof tenantPermissionPacks>
  }
}

async function write(capabilities: ConnectionCapabilities, scopes: string[], path = "deviceManagement/configurationPolicies") {
  const url = new URL(`https://graph.microsoft.com/beta/${path}`)
  const token = jwt({ tid: TENANT, azp: TENUVAULT_CLIENT_ID, scp: scopes.join(" ") })
  const authorization = await capabilities.authorizeRequest(url, url, { method: "POST", headers: { Authorization: `Bearer ${token}` } }, TENANT)
  authorization?.beforeDispatch?.()
}

describe("restore packs the TenuVault app already holds", () => {
  it("lets a tenant that consented to the restore pack on an earlier build write at backup level, without a new prompt", async () => {
    const { capabilities, currentPacks, admittedPacks } = wired(earlierBuild)
    // Sign-in and the Settings > Sign-in consent still ask for backup only.
    expect(currentPacks(TENANT).map(pack => pack.id)).toEqual(["basics", "intune-backup"])
    expect(admittedPacks(TENANT).map(pack => pack.id)).toEqual(["basics", "intune-backup", "intune-restore"])
    await expect(write(capabilities, earlierBuild)).resolves.toBeUndefined()
    // Only the held pack is admitted: a write to another service still needs its own restore access.
    await expect(write(capabilities, earlierBuild, "identity/conditionalAccess/policies")).rejects.toThrow(PACK_REQUIRED)
  })

  it("admits no restore pack with a scope that is not held, so the first restore still asks for it", async () => {
    const partial = earlierBuild.filter(scope => scope !== "DeviceManagementConfiguration.ReadWrite.All")
    for (const scopes of [backupScopes, partial]) {
      const { capabilities, admittedPacks } = wired(scopes)
      expect(admittedPacks(TENANT).map(pack => pack.id)).toEqual(["basics", "intune-backup"])
      await expect(write(capabilities, [...scopes, "DeviceManagementConfiguration.ReadWrite.All"])).rejects.toThrow(PACK_REQUIRED)
    }
  })

  it("leaves a tenant at restore level and its packs unchanged", () => {
    const choice = { intune: { access: "restore" as const } }
    expect(admittedPermissionPacks(choice, NO_FEATURES, earlierBuild)).toEqual(tenantPermissionPacks(choice, NO_FEATURES))
    expect(admittedPermissionPacks({ intune: { access: "backup" } }, NO_FEATURES, earlierBuild).at(-1)).toEqual(servicePack("intune", "restore"))
  })
})
