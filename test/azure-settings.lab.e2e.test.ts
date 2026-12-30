import { exec } from "node:child_process"
import { randomUUID } from "node:crypto"
import { expect, it } from "vitest"
import { BackupScopes } from "../src/main/backup/scopes"
import { ModuleSettings } from "../src/main/services/settings"
import { AzureSettings } from "../src/main/settings-transfer/azure"
import { isGuid } from "../src/shared/security"
import { desktopRetention } from "./helpers/azure-retention"
import { memoryStore } from "./helpers"

const account = process.env.TV_SYNC_ACCOUNT ?? ""
const container = process.env.TV_SYNC_CONTAINER ?? ""
const tenant = process.env.TV_SYNC_TENANT?.toLowerCase() ?? ""
const command = process.env.TV_SYNC_TOKEN_COMMAND ?? ""

// The command writes only a Storage access token to stdout. Never propagate its output on failure.
function token(): Promise<string> {
  return new Promise((resolve, reject) => {
    exec(command, { timeout: 20_000 }, (error, stdout) => {
      const value = stdout.trim()
      if (error || !value || /\s/.test(value)) reject(new Error("Storage token command failed"))
      else resolve(value)
    })
  })
}

it.skipIf(!command)("syncs two desktop profiles in a disposable Azure container", async () => {
  if (!isGuid(tenant) || !/^[a-z0-9]{3,24}$/.test(account) ||
    !/^e2e-tenuvault-sync-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(container) || container.length > 63) {
    throw new Error("Set TV_SYNC_ACCOUNT, TV_SYNC_TENANT and a new e2e-tenuvault-sync-* TV_SYNC_CONTAINER")
  }
  const host = `https://${account}.blob.core.windows.net`
  const root = host + "/" + container
  const path = "/" + tenant + "/backup-settings.json"
  const control = "?restype=container"
  const run = randomUUID()
  const request = async (suffix: string, method: string, headers = {}, body?: string) =>
    fetch(root + suffix, { method, redirect: "error", signal: AbortSignal.timeout(15_000), body, headers: {
      Authorization: "Bearer " + await token(), "x-ms-date": new Date().toUTCString(), "x-ms-version": "2021-12-02", ...headers,
    } })
  let created = false
  const unexpected: string[] = []
  function profile() {
    const store = memoryStore()
    const scopes = new BackupScopes(store)
    const clientId = randomUUID()
    const events: { method: string; condition: string | null; status: number; code: string | null }[] = []
    const state = { denied: false, beforeWrite: async () => {} }
    const sync = new AzureSettings({
      store, scopes, modules: new ModuleSettings(store), token,
      connection: () => ({ account, clientId, homeAccountId: clientId }),
      policy: () => ({ schedule: null, retentionDays: 30, retentionMonths: 0, retentionYears: 0 }),
      busy: () => false, changed: () => {}, authorize: async () => {}, audit: (_, change) => change(),
      fetch: async (url, init) => {
        // Route only the production document to this run's container. Never touch tenant-metadata.
        const method = init?.method ?? "GET"
        if (String(url) !== host + "/tenant-metadata" + path || (!created && method !== "GET") || !["GET", "PUT"].includes(method)) {
          unexpected.push(method)
          throw new Error("Unexpected sync request")
        }
        const headers = new Headers(init?.headers)
        if (state.denied) headers.set("Authorization", "Bearer invalid")
        const condition = headers.get("if-none-match") ?? headers.get("if-match")
        if (method === "PUT") await state.beforeWrite()
        const res = await fetch(root + path, { ...init, headers })
        events.push({ method, condition, status: res.status, code: res.headers.get("x-ms-error-code") })
        return res
      },
    })
    const review = async () => {
      const result = await sync.run(tenant, { action: "review" })
      if (!result.preview) throw new Error("Review failed: " + result.problem)
      return result.preview.id
    }
    const choose = async (action: "accept" | "publish") => sync.run(tenant, { action, review: await review() })
    const refresh = () => sync.run(tenant, { action: "refresh" })
    return { sync, scopes, events, state, choose, refresh, review }
  }

  const a = profile(), b = profile()
  // An existing container, even an empty one, is never reused or removed.
  expect((await request(control, "HEAD")).status).toBe(404)
  await a.review()
  expect(a.events.at(-1)?.code).toBe("ContainerNotFound")
  try {
    const creation = await request(control, "PUT", { "x-ms-meta-tvsrun": run })
    expect(creation.status).toBe(201)
    created = true
    await b.review()
    expect(b.events.at(-1)?.code).toBe("BlobNotFound")
    // Start the competing publisher while the first publisher has a pending create.
    const owner = a, follower = b
    follower.state.beforeWrite = async () => {
      expect(await owner.choose("publish")).toMatchObject({ enabled: true, owner: true, revision: 1 })
    }
    expect(await follower.choose("publish")).toMatchObject({ problem: "changed", enabled: false })
    expect(owner.events).toContainEqual(expect.objectContaining({ method: "PUT", condition: "*", status: 201 }))
    expect([409, 412]).toContain(follower.events.find(event => event.method === "PUT" && event.condition === "*")?.status)
    expect(await follower.choose("accept")).toMatchObject({ enabled: true, owner: false })
    expect(follower.sync.follower(tenant, account)).toBe(true)

    // Interleave after the editor's final GET so Azure itself rejects the obsolete If-Match.
    follower.scopes.set(tenant, { excluded: ["DeviceConfigurations"] })
    owner.scopes.set(tenant, { excluded: [] })
    follower.state.beforeWrite = async () => { await owner.refresh() }
    expect(await follower.refresh()).toMatchObject({ problem: "changed" })
    expect(owner.events).toContainEqual(expect.objectContaining({ method: "PUT", condition: expect.stringMatching(/^".+"$/), status: 201 }))
    expect(follower.events.at(-1)).toMatchObject({ method: "PUT", status: 412 })
    expect(await follower.refresh()).toMatchObject({ problem: "review" })
    expect(await follower.choose("accept")).toMatchObject({ revision: 2, owner: false })
    owner.scopes.set(tenant, { excluded: ["Apps"] })
    expect(await owner.refresh()).toMatchObject({ revision: 3 })
    expect(await follower.refresh()).toMatchObject({ problem: "review" })
    expect(follower.scopes.get(tenant).scope.excluded).toEqual([])
    await follower.choose("accept")
    expect(follower.scopes.get(tenant).scope.excluded).toEqual(["Apps"])
    const { hooks } = desktopRetention(follower.sync, () => {})
    const job = { tenantId: tenant, storageAccountName: account, id: randomUUID() }
    hooks.onQueued(job)
    expect(hooks.holdRetention(tenant, job.id)).toBe("follower")
    expect(await follower.sync.run(tenant, { action: "disconnect" })).toMatchObject({ enabled: false })
    expect(hooks.holdRetention(tenant, job.id)).toBe("follower")
    expect(await follower.choose("accept")).toMatchObject({ owner: false, enabled: true })
    follower.state.denied = true
    expect(await follower.refresh()).toMatchObject({ problem: "access" })
    expect([401, 403]).toContain(follower.events.at(-1)?.status)
    follower.state.denied = false
    const saved = await request(path, "GET")
    expect(saved.status).toBe(200)
    const tampered = JSON.stringify({ ...await saved.json(), unexpected: true })
    const write = await request(path, "PUT", { "x-ms-blob-type": "BlockBlob", "If-Match": saved.headers.get("etag")! }, tampered)
    expect(write.status).toBe(201)
    expect(await follower.refresh()).toMatchObject({ problem: "invalid" })
    expect(follower.sync.follower(tenant, account)).toBe(true)
    expect(unexpected).toEqual([])
    expect((await request(path, "HEAD")).headers.get("etag")).toBe(write.headers.get("etag"))
  } finally {
    const check = await request(control, "HEAD")
    if (created || check.status !== 404) {
      expect(check.status).toBe(200)
      expect(check.headers.get("x-ms-meta-tvsrun")).toBe(run)
      const modified = check.headers.get("last-modified")
      expect(modified).toBeTruthy()
      expect((await request(control, "DELETE", { "If-Unmodified-Since": modified! })).status).toBe(202)
    }
  }
}, 300_000)

