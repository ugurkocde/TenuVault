import { afterEach, describe, expect, it, vi } from "vitest"
import { backupRoutes, jobStatus } from "../src/main/api/desktop-routes"
import { ApiHost } from "../src/main/api/host"
import { planGuard } from "../src/main/api/plan-gates"
import { BackupEngine, NetworkCircuit, type BackupEngineDeps } from "../src/main/backup/engine"
import { GraphSession } from "../src/main/backup/graph-session"
import { MAX_RETRY_DELAY_MS, retryDelay } from "../src/main/graph-retry"
import { INTUNE_TYPES } from "../src/shared/intune/registry"
import { coveredFolders } from "../src/shared/intune/scope"
import { MAX_ITEM_ERRORS } from "../src/shared/backup-results"
import { DEFAULT_SELECTION } from "../src/shared/services/modules"

const tenantId = "11111111-1111-1111-1111-111111111111"
const clientId = "22222222-2222-2222-2222-222222222222"
const storageAccountName = "contoso"
const scope = { excluded: INTUNE_TYPES.filter(type => type.folder !== "DeviceConfigurations").map(type => type.folder) }
const backupRequest = { tenantId, clientId, storageAccountName, scope }
const graphUrl = "https://graph.microsoft.com/beta/deviceManagement/deviceConfigurations"
const throttle = (delay = "0.001") => new Response(null, { status: 429, headers: { "Retry-After": delay } })
const items = [
  { id: "recovered", displayName: "Recovered policy" },
  { id: "still-failing", displayName: "Still failing policy" },
  { id: "healthy", displayName: "Healthy policy" },
]

afterEach(() => vi.useRealTimers())

function fixture(read: (id: string) => Response | Promise<Response>, listed = items, deps: Partial<BackupEngineDeps> = {}) {
  const graphReads: string[] = []
  const snapshots = new Map<string, string>()
  const engine = new BackupEngine({
    fetch: async (input, init) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      if (url.hostname === "graph.microsoft.com") {
        const id = url.pathname.split("/").at(-1)!
        graphReads.push(id)
        if (id === "deviceConfigurations") return Response.json({ value: listed })
        return read(id)
      }
      if (!url.search && request.method === "PUT") {
        if (request.headers.get("If-None-Match") === "*" && snapshots.has(url.pathname)) return new Response(null, { status: 412 })
        snapshots.set(url.pathname, await request.text())
      }
      return new Response(null, { status: 201 })
    },
    getToken: async () => "test-token",
    concurrency: 1,
    ...deps,
  })
  return { engine, graphReads, snapshots }
}

describe("desktop Graph retry delay", () => {
  it("uses full jitter from zero to the capped exponential bound", () => {
    expect(retryDelay(undefined, 0, () => 0)).toBe(0)
    expect(retryDelay(undefined, 3, () => 0.25)).toBe(2000)
    expect(retryDelay(undefined, 30, () => 0.999)).toBeCloseTo(MAX_RETRY_DELAY_MS * 0.999)
  })

  it("honors positive server delays without sampling jitter", () => {
    const random = vi.fn(() => 0.5)
    expect(retryDelay(throttle("7"), 4, random)).toBe(7000)
    expect(retryDelay(new Response(null, { status: 429, headers: { "x-ms-retry-after-ms": "4500", "Retry-After": "4" } }), 4, random)).toBe(4500)
    expect(retryDelay(new Response(null, { status: 429, headers: { "Retry-After": "0", "x-ms-retry-after-ms": "1200" } }), 4, random)).toBe(1200)
    expect(() => retryDelay(throttle("301"), 4, random)).toThrow("longer than 5 minutes")
    expect(random).not.toHaveBeenCalled()
  })

  it.each(["0", "-2"])("jitter-backs off when Retry-After is %s", delay => {
    const random = vi.fn(() => 0.5)
    expect(retryDelay(throttle(delay), 1, random)).toBe(1000)
    expect(random).toHaveBeenCalledOnce()
  })

  it.each([[429, 6], [503, 3]])("allows up to %i responses within the request's retry policy (%i attempts)", async (status, attempts) => {
    vi.useFakeTimers()
    const send = vi.fn(async () => new Response(null, { status, headers: { "Retry-After": "1" } }))
    const session = new GraphSession(send, async () => "test-token", new NetworkCircuit(20))
    const finished = expect(session.get(graphUrl)).rejects.toMatchObject({ status })
    await vi.runAllTimersAsync()
    await finished
    expect(send).toHaveBeenCalledTimes(attempts)
  })

  it("stops at the wait budget without sending a request before the server allows it", async () => {
    vi.useFakeTimers()
    const send = vi.fn(async () => throttle("180"))
    const session = new GraphSession(send, async () => "test-token", new NetworkCircuit(20))
    const finished = expect(session.get(graphUrl)).rejects.toMatchObject({ status: 429 })
    await vi.advanceTimersByTimeAsync(600_000)
    await finished
    expect(send).toHaveBeenCalledTimes(4)
  })
})

