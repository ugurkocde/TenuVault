import { describe, it, expect, vi } from "vitest"
import { readAppBackupApps } from "../src/main/app-backup/inventory"
const tenant = "11111111-1111-1111-1111-111111111111"
describe("App Backup live inventory", () => {
  it("follows beta pages, ignores count, filters exact supported types and deduplicates", async () => {
    const app = { id: tenant, displayName: "Finance", publisher: "Contoso", "@odata.type": "#microsoft.graph.win32LobApp" }
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ value: [app, { ...app, "@odata.type": "#microsoft.graph.macOSLobApp" }], "@odata.count": 0, "@odata.nextLink": "https://graph.microsoft.com/beta/deviceAppManagement/mobileApps?$skiptoken=next" })).mockResolvedValueOnce(Response.json({ value: [app] }))
    const result = await readAppBackupApps(tenant, async () => "token", fetcher)
    expect(result.apps).toMatchObject([{ id: tenant, name: "Finance", publisher: "Contoso",version:null,icon:null }])
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
  it.each(["https://evil.test/beta/deviceAppManagement/mobileApps", "https://graph.microsoft.com/v1.0/deviceAppManagement/mobileApps", "https://graph.microsoft.com/beta/users"])("never sends credentials to an unexpected continuation %s", async next => {
    const fetcher = vi.fn(async () => Response.json({ value: [], "@odata.nextLink": next }))
    await expect(readAppBackupApps(tenant, async () => "token", fetcher)).rejects.toThrow("continuation")
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it("does not return a partial list after a later page fails", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ value: [], "@odata.nextLink": "https://graph.microsoft.com/beta/deviceAppManagement/mobileApps?$skiptoken=next" })).mockResolvedValueOnce(new Response("forbidden", { status: 403 }))
    await expect(readAppBackupApps(tenant, async () => "token", fetcher)).rejects.toThrow("HTTP 403")
  })
})

it("lists both macOS installer types with bundle versions alongside Win32", async () => {
  const rows = ["macOSPkgApp", "macOSDmgApp", "win32LobApp", "iosLobApp"].map((kind, i) => ({
    id: tenant.slice(0, -1) + i, displayName: kind, "@odata.type": `#microsoft.graph.${kind}`,
    primaryBundleVersion: "1.5", displayVersion: "2.0",
  }))
  const fetcher = vi.fn(async (_url: string | URL | Request) => Response.json({ value: rows }))
  const { apps } = await readAppBackupApps(tenant, async () => "token", fetcher)
  expect(apps.map(app => [app.appType, app.version])).toEqual([
    ["#microsoft.graph.macOSDmgApp", "1.5"], ["#microsoft.graph.macOSPkgApp", "1.5"], ["#microsoft.graph.win32LobApp", "2.0"],
  ])
  const url = new URL(String(fetcher.mock.calls[0]![0]))
  for (const app of apps) expect(url.searchParams.get("$filter")).toContain(`isof('${app.appType!.slice(1)}')`)
})
