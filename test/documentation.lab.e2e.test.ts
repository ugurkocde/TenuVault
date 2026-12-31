import { randomBytes, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import JSZip from "jszip"
import { expect, it } from "vitest"
import { createBridgedFetch } from "../src/main/api/fetch-bridge"
import { ApiHost } from "../src/main/api/host"
import { BackupEngine } from "../src/main/backup/engine"
import { DocumentationService } from "../src/main/documentation/service"
import { sourceHistory } from "../src/main/documentation/storage"
import { collectNativeEvidence, graphEvidenceReader } from "../src/main/frameworks/collector"
import { handleLocalBlobRequest } from "../src/main/storage/blob-emulator"
import { LocalBlobStore } from "../src/main/storage/local-blob-store"
import { POST } from "../src/portal/app/api/list-backups/route"
import { createEvidenceManifest } from "../src/shared/compliance/manifest"
import { DELEGATED_CLIENT_SECRET, localStorageAccountName } from "../src/shared/constants"
import { frameworks } from "../src/shared/frameworks/catalog"
import { INTUNE_TYPES } from "../src/shared/intune/registry"
import { fakeDeps } from "./feature-helpers"

// Explicit lab opt-in only. All writes stay in a private, disposable local directory.
const token = process.env.LAB_GRAPH_TOKEN
it.skipIf(!token || process.env.TENUVAULT_DOCUMENTATION_LAB !== "1")("documents an encrypted lab backup without further Graph access", async () => {
  const tenantId = "ffc10f05-e837-4803-81b1-7c4dee678c2a"
  const claims = JSON.parse(Buffer.from(token!.split(".")[1]!, "base64url").toString("utf8"))
  expect(claims.tid).toBe(tenantId)
  const clientId = claims.appid ?? claims.azp
  const storageAccountName = localStorageAccountName(tenantId)
  const root = await mkdtemp(join(tmpdir(), "e2e-tenuvault-documentation-"))
  const original = globalThis.fetch
  try {
    const store = new LocalBlobStore(join(root, "store"), [randomBytes(32)])
    const host = new ApiHost({ routes: { "/api/list-backups": { POST } } })
    let graph = 0
    const fetcher = createBridgedFetch({
      dispatch: request => host.dispatch(request),
      handleLocalBlob: request => handleLocalBlobRequest(store, request),
      getDelegatedToken: async () => { throw new Error("Unexpected token request") },
      fetch: async (input, init) => {
        const request = new Request(input, init)
        if (new URL(request.url).origin !== "https://graph.microsoft.com" || request.method !== "GET") throw new Error("Unexpected request")
        graph++
        return original(request, { redirect: "error" })
      },
    })
    globalThis.fetch = fetcher
    const folders = ["ConfigurationPolicies", "CompliancePolicies", "ConditionalAccessPolicies"]
    const deps = fakeDeps({ plans: { [tenantId]: "msp" }, now: () => new Date(),
      api: (path, tenant, options) => host.dispatch(new Request("http://tenuvault.internal" + path, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ tenantId: tenant, appId: clientId,
          clientSecret: DELEGATED_CLIENT_SECRET, storageAccountName, subscriptionId: "local", resourceGroupName: "local", ...options }) })) })
    const service = new DocumentationService({
      deps, appStore: deps.store, encrypted: true, fetch: fetcher,
      token: async () => { throw Error("Unexpected storage token request") },
      destination: async (_, format) => join(root, "result." + format), folder: async () => join(root, "reports"), backupFolder: () => join(root, "store"),
    })
    await mkdir(join(root, "reports"))
    await service.scheduler.configure(tenantId, {
      enabled: true, cadence: "each", keep: 2, format: "docx", folders: ["CompliancePolicies"],
    })
    const engine = new BackupEngine({ fetch: fetcher, services: () => ({ services: ["intune", "conditionalAccess"] }), getToken: async (_tenant, _client, scope) =>
      scope === "https://graph.microsoft.com/.default" ? token! : "local" })
    const job = await engine.waitForJob(engine.start({ tenantId, clientId, storageAccountName, trigger: "scheduled",
      scope: { excluded: INTUNE_TYPES.filter(t => !folders.includes(t.folder)).map(t => t.folder) } }))
    expect(job.status).toMatch(/^Completed/)
    const reads = graph
    const { sources } = await sourceHistory(deps, tenantId)
    expect(sources).toHaveLength(1)
    expect(sources[0]!.scheduled).toBe(true)
    const backupId = sources[0]!.id
    await service.sync(tenantId, backupId)
    await service.sync(tenantId)
    expect(service.scheduler.status(tenantId).last?.outcome).toBe("saved")
    expect(await readdir(join(root, "reports"))).toHaveLength(1)
    for (const format of ["pdf", "docx"] as const) {
      const preview = await service.preview({ tenantId, backupId, folders }, randomUUID())
      expect(preview.sections.every(s => s.count > 0)).toBe(true)
      expect((await service.save(preview.handle, format, true)).saved).toBe(true)
      const bytes = await readFile(join(root, "result." + format))
      if (format === "docx") expect(await (await JSZip.loadAsync(bytes)).file("word/document.xml")!.async("string")).toContain(backupId)
      else expect(bytes.toString("ascii", 0, 5)).toBe("%PDF-")
      console.log(format, bytes.length, preview.sections.map(s => [s.folder, s.status, s.count]))
    }
    expect(graph).toBe(reads)
    // Assessments are a separate explicit live action. Sample each family and retain real settings and assignments.
    const reader = graphEvidenceReader(token!)
    const data = await collectNativeEvidence({ ...reader, list: async path => {
      const rows = await reader.list(path)
      return path.endsWith("?$select=id") ? rows.slice(0, 1) : rows
    } })
    const selected = ["soc2", "iso-27001", "nis2-2022-2555", "dora-2022-2554"]
    for (const frameworkId of selected) {
      const native = frameworks.find(f => f.id === frameworkId)!.nativeId!
      const { assessment, rulesetSha256, snapshotSha256 } = await createEvidenceManifest(data, {}, native, "pro")
      const result = assessment.frameworks.find(f => f.framework.id === native)!
      expect(result.controls.length).toBeGreaterThan(0)
      deps.store.set("framework.native.v1." + tenantId + "." + frameworkId, JSON.stringify([{
        schemaVersion: 1, frameworkId, tenantId, runId: randomUUID(), rulesetSha256, snapshotSha256,
        assessment: { ...assessment, frameworks: [result] },
      }]))
    }
    const beforePack = graph
    const day = new Date().toISOString().slice(0, 10)
    const pack = await service.evidence({ tenantId, frameworks: selected, start: day, end: day, includeActors: false }, randomUUID())
    expect((await service.save(pack.handle, "zip", true)).digest).toMatch(/^[a-f0-9]{64}$/)
    const zip = await JSZip.loadAsync(await readFile(join(root, "result.zip")))
    expect(await zip.file("configuration.json")!.async("string")).toContain(backupId)
    const index = JSON.parse(await zip.file("control-to-source.json")!.async("string"))
    const checks = JSON.parse(await zip.file("technical-checks.json")!.async("string")).checks
    expect(checks.length).toBeGreaterThan(0)
    for (const id of selected) expect(index.controls.some((c: { framework: string }) => c.framework === id)).toBe(true)
    expect(graph).toBe(beforePack)
    console.log("Graph reads", { backup: reads, export: 0, assessments: graph - reads, failedReads: data.fetchErrors?.length })
    expect(data.fetchErrors?.length).toBe(0)
  } finally {
    globalThis.fetch = original
    await rm(root, { recursive: true, force: true })
  }
}, 300_000)