describe("backup throttle progress and failed-only retry", () => {
  it("publishes the shared pause and clears the progress message when requests resume", async () => {
    vi.useFakeTimers()
    let attempts = 0
    let resume!: () => void
    const resumed = new Promise<void>(resolve => { resume = resolve })
    const { engine } = fixture(async id => {
      if (attempts++ === 0) return throttle("3")
      await resumed
      return Response.json({ id, assignments: [] })
    })
    const job = engine.start(backupRequest)
    await vi.advanceTimersByTimeAsync(0)
    expect(jobStatus(job)).toMatchObject({ progressMessage: "Throttled by Microsoft, retrying in 3s", throttleRetryInSeconds: 3 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(jobStatus(job).progressMessage).toBe("Throttled by Microsoft, retrying in 2s")
    await vi.advanceTimersByTimeAsync(2000)
    expect(jobStatus(job)).toMatchObject({ status: "Running", progressMessage: "Backing up device configuration profiles" })
    expect(jobStatus(job).throttleRetryInSeconds).toBeUndefined()
    resume()
    await engine.waitForJob(job)
    expect(jobStatus(job).progressMessage).toBe("Backup completed successfully")
  })

  it("lists only final failures when another item recovers after three throttled attempts", async () => {
    vi.useFakeTimers()
    let attempts = 0
    const { engine } = fixture(id => id === "still-failing" || (id === "recovered" && attempts++ < 3)
      ? throttle() : Response.json({ id, assignments: [] }))
    const run = engine.start(backupRequest)
    await vi.advanceTimersByTimeAsync(20_000)
    const job = await engine.waitForJob(run)
    expect(jobStatus(job)).toMatchObject({
      results: { types: [{ found: 3, saved: 2, failed: 1, errors: [expect.stringContaining("Still failing policy")] }] },
    })
  })

  it("uses only the failed IDs main recorded and saves them in a separate scoped snapshot", async () => {
    vi.useFakeTimers()
    let fixed = false
    const getToken = vi.fn(async (_tenantId: string, _clientId: string) => "test-token")
    const { engine, graphReads, snapshots } = fixture(id => id === "still-failing" && !fixed
      ? throttle() : Response.json({ id, assignments: [] }), items, { getToken })
    let plan: "community" | "pro" = "community"
    const host = new ApiHost({ routes: backupRoutes(engine), guard: planGuard(async () => plan) })
    const start = (input: object) => host.dispatch(new Request("https://tenuvault.internal/api/backup/start", {
      method: "POST",
      body: JSON.stringify(input),
    }))
    const run = engine.start(backupRequest)
    await vi.advanceTimersByTimeAsync(20_000)
    const source = await engine.waitForJob(run)
    const sourceManifest = `/intune-backups/${source.backupFolder}/metadata.json`
    const original = snapshots.get(sourceManifest)
    expect(jobStatus(source)).toMatchObject({ canRetryFailed: true })
    const target = { tenantId, storageAccountName, retryOf: source.id }
    expect((await start(target)).status).toBe(402)
    plan = "pro"
    expect((await start({ ...target, storageAccountName: "otherstorage" })).status).toBe(404)
    expect((await start({ ...target, storageAccountName: "../invalid" })).status).toBe(400)
    expect((await start({ ...target, tenantId: "33333333-3333-3333-3333-333333333333" })).status).toBe(404)
    fixed = true
    graphReads.length = 0
    getToken.mockClear()
    // Exercise a retry in the same folder timestamp as the original run.
    vi.setSystemTime(new Date(source.startTime))
    const response = await start({ ...target, itemIds: ["healthy"], appId: "ignored" })
    expect(response.status).toBe(200)
    const { jobId } = await response.json()
    await vi.advanceTimersByTimeAsync(1000)
    const retry = await engine.waitForJob(engine.get(jobId)!)
    expect(retry).toMatchObject({ status: "Completed", totalPolicies: 1, storageAccountName })
    expect(graphReads).toEqual(["still-failing"])
    expect(getToken.mock.calls.length).toBeGreaterThan(0)
    expect(getToken.mock.calls.every(([requestTenant, requestClient]) => requestTenant === tenantId && requestClient === clientId)).toBe(true)
    expect(retry.backupFolder).toBe(source.backupFolder?.replace("backup-", "backup-retry-"))
    expect(snapshots.get(sourceManifest)).toBe(original)
    const metadata = JSON.parse(snapshots.get(`/intune-backups/${retry.backupFolder}/metadata.json`)!)
    expect(metadata).toMatchObject({ RetryOf: source.id, Coverage: "Incomplete", Items: { "DeviceConfigurations/still-failing": expect.any(Object) } })
    expect([...coveredFolders(metadata)]).toEqual([])
    expect(jobStatus(retry)).toMatchObject({ canRetryFailed: false })
    expect((await start(target)).status).toBe(409)
  })

  it("caps polled item errors and keeps every failed ID available for the retry", async () => {
    const listed = Array.from({ length: MAX_ITEM_ERRORS + 3 }, (_, i) => ({ id: `policy-${i}`, displayName: `Policy ${i}` }))
    let fixed = false
    const { engine, graphReads } = fixture(id => fixed ? Response.json({ id, assignments: [] }) : new Response(null, { status: 400 }), listed)
    const source = await engine.waitForJob(engine.start(backupRequest))
    const result = jobStatus(source).results!.types[0]!
    expect(result.failed).toBe(MAX_ITEM_ERRORS + 3)
    expect(result.errors).toHaveLength(MAX_ITEM_ERRORS)
    fixed = true
    graphReads.length = 0
    const retry = await engine.waitForJob(engine.retryFailed(source)!)
    expect(retry.totalPolicies).toBe(listed.length)
    expect(graphReads).toEqual(listed.map(item => item.id))
  })

  it("keeps a failed item retry from reading a service turned off after the first backup", async () => {
    let enabled = true
    const { engine, graphReads } = fixture(() => new Response(null, { status: 400 }), items, {
      services: () => enabled ? DEFAULT_SELECTION : { services: [] },
    })
    const source = await engine.waitForJob(engine.start(backupRequest))
    expect(jobStatus(source).canRetryFailed).toBe(true)
    enabled = false
    graphReads.length = 0
    const retry = await engine.waitForJob(engine.retryFailed(source)!)
    expect(retry).toMatchObject({ status: "Failed", exception: expect.stringContaining("Turn on the services") })
    expect(graphReads).toEqual([])
  })

  it("does not offer a delegated follow-up for a Backup Reader job", async () => {
    const { engine } = fixture(() => new Response(null, { status: 400 }), items, {
      unattendedTokens: () => ({ mode: "app-only", graph: async () => "reader", storage: async () => "storage" }),
    })
    const source = await engine.waitForJob(engine.start({ ...backupRequest, trigger: "scheduled" }))
    expect(source).toMatchObject({ authMode: "app-only", failures: items.length })
    expect(jobStatus(source).canRetryFailed).toBe(false)
    expect(engine.retryFailed(source)).toBeUndefined()
  })
})
