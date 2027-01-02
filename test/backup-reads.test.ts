import { generateKeyPairSync, randomBytes, sign } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import JSZip from "jszip"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createBridgedFetch } from "../src/main/api/fetch-bridge"
import { ApiHost } from "../src/main/api/host"
import { planGuard } from "../src/main/api/plan-gates"
import { BackupEngine } from "../src/main/backup/engine"
import { backupAuthorization } from "../src/main/features/recovery"
import { inBackupRead, withBackupRead } from "../src/main/license/backup-reads"
import { LicenseService } from "../src/main/license/service"
import { handleLocalBlobRequest } from "../src/main/storage/blob-emulator"
import { LocalBlobStore } from "../src/main/storage/local-blob-store"
import { POST as changes } from "../src/portal/app/api/backup-changes/route"
import { POST as download } from "../src/portal/app/api/download-backup/route"
import { POST as contents } from "../src/portal/app/api/list-backup-contents/route"
import { POST as list } from "../src/portal/app/api/list-backups/route"
import { DELEGATED_CLIENT_SECRET, INTERNAL_API_ORIGIN, localStorageAccountName } from "../src/shared/constants"
import { TENANT_A, TENANT_B } from "./feature-helpers"
import { memoryStore } from "./helpers"

const { publicKey, privateKey } = generateKeyPairSync("ed25519")
const INSTALL = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
const APP_ID = "99999999-9999-9999-9999-999999999999"
const BACKUP = "backup-2026-08-01-020000"
const ITEM = "DeviceConfigurations/Synthetic.json"
const STORAGE = "https://storage.azure.com/.default"
const GRAPH = "https://graph.microsoft.com/.default"
const folders: string[] = []

