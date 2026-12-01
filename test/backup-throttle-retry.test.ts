import { afterEach, describe, expect, it, vi } from "vitest"
import { backupRoutes, jobStatus } from "../src/main/api/desktop-routes"
import { NextRequest } from "../src/main/api/next-server-shim"
import { BackupEngine, NetworkCircuit } from "../src/main/backup/engine"
import { GraphSession } from "../src/main/backup/graph-session"
import { MAX_RETRY_DELAY_MS, retryDelay } from "../src/main/graph-retry"
import { INTUNE_TYPES } from "../src/shared/intune/registry"
import { coveredFolders } from "../src/shared/intune/scope"

const tenantId = "11111111-1111-1111-1111-111111111111"
const clientId = "22222222-2222-2222-2222-222222222222"
const storageAccountName = "contoso"
const scope = { excluded: INTUNE_TYPES.filter(type => type.folder !== "DeviceConfigurations").map(type => type.folder) }
const backupRequest = { tenantId, clientId, storageAccountName, scope }
const graphUrl = "https://graph.microsoft.com/beta/deviceManagement/deviceConfigurations"
const throttle = (delay = "0") => new Response(null, { status: 429, headers: { "Retry-After": delay } })

afterEach(() => vi.useRealTimers())

function fixture(read: (id: string) => Response | Promise<Response>) {
  const graphReads: string[] = []
  const snapshots = new Map<string, string>()
  const engine = new BackupEngine({
    fetch: async (input, init) => {
      const request = new Request(input, init)
      const url = new URL(request.url)
      if (url.hostname === "graph.microsoft.com") {
        const id = url.pathname.split("/").at(-1)!
        graphReads.push(id)
        if (id === "deviceConfigurations") return Response.json({ value: [
          { id: "recovered", displayName: "Recovered policy" },
          { id: "still-failing", displayName: "Still failing policy" },
          { id: "healthy", displayName: "Healthy policy" },
        ] })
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
  })
  return { engine, graphReads, snapshots }
}

describe("desktop Graph retry delay", () => {
  it("uses full jitter from zero to the capped exponential bound", () => {
    expect(retryDelay(undefined, 0, () => 0)).toBe(0)
    expect(retryDelay(undefined, 3, () => 0.25)).toBe(2000)
    expect(retryDelay(undefined, 30, () => 0.999)).toBeCloseTo(MAX_RETRY_DELAY_MS * 0.999)
  })

  it("honors the server's delays, including zero, without sampling jitter", () => {
    const random = vi.fn(() => 0.5)
    expect(retryDelay(throttle("7"), 4, random)).toBe(7000)
    expect(retryDelay(new Response(null, { status: 429, headers: { "x-ms-retry-after-ms": "4500", "Retry-After": "4" } }), 4, random)).toBe(4500)
    expect(retryDelay(throttle(), 4, random)).toBe(0)
    expect(() => retryDelay(throttle("301"), 4, random)).toThrow("longer than 5 minutes")
    expect(random).not.toHaveBeenCalled()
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
    const { engine, graphReads, snapshots } = fixture(id => id === "still-failing" && !fixed
      ? throttle() : Response.json({ id, assignments: [] }))
    const routes = backupRoutes(engine)
    const start = (input: object) => routes["/api/backup/start"]!.POST!(new NextRequest(new Request("https://tenuvault.internal/api/backup/start", {
      method: "POST",
      body: JSON.stringify(input),
    })))
    const run = engine.start(backupRequest)
    await vi.advanceTimersByTimeAsync(20_000)
    const source = await engine.waitForJob(run)
    const sourceManifest = `/intune-backups/${source.backupFolder}/metadata.json`
    const original = snapshots.get(sourceManifest)
    expect(jobStatus(source)).toMatchObject({ canRetryFailed: true })
    const target = { tenantId, storageAccountName, retryOf: source.id }
    expect((await start({ ...target, storageAccountName: "otherstorage" })).status).toBe(404)
    fixed = true
    graphReads.length = 0
    // Exercise a retry in the same folder timestamp as the original run.
    vi.setSystemTime(new Date(source.startTime))
    const response = await start({ ...target, itemIds: ["healthy"], appId: "ignored" })
    expect(response.status).toBe(200)
    const { jobId } = await response.json()
    await vi.advanceTimersByTimeAsync(1000)
    const retry = await engine.waitForJob(engine.get(jobId)!)
    expect(retry).toMatchObject({ status: "Completed", totalPolicies: 1, storageAccountName })
    expect(graphReads).toEqual(["still-failing"])
    expect(retry.backupFolder).not.toBe(source.backupFolder)
    expect(snapshots.get(sourceManifest)).toBe(original)
    const metadata = JSON.parse(snapshots.get(`/intune-backups/${retry.backupFolder}/metadata.json`)!)
    expect(metadata).toMatchObject({ RetryOf: source.id, Coverage: "Incomplete", Items: { "DeviceConfigurations/still-failing": expect.any(Object) } })
    expect([...coveredFolders(metadata)]).toEqual([])
    expect(jobStatus(retry)).toMatchObject({ canRetryFailed: false })
    expect((await start(target)).status).toBe(409)
  })
})
