import { afterEach, expect, it, vi } from "vitest"
import { BackupEngine, JOB_DEADLINE_MS } from "../src/main/backup/engine"
import { LARGE_TYPE_MS } from "../src/shared/large-backup"
import { registerTestTypes, testType, jwt, TENANT, CLIENT } from "./helpers/backup-fixture"
let undo: (() => void) | undefined
afterEach(() => { undo?.(); vi.useRealTimers(); vi.restoreAllMocks() })
it("keeps a healthy large type past 30 minutes and ends only that type at two hours", async () => {
  vi.useFakeTimers()
  const common = { volume: "large" as const, listOnly: true as const, apiVersion: "v1.0" as const }
  undo = registerTestTypes([testType("AuthorizationPolicy", "synthetic", common), testType("TokenLifetimePolicies", "next", common)])
  const files = new Map<string, string>()
  let pages = 0
  const engine = new BackupEngine({ getToken: async () => jwt({ scp: "Policy.Read.All" }), services: () => ({ services: ["entra"] }), fetch: (async (input, init) => {
    const url = new URL(String(input))
    if (url.hostname === "graph.microsoft.com") {
      if (url.pathname.endsWith("/next")) return Response.json({ value: [{ id: "kept" }] })
      return new Promise(resolve => { setTimeout(() => resolve(Response.json({ value: [], "@odata.nextLink": `https://graph.microsoft.com/v1.0/synthetic?page=${++pages}` })), 60_000) })
    }
    if (init?.method === "PUT") { files.set(url.pathname, String(init.body)); return new Response(null, { status: 201 }) }
    return new Response(null, { status: 404 })
  }) as typeof fetch })
  const job = engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: "contoso" })
  await vi.advanceTimersByTimeAsync(0)
  await vi.advanceTimersByTimeAsync(JOB_DEADLINE_MS + 60_000)
  expect(job.status).toBe("Running")
  await vi.advanceTimersByTimeAsync(LARGE_TYPE_MS - JOB_DEADLINE_MS - 60_000)
  await engine.waitForJob(job)
  expect(job.coverage).toBe("incomplete")
  const metadata = JSON.parse([...files].find(([name]) => name.endsWith("metadata.json"))![1])
  expect(metadata.FailedTypes).toContain("AuthorizationPolicy")
  expect(metadata.LargeItems.TokenLifetimePolicies.complete).toBe(true)
  expect(metadata.ItemCounts.TokenLifetimePolicies).toBe(1)
})

it("interrupts a large upload retry at the type deadline and keeps the next type running", async () => {
  vi.useFakeTimers()
  const common = { volume: "large" as const, listOnly: true as const, apiVersion: "v1.0" as const }
  undo = registerTestTypes([testType("AuthorizationPolicy", "synthetic", { ...common, readBudget: { durationMs: 1000, maxRequests: 10 } }), testType("TokenLifetimePolicies", "next", common)])
  const files = new Map<string, string>()
  const engine = new BackupEngine({ getToken: async () => jwt({ scp: "Policy.Read.All" }), services: () => ({ services: ["entra"] }), fetch: (async (input, init) => {
    const url = new URL(String(input))
    if (url.hostname === "graph.microsoft.com") return Response.json({ value: [{ id: url.pathname.endsWith("/next") ? "kept" : "slow" }] })
    if (url.pathname.endsWith("AuthorizationPolicy/slow.json")) return new Response(null, { status: 503, headers: { "Retry-After": "300" } })
    if (init?.method === "PUT") { files.set(url.pathname, String(init.body)); return new Response(null, { status: 201 }) }
    return new Response(null, { status: 404 })
  }) as typeof fetch })
  const job = engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: "contoso" })
  await vi.advanceTimersByTimeAsync(1000)
  await engine.waitForJob(job)
  const metadata = JSON.parse([...files].find(([name]) => name.endsWith("metadata.json"))![1])
  expect(job.coverage).toBe("incomplete")
  expect(metadata.LargeItems.AuthorizationPolicy.complete).toBe(false)
  expect(metadata.LargeItems.TokenLifetimePolicies.complete).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

