import { describe, expect, it, vi } from "vitest"
import { ApiHost, type RouteModule } from "../src/main/api/host"
import { asAdministrator, executionMetadata } from "../src/main/api/execution-metadata"
import { ConnectionCapabilities } from "../src/main/auth/connection-capabilities"
import { BackupEngine, type BackupRequest, type RunTokens } from "../src/main/backup/engine"
import { featureAccess } from "../src/main/features/recovery"
import { INTERNAL_API_ORIGIN, RESOURCE_SCOPES } from "../src/shared/constants"
import type { TenantRecords } from "../src/main/features/records"

const A = "11111111-1111-1111-1111-111111111111"
const B = "22222222-2222-2222-2222-222222222222"
const READER = "44444444-4444-4444-4444-444444444444"
const post = (path: string, body: unknown) => new Request(INTERNAL_API_ORIGIN + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
const seen = () => ({ administrator: [...executionMetadata.getStore()?.administrator ?? []], prefers: executionMetadata.getStore()?.prefersAdministrator === true })

describe("which identity a request gets", () => {
  function host(routes: Record<string, RouteModule>) {
    const release = vi.fn()
    const hold = vi.fn<(tenants: readonly string[]) => () => void>(() => release)
    return { api: new ApiHost({ routes, holdAdministrator: hold }), hold, release }
  }

  it("marks only the tenants a request changes, and holds their sign-in until it ended", async () => {
    const route = vi.fn(async () => Response.json(seen()))
    const { api, hold, release } = host({ "/api/restore-backup": { POST: route }, "/api/detect-drifts": { POST: route }, "/api/restore-preview": { POST: route } })
    const restore = await (await api.dispatch(post("/api/restore-backup", { tenantId: A, targetTenants: [{ tenantId: B }] }))).json()
    expect(restore).toEqual({ administrator: [B], prefers: false })
    expect(hold).toHaveBeenLastCalledWith([B])
    expect(release).toHaveBeenCalledOnce()
    expect(await (await api.dispatch(post("/api/detect-drifts", { tenantId: A }))).json()).toEqual({ administrator: [], prefers: false })
    expect(await (await api.dispatch(post("/api/restore-preview", { tenantId: A }))).json()).toEqual({ administrator: [], prefers: true })
  })

  it("releases the sign-in when the change fails", async () => {
    const { api, release } = host({ "/api/restore-backup": { POST: async () => { throw new Error("failed") } } })
    expect((await api.dispatch(post("/api/restore-backup", { tenantId: A }))).status).toBe(500)
    expect(release).toHaveBeenCalledOnce()
  })

  it("keeps the admin for what a change asks the app's own routes to do, such as the backup before it", async () => {
    const inner: { api?: ApiHost } = {}
    const { api } = host({
      "/api/promotion": { POST: async () => inner.api!.dispatch(post("/api/backup/start", { tenantId: A })) },
      "/api/backup/start": { POST: async () => Response.json(seen()) },
    })
    inner.api = api
    expect(await (await api.dispatch(post("/api/promotion", { tenantId: A, action: "apply" }))).json()).toMatchObject({ administrator: [A] })
    expect(await (await api.dispatch(post("/api/backup/start", { tenantId: A }))).json()).toMatchObject({ administrator: [] })
  })

  it("cannot be chosen by the request body", async () => {
    const { api } = host({ "/api/detect-drifts": { POST: async () => Response.json(seen()) } })
    expect(await (await api.dispatch(post("/api/detect-drifts", { tenantId: A, administrator: [A], prefersAdministrator: true }))).json()).toEqual({ administrator: [], prefers: false })
  })

  it("asks for the admin's token whenever a feature journals its writes, also for a renewed token", async () => {
    const asked: string[][] = []
    const access = featureAccess({
      license: { requireEntitlement: async () => "pro", requireRecovery: async () => "pro" }, records: {} as TenantRecords,
      signedInClient: () => READER, tenantProfile: () => null, dispatch: async () => new Response(),
      tokenFor: async () => { asked.push(seen().administrator); return { accessToken: `token-${asked.length}` } },
      fetch: async () => new Response("{}", { status: asked.length > 1 ? 200 : 401 }),
    })
    await access.graph(A)
    expect(asked).toEqual([[]])
    asked.length = 0
    const graph = await access.graph(A, { journal: true })
    await graph("GET", "deviceManagement/configurationPolicies").catch(() => undefined)
    expect(asked.length).toBeGreaterThan(1)
    expect(asked.every((tenants) => tenants.join() === A)).toBe(true)
  })

  it("adds a tenant to the work around it without losing the others", () => {
    expect(asAdministrator(A, () => asAdministrator(B.toUpperCase(), () => seen().administrator))).toEqual([A, B])
    expect(executionMetadata.getStore()).toBeUndefined()
  })
})

describe("the app's token", () => {
  const capabilities = new ConnectionCapabilities(() => ({ version: 1, method: "ownApp", origin: "wizard", clientId: B, createdAt: "", updatedAt: "" }))
  capabilities.bindReaderToken(A, READER, RESOURCE_SCOPES.graph, "app-token")
  const ask = (method: string, path = "/beta/deviceManagement/configurationPolicies", body?: string) =>
    capabilities.authorizeRequest(new URL(`https://graph.microsoft.com${path}`), `https://graph.microsoft.com${path}`, { method, headers: { authorization: "Bearer app-token" }, ...(body ? { body } : {}) }, A)

  it("reads, and never writes, also for a tenant with its own app registration", async () => {
    await expect(ask("GET")).resolves.toBeUndefined()
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) await expect(ask(method)).rejects.toThrow("read-only")
    await expect(ask("POST", "/beta/$batch", JSON.stringify({ requests: [{ id: "1", method: "GET", url: "/me" }, { id: "2", method: "DELETE", url: "/groups/1" }] }))).rejects.toThrow("read-only")
    await expect(ask("POST", "/beta/$batch", JSON.stringify({ requests: [{ id: "1", method: "GET", url: "/deviceManagement" }] }))).resolves.not.toThrow()
  })
})

describe("backups with app sign-in", () => {
  const request = (trigger: BackupRequest["trigger"]): BackupRequest => ({ tenantId: A, clientId: B, storageAccountName: "contoso", trigger })
  const modes = async (readsAsApp: boolean | undefined) => {
    const found: Record<string, string | undefined> = {}
    for (const trigger of ["manual", "tray", "scheduled"] as const) {
      const reader: RunTokens = { mode: "app-only", registrationId: READER, graph: async () => { throw new Error("stop") }, storage: async () => { throw new Error("stop") } }
      const engine = new BackupEngine({ fetch: async () => new Response(null, { status: 500 }), getToken: async () => { throw new Error("stop") }, unattendedTokens: () => reader, ...(readsAsApp === undefined ? {} : { readsAsApp: () => readsAsApp }) })
      const job = engine.start(request(trigger))
      found[trigger] = job.authMode
      engine.cancel(job.id)
    }
    return found
  }

  it("uses the app for every backup only while app sign-in is on", async () => {
    expect(await modes(undefined)).toEqual({ manual: "delegated", tray: "delegated", scheduled: "app-only" })
    expect(await modes(false)).toEqual({ manual: "delegated", tray: "delegated", scheduled: "app-only" })
    expect(await modes(true)).toEqual({ manual: "app-only", tray: "app-only", scheduled: "app-only" })
  })
})