afterEach(() => {
  vi.unstubAllGlobals()
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

function token(tenantId: string): string {
  const iat = Math.floor(Date.now() / 1000)
  const body = Buffer.from(JSON.stringify({ v: 1, sub: "sub", act: `act-${tenantId}`, plan: "msp", tenantId, installId: INSTALL, tenants: 10, status: "granted", iat, exp: iat + 14 * 86400 })).toString("base64url")
  return `${body}.${sign(null, Buffer.from(body), privateKey).toString("base64url")}`
}

/** Enterprise covers A and B until `expire`; without a key nothing was ever covered. Real license, host, routes, bridge and encrypted store. */
async function setup(withKey = true) {
  let licensed = true
  const store = memoryStore()
  store.set("license.installId", INSTALL)
  const license = new LicenseService({
    store, persist: true, apiBase: "http://127.0.0.1:9", appVersion: "0.0.0-test", platform: "darwin",
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    fetch: (async (_url: string, init?: RequestInit) => {
      const { tenantId } = JSON.parse(String(init?.body)) as { tenantId: string }
      if (!withKey) return Response.json({ reason: "tenant_not_licensed" }, { status: 403 })
      return licensed ? Response.json({ token: token(tenantId), activationId: `act-${tenantId}`, plan: "msp" }) : Response.json({ reason: "expired" }, { status: 403 })
    }) as typeof fetch,
    idToken: async () => "id.token.value", clientId: () => APP_ID,
    connectedTenantIds: () => [TENANT_A, TENANT_B],
  })
  if (withKey) await license.setKey("TEST-LICENSE-KEY", [])
  if (withKey) for (const tenantId of [TENANT_A, TENANT_B]) await license.requireEntitlement(tenantId)

  const folder = mkdtempSync(join(tmpdir(), "tv-reads-"))
  folders.push(folder)
  const blobs = new LocalBlobStore(folder, [randomBytes(32)])
  for (const tenantId of [TENANT_A, TENANT_B]) {
    const account = localStorageAccountName(tenantId)
    await blobs.createContainer(account, "intune-backups")
    const put = (name: string, value: unknown) => blobs.put(account, "intune-backups", `${BACKUP}/${name}`, Buffer.from(JSON.stringify(value)), "application/json")
    await put(ITEM, { id: "synthetic", displayName: "Synthetic" })
    await put("metadata.json", { TenantId: tenantId, Status: "Success", ItemCounts: { TotalPolicies: 1, DeviceConfigurations: 1 } })
  }
  const access = backupAuthorization({ license, tokenFor: async () => ({ accessToken: "token" }), retentionDays: () => 30 })
  const delegated = vi.fn(async () => ({ accessToken: "delegated", expiresOn: null }))
  const write = async (request: Request) => {
    const { tenantId } = await request.json() as { tenantId: string }
    return fetch(`https://${localStorageAccountName(tenantId)}.blob.core.windows.net/intune-backups/${BACKUP}/${ITEM}`, { method: "DELETE" })
  }
  const tokenRoute = async (request: Request) => {
    const { tenantId, scope } = await request.json() as { tenantId: string; scope: string }
    return fetch(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, { method: "POST", body: new URLSearchParams({ client_id: APP_ID, client_secret: DELEGATED_CLIENT_SECRET, scope, grant_type: "client_credentials" }) })
  }
  const makeHost = (routes: ConstructorParameters<typeof ApiHost>[0]["routes"]) => new ApiHost({
    routes, guard: planGuard((tenantId) => license.requireEntitlement(tenantId).catch(() => null), undefined, (tenantId) => license.auditLogAllowed(tenantId)),
  })
  const host = makeHost({ "/api/list-backups": { POST: request => list(request) }, "/api/list-backup-contents": { POST: contents }, "/api/download-backup": { POST: download }, "/api/backup-changes": { POST: changes }, "/api/restore-preview": { POST: contents } })
  // Hostile stand-ins behind an allowed path: the scope must not let them write or reach Graph.
  const writing = makeHost({ "/api/list-backups": { POST: write } })
  const tokens = makeHost({ "/api/list-backups": { POST: tokenRoute } })
  vi.stubGlobal("fetch", createBridgedFetch({
    dispatch: request => host.dispatch(request), authorizeTenant: access.authorizeTenant, getDelegatedToken: delegated,
    handleLocalBlob: request => handleLocalBlobRequest(blobs, request),
    fetch: (async () => { throw new Error("No network in this test") }) as typeof fetch,
  }))
  const bodyOf = (tenantId: string, extra: object) => ({ tenantId, appId: APP_ID, clientSecret: DELEGATED_CLIENT_SECRET, subscriptionId: "local", resourceGroupName: "local", storageAccountName: localStorageAccountName(tenantId), ...extra })
  const call = async (path: string, tenantId: string, extra: object = {}, target = host) => {
    const request = { method: "POST", path, headers: { "content-type": "application/json" }, body: new TextEncoder().encode(JSON.stringify(bodyOf(tenantId, extra))) }
    const response = await withBackupRead(request, () => target.handleIpc(request))
    return { status: response.status, bytes: response.body, text: new TextDecoder().decode(response.body) }
  }
  return {
    license, access, call, writing, tokens, delegated, blobs, host, bodyOf,
    expire: async () => { licensed = false; await license.refreshAll() },
  }
}

describe("existing backups after paid coverage ended", () => {
  it("lists, opens and downloads backups of a tenant Community does not cover", async () => {
    const { license, call, expire } = await setup()
    await expire()
    license.chooseCommunity(TENANT_A)
    await expect(license.requireEntitlement(TENANT_B)).rejects.toThrow("Backups of this tenant are kept")
    expect(license.status([]).backupsReadOnlyTenantIds).toEqual([TENANT_B])

    const listed = await call("/api/list-backups", TENANT_B)
    expect(listed.status, listed.text).toBe(200)
    expect(JSON.parse(listed.text).backups.map((backup: { id: string }) => backup.id)).toEqual([BACKUP])
    const opened = await call("/api/list-backup-contents", TENANT_B, { backupId: BACKUP })
    expect(opened.status, opened.text).toBe(200)
    expect(opened.text).toContain("Synthetic")
    const saved = await call("/api/download-backup", TENANT_B, { backupId: BACKUP })
    expect(saved.status, saved.text.slice(0, 300)).toBe(200)
    const zip = await JSZip.loadAsync(saved.bytes)
    expect(JSON.parse(await zip.file(ITEM)!.async("string"))).toMatchObject({ displayName: "Synthetic" })
  })

  it("also reads while the Community choice is pending, without making it", async () => {
    const { license, call, expire } = await setup()
    await expire()
    expect((await call("/api/list-backups", TENANT_B)).status).toBe(200)
    expect((await call("/api/list-backups", TENANT_A)).status).toBe(200)
    expect(license.status([]).communityTenantId).toBeNull()
  })

  it("explains a refused local backup without suggesting Azure network changes", async () => {
    const { license, access, expire, blobs } = await setup()
    await expire()
    license.chooseCommunity(TENANT_A)
    const storageAccountName = localStorageAccountName(TENANT_B)
    const inventory = () => blobs.list(storageAccountName, "intune-backups")
    const before = await inventory()
    const engine = new BackupEngine({ fetch, getToken: access.getToken })
    const job = await engine.waitForJob(engine.start({ tenantId: TENANT_B, clientId: APP_ID, storageAccountName }))
    expect(job.status).toBe("Failed")
    expect(job.log.join("\n")).toContain("Check the selected tenant and its license")
    expect(job.log.join("\n")).not.toMatch(/public IP|networking settings|tvlocal-/)
    expect(await inventory()).toEqual(before)
  })

  it("keeps everything else refused", async () => {
    const { license, access, call, expire, writing, tokens, delegated, blobs, host, bodyOf } = await setup()
    await expire()
    license.chooseCommunity(TENANT_A)
    // Another route, a write and a Graph token behind an allowed path, and the paid audit archive.
    expect((await call("/api/restore-preview", TENANT_B, { backupId: BACKUP })).status).not.toBe(200)
    expect((await call("/api/list-backups", TENANT_B, {}, writing)).status).toBe(403)
    expect((await blobs.list(localStorageAccountName(TENANT_B), "intune-backups")).map(blob => blob.name)).toContain(`${BACKUP}/${ITEM}`)
    expect((await call("/api/list-backups", TENANT_B, { storageAccountName: "contosobackups", scope: GRAPH }, tokens)).status).toBe(403)
    expect(delegated).not.toHaveBeenCalled()
    expect((await call("/api/download-backup", TENANT_B, { backupId: BACKUP, auditArchiveFormat: "json" })).status).toBe(403)
    // Azure backups: the admin's own storage sign-in is used.
    expect((await call("/api/list-backups", TENANT_B, { storageAccountName: "contosobackups", scope: STORAGE }, tokens)).status).toBe(200)
    expect(delegated).toHaveBeenCalledOnce()
    // The backup engine's license check, also if it ran inside the scope.
    const request = { method: "POST", path: "/api/list-backups", headers: {}, body: new TextEncoder().encode(JSON.stringify({ tenantId: TENANT_B })) }
    await expect(withBackupRead(request, () => access.getToken(TENANT_B, APP_ID, STORAGE))).rejects.toThrow("Backups of this tenant are kept")
    // Internal callers, such as MCP and background work, do not enter the scope.
    const internal = await host.dispatch(new Request(`${INTERNAL_API_ORIGIN}/api/list-backups`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(bodyOf(TENANT_B, {})) }))
    expect(internal.status).not.toBe(200)
  })

  it("refuses a different tenant's local store before requesting an Azure token", async () => {
    const { call, delegated } = await setup()
    for (const path of ["/api/list-backups", "/api/list-backup-contents", "/api/backup-changes", "/api/download-backup"]) {
      const denied = await call(path, TENANT_A, { backupId: BACKUP, storageAccountName: localStorageAccountName(TENANT_B) })
      expect(denied.status, path).toBe(403)
      expect(denied.text).not.toContain(TENANT_B)
    }
    expect(delegated).not.toHaveBeenCalled()
  })

  it("gives nothing to a second tenant that never had a license", async () => {
    const { license, call } = await setup(false)
    await expect(license.requireEntitlement(TENANT_A)).resolves.toBe("community")
    for (const path of ["/api/list-backups", "/api/list-backup-contents", "/api/backup-changes", "/api/download-backup"]) {
      const denied = await call(path, TENANT_B, { backupId: BACKUP })
      expect(denied.status, path).toBe(403)
      expect(denied.text).toContain("Check the selected tenant and its license")
      expect(denied.text).not.toContain(TENANT_A)
      expect(denied.text).not.toMatch(/Azure|unauthorized_client/)
    }
    expect(license.status([]).backupsReadOnlyTenantIds).toEqual([])
  })

  it("enters the scope only for a read route and the tenant it names", async () => {
    const body = new TextEncoder().encode(JSON.stringify({ tenantId: TENANT_B.toUpperCase() }))
    const inside = (path: string, tenant: string, method = "POST") => withBackupRead({ method, path, headers: {}, body }, async () => inBackupRead(tenant))
    expect(await inside("/api/list-backups/", TENANT_B)).toBe(true)
    expect(await inside("/api/list-backups", TENANT_A)).toBe(false)
    expect(await inside("/api/backup/start", TENANT_B)).toBe(false)
    expect(await inside("/api/list-backups/../restore-backup", TENANT_B)).toBe(false)
    expect(inBackupRead(TENANT_B)).toBe(false)
  })
})