it("ends a slow Intune audit archive before the ordinary half of a mixed backup runs out of time", async () => {
  vi.useFakeTimers()
  // The platform's timeout signals do not follow the fake clock.
  vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms)
    return controller.signal
  })
  const common = { listOnly: true as const, apiVersion: "v1.0" as const }
  undo = registerTestTypes([testType("AuthorizationPolicy", "synthetic", common), testType("TokenLifetimePolicies", "next", { ...common, volume: "large" as const })])
  const files = new Map<string, string>()
  let pages = 0
  let auditReads = 0
  const engine = new BackupEngine({ getToken: async () => jwt({ scp: "Policy.Read.All" }), services: () => ({ services: ["intune", "entra"] }), archiveIntuneAudit: () => true, fetch: (async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith("/auditEvents")) {
      auditReads++
      return new Promise((_resolve, reject) => { init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)) })
    }
    if (url.pathname.endsWith("/next")) return Response.json({ value: [{ id: "kept" }] })
    // The policies take 29 of the 30 minutes.
    if (url.hostname === "graph.microsoft.com" && !url.pathname.endsWith("/synthetic")) return Response.json({ value: [] })
    if (url.hostname === "graph.microsoft.com") return new Promise(resolve => { setTimeout(() => resolve(Response.json(++pages < 29 ? { value: [], "@odata.nextLink": `https://graph.microsoft.com/v1.0/synthetic?page=${pages}` } : { value: [{ id: "policy" }] })), 60_000) })
    if (init?.method === "PUT") { files.set(url.pathname, String(init.body)); return new Response(null, { status: 201 }) }
    if (url.searchParams.get("comp") === "list") return new Response("<EnumerationResults><Blobs></Blobs><NextMarker></NextMarker></EnumerationResults>")
    return new Response(null, { status: 404 })
  }) as typeof fetch })
  const job = engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: "contoso" })
  await vi.advanceTimersByTimeAsync(JOB_DEADLINE_MS + 60_000)
  await engine.waitForJob(job)
  expect(auditReads).toBeGreaterThan(0)
  expect(job.status).toBe("Completed")
  const metadata = JSON.parse([...files].find(([name]) => name.startsWith("/intune-backups/") && name.endsWith("metadata.json"))![1])
  expect(metadata).toMatchObject({ AuditArchiveWarning: true, ItemCounts: { AuthorizationPolicy: 1 } })
})

it("keeps the large phase when the archive and then the ordinary manifest are slow", async () => {
  vi.useFakeTimers()
  vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms)
    return controller.signal
  })
  const common = { listOnly: true as const, apiVersion: "v1.0" as const }
  undo = registerTestTypes([testType("AuthorizationPolicy", "synthetic", common), testType("TokenLifetimePolicies", "next", { ...common, volume: "large" as const })])
  const files = new Map<string, string>()
  let pages = 0
  let uploads = 0
  const engine = new BackupEngine({ getToken: async () => jwt({ scp: "Policy.Read.All" }), services: () => ({ services: ["intune", "entra"] }), archiveIntuneAudit: () => true, fetch: (async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith("/next")) return Response.json({ value: [{ id: "kept" }] })
    if (url.hostname === "graph.microsoft.com" && !url.pathname.endsWith("/synthetic")) return Response.json({ value: [] })
    // The policies take 29 of the 30 minutes.
    if (url.hostname === "graph.microsoft.com") return new Promise(resolve => { setTimeout(() => resolve(Response.json(++pages < 29 ? { value: [], "@odata.nextLink": `https://graph.microsoft.com/v1.0/synthetic?page=${pages}` } : { value: [{ id: "policy" }] })), 60_000) })
    if (url.searchParams.get("comp") === "list") return new Response("<EnumerationResults><Blobs></Blobs><NextMarker></NextMarker></EnumerationResults>")
    if (init?.method !== "PUT") return new Response(null, { status: 404 })
    if (url.pathname.endsWith("/auditEvents.json")) {
      uploads++
      return new Promise((_resolve, reject) => { init.signal?.addEventListener("abort", () => reject(init.signal!.reason)) })
    }
    // The first ordinary manifest is answered after the ordinary half is over.
    if (url.pathname.startsWith("/intune-backups/") && url.pathname.endsWith("/metadata.json") && !files.has(url.pathname)) await new Promise(resolve => { setTimeout(resolve, 15_000) })
    files.set(url.pathname, String(init.body))
    return new Response(null, { status: 201 })
  }) as typeof fetch })
  const job = engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: "contoso" })
  await vi.advanceTimersByTimeAsync(JOB_DEADLINE_MS + 120_000)
  await engine.waitForJob(job)
  expect(uploads).toBeGreaterThan(0)
  expect(job.status).toBe("Completed")
  const large = JSON.parse([...files].find(([name]) => !name.startsWith("/intune-backups/") && name.endsWith("metadata.json"))![1])
  expect(large.LargeItems.TokenLifetimePolicies).toMatchObject({ complete: true, count: 1 })
})

