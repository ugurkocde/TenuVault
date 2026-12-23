import { describe, expect, it } from "vitest"
import { Restorer, type GraphCall } from "../src/portal/lib/policies/graph-restore"
import { readObject } from "../src/shared/intune/read"
import { INTUNE_TYPES, restoreOrder, typeForFolder, type Item } from "../src/shared/intune/registry"
import { buildRestorePlan, buildUpdatePlan } from "../src/shared/intune/restore-plan"
import { fixture, jwt, refusal, scriptedGraph } from "./helpers/backup-fixture"

const config = typeForFolder("MicrosoftTunnelConfigurations")!
const site = typeForFolder("MicrosoftTunnelSites")!
const remote = typeForFolder("RemoteHelpSettings")!
const windows = typeForFolder("WindowsDataProcessorSettings")!
const configuration = { id: "original", displayName: "VPN", ipv6Network: null, routeIncludes: ["route"], routeExcludes: [], disableUdpConnections: false }
const reference = { id: "original", displayName: "VPN" }
const snapshot = { id: "site", displayName: "Office", microsoftTunnelConfiguration: reference }
const siteFile = "backup/MicrosoftTunnelSites/site.json"
const configFile = "backup/MicrosoftTunnelConfigurations/config.json"
const reader = (body: Item) => ({ get: async () => body, list: async () => [] })

describe("Microsoft Tunnel", () => {
  it("keeps nulls and current route properties on both writes and omits the changing and deprecated fields", async () => {
    const raw = { ...configuration, lastUpdateDateTime: "today", routesInclude: ["route"], routesExclude: [] }
    expect(await readObject(config, raw.id, reader(raw))).toEqual(configuration)
    const { id: _id, ...payload } = configuration
    expect(buildRestorePlan(config, raw).create.body).toEqual(payload)
    expect(buildUpdatePlan(config, raw, raw.id, {})[0]?.body).toEqual(payload)
  })

  it("expands a single configuration and keeps only its reference", async () => {
    const raw = { ...snapshot, upgradeAvailable: true, microsoftTunnelConfiguration: configuration }
    const saved = await readObject(site, "site", {
      ...reader(raw),
      get: async path => {
        expect(path).toBe("deviceManagement/microsoftTunnelSites/site?$expand=microsoftTunnelConfiguration")
        return raw
      },
    })
    expect(saved).toEqual(snapshot)
    expect(buildUpdatePlan(site, raw, "site", {})[0]?.body).toEqual({
      displayName: "Office", microsoftTunnelConfiguration: { "@odata.type": "#microsoft.graph.microsoftTunnelConfiguration", id: "original" },
    })
    expect(() => buildRestorePlan(site, { displayName: "Office" })).toThrow(/configuration/)
  })

  it.each(["copy", "replace"] as const)("uses the recreated configuration in a site during %s", async mode => {
    expect(restoreOrder([siteFile, configFile])).toEqual([configFile, siteFile])
    const writes: Item[] = []
    const graph: GraphCall = async (method, path, body) => {
      if (method === "GET") return path.startsWith(site.path) ? { status: 200, body: { ...snapshot, displayName: "Changed" } } : { status: 404, body: {} as Item }
      writes.push(body!)
      return { status: 201, body: { id: "new" } }
    }
    const restore = new Restorer(graph, { mode, assignments: false })
    expect(await restore.restore(configFile, configuration)).toMatchObject({ success: true, policyId: "new" })
    expect(await restore.restore(siteFile, snapshot)).toMatchObject({ success: true, action: mode === "copy" ? "created" : "updated" })
    expect(writes[1]?.microsoftTunnelConfiguration).toEqual({ "@odata.type": "#microsoft.graph.microsoftTunnelConfiguration", id: "new" })
  })

  it.each([404, 403, 500, 200])("refuses an unverified configuration (%i) before writing", async status => {
    const graph: GraphCall = async method => {
      expect(method).toBe("GET")
      return { status, body: { id: "different" } }
    }
    const result = await new Restorer(graph, { mode: "copy", assignments: false }).restore(siteFile, snapshot)
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("Tunnel configuration") })
  })
})

describe("Tenant settings", () => {
  it("writes only the three Remote Help settings at the singleton path and never writes Windows consent", async () => {
    const settings = { remoteAssistanceState: "disabled", allowSessionsToUnenrolledDevices: false, blockChat: true }
    const saved = await readObject(remote, "", reader({ ...settings, other: true }))
    expect(saved).toEqual({ ...settings, id: remote.singleton!.id })
    expect(buildUpdatePlan(remote, { ...saved, other: true }, "unused", {})).toEqual([
      { method: "PATCH", path: "deviceManagement/remoteAssistanceSettings", body: settings, kind: "content" },
    ])
    expect(() => buildRestorePlan(remote, saved)).toThrow()
    expect(() => buildRestorePlan(windows, {})).toThrow(/consent/)
    expect(() => buildUpdatePlan(windows, {}, "", {})).toThrow(/consent/)
  })

  it.each([
    ["Forbidden", "RemoteAssistService refused access", "Complete"],
    ["Forbidden", "Access denied", "Incomplete"],
    ["accessDenied", "RemoteAssistService refused access", "Incomplete"],
  ])("classifies only the Remote Help license response as unavailable (%s, %s)", async (code, message, coverage) => {
    const scope = { excluded: INTUNE_TYPES.filter(t => t !== remote && t !== windows).map(t => t.folder) }
    const run = fixture(scriptedGraph({ [`/beta/${remote.path}`]: refusal(403, code, message) }), {
      getToken: async () => jwt({ scp: "DeviceManagementConfiguration.Read.All DeviceManagementServiceConfig.Read.All" }),
    })
    const result = await run.run({ scope })
    const manifest = await run.manifest(result)
    expect(manifest.Coverage).toBe(coverage)
    expect(manifest.Outcomes).toContainEqual(expect.objectContaining({
      Folder: remote.folder, Outcome: "skipped", Cause: coverage === "Complete" ? "license" : "role",
    }))
  })
})