const deniedAccount = process.env.TV_SYNC_DENIED_ACCOUNT ?? ""
it.skipIf(!command || !deniedAccount)("refuses a real unauthorized read without attempting any writes", async () => {
  if (!isGuid(tenant) || !/^[a-z0-9]{3,24}$/.test(deniedAccount) || deniedAccount === account) {
    throw new Error("Choose a separate lab storage account without blob read access")
  }
  const store = memoryStore()
  const clientId = randomUUID()
  const requests: string[] = []
  let refusal = 0
  const sync = new AzureSettings({
    store, scopes: new BackupScopes(store), modules: new ModuleSettings(store), token,
    connection: () => ({ account: deniedAccount, clientId, homeAccountId: clientId }),
    policy: () => ({ schedule: null, retentionDays: 30, retentionMonths: 0, retentionYears: 0 }),
    busy: () => false, changed: () => {}, authorize: async () => {}, audit: (_, change) => change(),
    fetch: async (url, init) => {
      requests.push(init?.method ?? "GET")
      if (init?.method !== "GET" || String(url) !== `https://${deniedAccount}.blob.core.windows.net/tenant-metadata/${tenant}/backup-settings.json`) {
        throw new Error("Unexpected request")
      }
      const result = await fetch(url, init)
      refusal = result.status
      return result
    },
  })
  expect(await sync.run(tenant, { action: "review" })).toMatchObject({ problem: "access", enabled: false })
  expect(requests).toEqual(["GET"])
  expect(refusal).toBe(403)
})