it("lets a large Intune audit archive upload as long as any other file", async () => {
  vi.useFakeTimers()
  vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms)
    return controller.signal
  })
  undo = registerTestTypes([testType("AuthorizationPolicy", "synthetic", { listOnly: true as const, apiVersion: "v1.0" as const })])
  const files = new Map<string, string>()
  const engine = new BackupEngine({ getToken: async () => jwt({ scp: "Policy.Read.All" }), services: () => ({ services: ["intune", "entra"] }), archiveIntuneAudit: () => true, fetch: (async (input, init) => {
    const url = new URL(String(input))
    if (url.hostname === "graph.microsoft.com") return Response.json({ value: url.pathname.endsWith("/synthetic") ? [{ id: "policy" }] : [] })
    if (url.searchParams.get("comp") === "list") return new Response("<EnumerationResults><Blobs></Blobs><NextMarker></NextMarker></EnumerationResults>")
    if (init?.method !== "PUT") return new Response(null, { status: 404 })
    if (url.pathname.endsWith("/auditEvents.json")) {
      await new Promise((resolve, reject) => {
        setTimeout(resolve, 60_000)
        init.signal?.addEventListener("abort", () => reject(init.signal!.reason))
      })
    }
    files.set(url.pathname, String(init.body))
    return new Response(null, { status: 201 })
  }) as typeof fetch })
  const job = engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: "contoso" })
  await vi.advanceTimersByTimeAsync(120_000)
  await engine.waitForJob(job)
  const metadata = JSON.parse([...files].find(([name]) => name.endsWith("metadata.json"))![1])
  expect(metadata.AuditArchive).toMatchObject({ count: 0 })
  expect(metadata).not.toHaveProperty("AuditArchiveWarning")
})

it("marks an archive upload that a cancelled run left unconfirmed", async () => {
  undo = registerTestTypes([testType("AuthorizationPolicy", "synthetic", { listOnly: true as const, apiVersion: "v1.0" as const })])
  const files = new Map<string, string>()
  const engine: BackupEngine = new BackupEngine({ getToken: async () => jwt({ scp: "Policy.Read.All" }), services: () => ({ services: ["intune", "entra"] }), archiveIntuneAudit: () => true, fetch: (async (input, init) => {
    const url = new URL(String(input))
    if (url.hostname === "graph.microsoft.com") return Response.json({ value: url.pathname.endsWith("/synthetic") ? [{ id: "policy" }] : [] })
    if (url.searchParams.get("comp") === "list") return new Response("<EnumerationResults><Blobs></Blobs><NextMarker></NextMarker></EnumerationResults>")
    if (init?.method !== "PUT") return new Response(null, { status: 404 })
    files.set(url.pathname, String(init.body))
    if (url.pathname.endsWith("/auditEvents.json")) {
      engine.cancel(job.id)
      throw new TypeError("connection lost")
    }
    return new Response(null, { status: 201 })
  }) as typeof fetch })
  const job = engine.start({ tenantId: TENANT, clientId: CLIENT, storageAccountName: "contoso" })
  await engine.waitForJob(job)
  expect(job.status).toBe("Cancelled")
  const metadata = JSON.parse([...files].find(([name]) => name.endsWith("metadata.json"))![1])
  expect(metadata).toMatchObject({ Status: "Cancelled", AuditArchiveWarning: true })
  expect(metadata).not.toHaveProperty("AuditArchive")
})
