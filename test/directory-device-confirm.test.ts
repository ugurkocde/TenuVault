vi.hoisted(() => vi.stubGlobal("__TV_LAB_EXPANDED_ENTRA__", true))

import { describe, expect, it, vi } from "vitest"
import { DirectoryRestoreService } from "../src/main/restore/directory-service"
import { RecoveryAccounts } from "../src/main/restore/safety-resolvers"
import { ModuleSettings } from "../src/main/services/settings"
import { setObjectIdMapStore } from "../src/main/restore/object-id-map"
import { graphNotFound } from "./fixtures/directory-response"

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const tenant = id(1), app = id(2), admin = id(3), OLD = id(10), NEW = id(11)
const ZTDID = "[ZTDID]:3c88cfd1-6e15-4080-b92a-8bcf0ccf0f72"

describe("confirming a re-registered device", () => {
  it("settles its page so it no longer counts as an unfinished identity restore", async () => {
    const data = new Map<string, string>()
    const store = { partitioned: true as const, keys: () => [...data.keys()], get: (key: string) => data.get(key) ?? null, set: (key: string, value: string) => { data.set(key, value) }, delete: (key: string) => { data.delete(key) } }
    setObjectIdMapStore(store)
    const settings = new ModuleSettings(store)
    settings.setChoice(tenant, { entra: { access: "restore", areas: ["usersAndDevices", "groups"] } })
    const token = `h.${Buffer.from(JSON.stringify({ tid: tenant, oid: admin, appid: app, scp: "Device.Read.All Directory.Read.All Application.Read.All" })).toString("base64url")}.s`
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input)), path = url.pathname.replace(/^\/(v1\.0|beta)\//, "")
      if (path === "applications" || path === "servicePrincipals") return Response.json({ value: [{ id: id(path === "applications" ? 4 : 5), appId: app }] })
      if (path === "devices") return Response.json({ value: [{ id: NEW, deviceId: id(12), displayName: "Laptop", operatingSystem: "Windows", registrationDateTime: "2026-12-01T00:00:00Z" }] })
      return graphNotFound()
    })
    const connection = async () => ({ token, tenantId: tenant, clientId: app, userId: admin })
    const service = new DirectoryRestoreService(store, new RecoveryAccounts(store), connection, connection, fetcher as unknown as typeof fetch, () => [], settings)
    const request = { path: `backup/EntraDevices/${OLD}.json`, snapshot: { id: OLD, deviceId: id(12), displayName: "Laptop", physicalIds: [ZTDID] }, origin: "restore" as const }
    const page = await service.prepare(tenant, request, { stage: "object", exactMembers: false, exactOwners: false }, async () => ({}))
    expect(page.rows[0]!.review.deviceMatch).toMatchObject({ status: "matched", via: "ztdid" })
    expect((await service.unfinished(tenant)).pages).toHaveLength(1)
    const confirmed = await service.confirmDevice(tenant, { ...request, runId: page.runId }, undefined, { [page.rows[0]!.key]: ["device-match"] }, page.fingerprint)
    expect(confirmed).toMatchObject({ confirmed: true, sourceId: OLD, targetId: NEW })
    expect((await service.unfinished(tenant)).pages).toHaveLength(0)
  })
})
