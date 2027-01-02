import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { version } from "../package.json"
import { backupRoutes } from "../src/main/api/desktop-routes"
import { createBridgedFetch } from "../src/main/api/fetch-bridge"
import { ApiHost, routesFromGlob } from "../src/main/api/host"
import { BackupEngine } from "../src/main/backup/engine"
import { handleLocalBlobRequest } from "../src/main/storage/blob-emulator"
import { LocalBlobStore } from "../src/main/storage/local-blob-store"
import { apiBody } from "../src/main/features/deps"
import { routes as drillRoutes } from "../src/main/features/drills"
import { graphCaller, readLive } from "../src/portal/lib/policies/graph-restore"
import { INTERNAL_API_ORIGIN, DELEGATED_CLIENT_SECRET, localStorageAccountName } from "../src/shared/constants"
import { INTUNE_TYPES, typeForFolder } from "../src/shared/intune/registry"
import { sameSnapshot } from "../src/shared/intune/compare"
import { pendingCopies, type DrillRecord } from "../src/shared/intune/drill"
import { DOMAINS } from "../src/main/features/domains"
import { call, fakeDeps } from "./feature-helpers"

/**
 * Live recovery drill in the lab tenant (Ugur Koc Lab), through the same API host, fetch bridge,
 * restore route and drill feature the desktop app uses. It backs up three Intune types to
 * encrypted local storage, drills a realistic set of existing lab policies as "[Drill]" copies,
 * deletes those copies with the drill's own cleanup, and checks that every copy is gone and every
 * source policy is unchanged. Every Graph write is appended to a ledger outside the repository.
 *
 * Writes to the lab tenant: only "[Drill]" copies, all removed by the test. Opt in with
 *   TENUVAULT_LAB_DRILL=owner-approved TENUVAULT_LAB_DRILL_OUT=<dir outside the repo> \
 *   node <lab>/with-lab-env.mjs npx vitest run --mode e2e test/recovery-drill.lab.e2e.test.ts
 */
const LAB_TENANT = "ffc10f05-e837-4803-81b1-7c4dee678c2a"
const env = { tenantId: process.env.TENUVAULT_E2E_TENANT_ID ?? "", clientId: process.env.TENUVAULT_E2E_CLIENT_ID ?? "", clientSecret: process.env.TENUVAULT_E2E_CLIENT_SECRET ?? "" }
const approved = process.env.TENUVAULT_LAB_DRILL === "owner-approved" && !!process.env.TENUVAULT_LAB_DRILL_OUT
const FOLDERS = ["ConfigurationPolicies", "CompliancePolicies", "DeviceConfigurations"]