it.skipIf(!token || process.env.TENUVAULT_DOCUMENTATION_LAB !== "1")("exports current Intune and Entra settings on Community without backup storage", async () => {
  const tenantId = "ffc10f05-e837-4803-81b1-7c4dee678c2a"
  const claims = JSON.parse(Buffer.from(token!.split(".")[1]!, "base64url").toString("utf8"))
  expect(claims.tid).toBe(tenantId)
  const { graphCaller } = await import("../src/portal/lib/policies/graph-restore")
  const { setSettingsCatalogSource, resetSettingsCatalog } = await import("../src/main/settings-catalog/catalog")
  const root = await mkdtemp(join(tmpdir(), "e2e-tenuvault-configurations-"))
  let reads = 0
  let unexpected = 0
  const refuse = async (): Promise<never> => { unexpected++; throw Error("Unexpected request") }
  const deps = fakeDeps({
    plans: { [tenantId]: "community" }, now: () => new Date(), api: refuse,
    graph: () => graphCaller(token!, async (input, init) => {
      const request = new Request(input, init)
      if (new URL(request.url).origin !== "https://graph.microsoft.com" || request.method !== "GET") return refuse()
      reads++
      return fetch(request, { redirect: "error" })
    }),
  })
  const service = new DocumentationService({
    deps, appStore: deps.store, encrypted: true, token: refuse, folder: refuse, fetch: refuse,
    destination: async (_, format) => join(root, "configuration." + format),
  })
  try {
    setSettingsCatalogSource(join(process.cwd(), "resources/settings-catalog"))
    const live = await service.collect(tenantId, ["intune", "entra"], randomUUID())
    const selected = ["Settings Catalog and endpoint security", "Conditional Access policies"].map(label => {
      const item = live.sections.find(s => s.label === label)?.items.find(i => i.settings > 0)
      if (!item) throw Error("Missing live section: " + label)
      return item.index
    })
    const collected = reads
    expect(collected).toBeGreaterThan(0)
    const hits = await service.searchSettings(live.handle, "state")
    expect(hits.every(Number.isSafeInteger)).toBe(true)
    expect(hits).toContain(selected[1])
    expect(await service.searchSettings(live.handle, "setting count")).toContain(selected[0])
    expect(await service.exportLive(live.handle, selected, "docx", randomUUID())).toEqual({ saved: true })
    const file = await JSZip.loadAsync(await readFile(join(root, "configuration.docx")), { checkCRC32: true })
    const text = await file.file("word/document.xml")!.async("string")
    expect(["Settings Catalog and endpoint security", "Conditional Access policies"].every(label => text.includes(label))).toBe(true)
    expect(text.includes("Backup:")).toBe(false)
    expect(reads).toBe(collected)
    expect(unexpected).toBe(0)
  } finally {
    service.clear()
    resetSettingsCatalog()
    await rm(root, { recursive: true, force: true })
  }
}, 600_000)