/** The lab policies a drill restores: CIS settings catalog policies, OIB compliance policies and original device configuration profiles. */
const chosen = (folder: string, name: string) =>
  (folder === "ConfigurationPolicies" && /^CIS \(L1\) /.test(name)) ||
  (folder === "CompliancePolicies" && /^Win - OIB - CP - /.test(name)) ||
  (folder === "DeviceConfigurations" && !/^\[|^TV-/.test(name))

describe.skipIf(!approved)("recovery drill in the lab tenant", () => {
  const out = process.env.TENUVAULT_LAB_DRILL_OUT ?? ""
  const ledger = join(out, "ledger.jsonl")
  const originalFetch = globalThis.fetch
  let localRoot: string
  const localAccount = localStorageAccountName(env.tenantId)
  const tokens = new Map<string, Promise<string>>()
  let host: ApiHost
  let bridged: typeof fetch
  let drill: (DrillRecord & { id: string }) | undefined
  let api: ReturnType<typeof drillRoutes>
  let deps: ReturnType<typeof fakeDeps>

  /** Every request that changes the tenant goes to the ledger with its outcome. */
  const recording: typeof fetch = async (input, init) => {
    const response = await originalFetch(input, init)
    const url = new URL(input instanceof Request ? input.url : String(input))
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
    if (url.hostname === "graph.microsoft.com" && method !== "GET") appendFileSync(ledger, JSON.stringify({ at: new Date().toISOString(), method, path: url.pathname, status: response.status }) + "\n")
    return response
  }
  const appToken = (scope: string) => {
    let token = tokens.get(scope)
    if (!token) {
      token = (async () => {
        const response = await originalFetch(`https://login.microsoftonline.com/${env.tenantId}/oauth2/v2.0/token`, { method: "POST", body: new URLSearchParams({ client_id: env.clientId, client_secret: env.clientSecret, scope, grant_type: "client_credentials" }) })
        const answer = (await response.json()) as { access_token?: string }
        if (!answer.access_token) throw new Error(`Lab sign-in failed (HTTP ${response.status})`)
        return answer.access_token
      })()
      tokens.set(scope, token)
    }
    return token
  }
  const graph = async () => graphCaller(await appToken("https://graph.microsoft.com/.default"), recording, { tenant: env.tenantId })

  beforeAll(() => {
    if (env.tenantId !== LAB_TENANT) throw new Error("This drill runs only in the lab tenant.")
    mkdirSync(out, { recursive: true, mode: 0o700 })
    localRoot = mkdtempSync(join(tmpdir(), "tv-drill-lab-"))
    const localStore = new LocalBlobStore(localRoot, [randomBytes(32)])
    const routes = routesFromGlob(import.meta.glob("../src/portal/app/api/**/route.ts", { eager: true }))
    const engine = new BackupEngine({ fetch: (...args) => bridged(...args), getToken: (_t, _c, scope) => appToken(scope) })
    host = new ApiHost({ routes: { ...routes, ...backupRoutes(engine) } })
    bridged = createBridgedFetch({
      dispatch: (request) => host.dispatch(request),
      fetch: recording,
      handleLocalBlob: (request) => handleLocalBlobRequest(localStore, request),
      getDelegatedToken: async (_tenant, _client, scope) => ({ accessToken: await appToken(scope), expiresOn: new Date(Date.now() + 3_000_000) }),
    })
    globalThis.fetch = bridged
    const profile = { clientId: env.clientId, storageAccountName: localAccount }
    deps = fakeDeps({
      plans: { [env.tenantId]: "pro" },
      now: () => new Date(),
      graph: () => undefined as never,
      tenant: (id) => (id.toLowerCase() === env.tenantId ? { tenantId: env.tenantId, name: "Lab", ...profile } : null),
      actor: () => ({ id: "lab-drill", name: "Lab drill (app-only)" }),
      appVersion: () => version,
      api: (path, tenant, body) => host.dispatch(new Request(`${INTERNAL_API_ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(apiBody(tenant, profile, body)) })),
    })
    deps.graph = async () => graph()
    api = drillRoutes(deps)
  })

  afterAll(async () => {
    // Guaranteed cleanup attempt: every stored drill with copies left, also one a timeout cut short
    // before the run returned (its copy IDs are stored while it runs).
    const stored = deps ? deps.records.list<DrillRecord>(DOMAINS.recoveryDrills, env.tenantId) : []
    for (const record of stored) {
      if (pendingCopies(record.items).length) await call(api, "/api/recovery-drill", { tenantId: env.tenantId, action: "delete-copies", drillId: record.id, confirm: record.id }).catch(() => undefined)
    }
    globalThis.fetch = originalFetch
    if (localRoot) rmSync(localRoot, { recursive: true, force: true })
  })

  it("backs up, drills, compares, logs and cleans up", async () => {
    const ledgerLines = () => (existsSync(ledger) ? readFileSync(ledger, "utf8").split("\n").filter(Boolean) : [])
    // The ledger may hold earlier runs; this run checks only its own lines.
    const ledgerStart = ledgerLines().length
    const local = { tenantId: env.tenantId, appId: env.clientId, clientSecret: DELEGATED_CLIENT_SECRET, subscriptionId: "local", resourceGroupName: "local", storageAccountName: localAccount }
    const post = async (path: string, body: Record<string, unknown>) => (await host.dispatch(new Request(`${INTERNAL_API_ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...local, ...body }) }))).json() as Promise<any>

    // 1. A real backup of the three types through the backup engine.
    const scope = { excluded: INTUNE_TYPES.map((type) => type.folder).filter((folder) => !FOLDERS.includes(folder)) }
    const started = await post("/api/backup/start", { scope })
    let status: any
    for (let i = 0; i < 600 && !status?.isComplete; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      status = await post("/api/backup/status", { jobId: started.jobId })
    }
    expect(status.isSuccessful).toBe(true)
    const backupId = (await post("/api/list-backups", {})).backups[0].id as string
    const contents = await post("/api/list-backup-contents", { backupId })
    const paths: string[] = contents.content.groups
      .filter((group: { folder: string }) => FOLDERS.includes(group.folder))
      .flatMap((group: { folder: string; policies: Array<{ path: string; displayName?: string }> }) => group.policies.filter((policy) => chosen(group.folder, policy.displayName ?? "")).map((policy) => policy.path))
      .slice(0, 50)
    expect(paths.length).toBeGreaterThan(10)

    // The sources before the drill, to prove they are untouched afterwards.
    const preview = await post("/api/restore-preview", { backupId, paths })
    const snapshots = preview.items as Array<{ path: string; snapshot: { id: string; omaSettings?: Array<{ isEncrypted?: boolean; value?: unknown }> } }>
    const sources = snapshots.map((item) => ({ path: item.path, id: item.snapshot.id }))
    const masked = new Set(snapshots.filter(item => item.snapshot.omaSettings?.some(setting => setting.isEncrypted && setting.value === "****")).map(item => item.path))
    const client = await graph()
    const before = await Promise.all(sources.map(async (source) => readLive(client, typeForFolder(source.path.split("/")[1]!)!, source.id)))

    // 2. The drill, exactly as the tab runs it.
    const ran = await call(api, "/api/recovery-drill", { tenantId: env.tenantId, action: "run", backupId, paths })
    expect(ran.status).toBe(200)
    drill = ran.body.drill
    const pdf = await call(api, "/api/recovery-drill", { tenantId: env.tenantId, action: "get-pdf", drillId: drill!.id })
    writeFileSync(join(out, pdf.body.fileName), Buffer.from(pdf.body.data, "base64"), { mode: 0o600 })

    // 3. Cleanup through the drill's own confirmed action.
    const removed = await call(api, "/api/recovery-drill", { tenantId: env.tenantId, action: "delete-copies", drillId: drill!.id, confirm: drill!.id })
    expect(removed.status).toBe(200)
    const cleaned = removed.body.drill as DrillRecord & { id: string; summary: Record<string, unknown> }
    drill = cleaned
    const pdfAfter = await call(api, "/api/recovery-drill", { tenantId: env.tenantId, action: "get-pdf", drillId: drill!.id })
    writeFileSync(join(out, pdfAfter.body.fileName.replace(/\.pdf$/, "-after-cleanup.pdf")), Buffer.from(pdfAfter.body.data, "base64"), { mode: 0o600 })

    // 4. The ledger holds only the drill's own writes: creates of new copies, steps on those copies and
    // their deletes. Reads sent as a batch are not writes and are left out.
    const copyIds = cleaned.items.flatMap((item) => (item.newId ? [item.newId.toLowerCase()] : []))
    expect(copyIds.length).toBeGreaterThan(0)
    expect(pendingCopies(cleaned.items)).toHaveLength(0)
    const collections = new Set(FOLDERS.map((folder) => `/beta/${typeForFolder(folder)!.path}`.toLowerCase()))
    const writes = ledgerLines().slice(ledgerStart).map((line) => JSON.parse(line) as { method: string; path: string })
    const own = (entry: { method: string; path: string }) => {
      const path = entry.path.toLowerCase()
      if (path.endsWith("/$batch")) return true
      if (entry.method === "POST" && collections.has(path)) return true
      return copyIds.some((id) => path.includes(id))
    }
    expect(writes.filter((entry) => !own(entry))).toEqual([])
    expect(writes.filter((entry) => entry.method === "DELETE")).toHaveLength(cleaned.items.filter((item) => item.deleteOutcome === "deleted").length)

    // 5. Every copy is gone and every source is unchanged.
    for (const item of cleaned.items.filter((entry) => entry.newId)) expect(await readLive(client, typeForFolder(item.folder)!, item.newId!), item.name).toBeUndefined()
    const after = await Promise.all(sources.map(async (source) => readLive(client, typeForFolder(source.path.split("/")[1]!)!, source.id)))
    after.forEach((object, index) => expect(sameSnapshot(object as never, before[index] as never), sources[index]!.path).toBe(true))

    const byType = Object.fromEntries(FOLDERS.map((folder) => {
      const items = cleaned.items.filter((item) => item.folder === folder)
      return [folder, { items: items.length, created: items.filter((item) => item.restoreOutcome === "created").length, matched: items.filter((item) => item.verifyOutcome === "match").length }]
    }))
    const result = {
      date: cleaned.startedAt, appVersion: cleaned.appVersion, tenant: "lab", backupId, restoreSeconds: cleaned.restoreSeconds, restoreReportedSeconds: cleaned.restoreReportedSeconds,
      verifySeconds: cleaned.verifySeconds, totalSeconds: cleaned.totalSeconds, summary: cleaned.summary, byType,
      perItem: cleaned.items.map((item) => ({ folder: item.folder, restore: item.restoreOutcome, verify: item.verifyOutcome, differences: item.differences.map((entry) => entry.field), error: item.restoreError ?? item.verifyError, delete: item.deleteOutcome, restoredAt: item.restoredAt })),
    }
    writeFileSync(join(out, "drill-result.json"), JSON.stringify(result, null, 2), { mode: 0o600 })
    console.log(JSON.stringify({ ...result, perItem: undefined }, null, 2))
    // A masked snapshot cannot be restored. Every copy we created must still match.
    expect(cleaned.items.length).toBe(paths.length)
    for (const item of cleaned.items) {
      if (masked.has(item.path)) {
        expect(item.restoreOutcome).toBe("skipped")
        expect(item.restoreError).toContain("masked OMA-URI")
        expect(item.newId).toBeNull()
        continue
      }
      expect(item.restoreOutcome, item.folder).toBe("created")
      expect(item.verifyOutcome, item.folder).toBe("match")
    }
  }, 1_800_000)
})
