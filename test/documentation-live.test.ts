import { randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import JSZip from "jszip"
import { expect, it, onTestFinished, vi } from "vitest"
import * as files from "../src/main/documentation/files"
import { DocumentationService } from "../src/main/documentation/service"
import { liveReader } from "../src/main/documentation/live-reader"
import { resetSettingsCatalog, setSettingsCatalogSource } from "../src/main/settings-catalog/catalog"
import type { LiveExportProgress } from "../src/shared/documentation"
import type { Plan } from "../src/shared/plans"
import type { GraphCall } from "../src/portal/lib/policies/graph-restore"
import { fakeDeps, TENANT_A, TENANT_B } from "./feature-helpers"
import { largeIntune, policyCount, policyId, policyName } from "./documentation-large-fixture"

const secret = "PRIVATE_PAYLOAD"
function fixture(plan: Plan = "community") {
  const dir = mkdtempSync(join(tmpdir(), "tv-config-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const graph = vi.fn<GraphCall>(async (_method, path): ReturnType<GraphCall> => {
    switch (path.split("?")[0]) {
      case "deviceManagement/deviceConfigurations":
        return { status: 200, body: { value: [
          { id: "shared", displayName: "Camera policy", cameraBlocked: true, assignments: [], secret },
          { id: "custom", displayName: "Custom profile", omaSettings: [{ value: secret }, { value: secret }], assignments: [] },
        ] } }
      case "deviceManagement/groupPolicyConfigurations":
        return { status: 200, body: { value: [{ id: "admx", displayName: "Managed browser", assignments: [] }] } }
      case "deviceManagement/groupPolicyConfigurations/admx/definitionValues":
        return { status: 200, body: { value: [{ definition: { id: "rule" }, enabled: true, presentationValues: [{ value: secret }] }] } }
      case "deviceAppManagement/androidManagedAppProtections":
        return { status: 200, body: { value: [{ id: "android", displayName: "Managed apps", screenCaptureBlocked: true, encryptAppData: true,
          appActionIfDeviceComplianceRequired: "wipe", requiredAndroidSafetyNetDeviceAttestationType: "basicIntegrity", assignments: [], apps: [] }] } }
      case "deviceManagement/windowsAutopilotDeploymentProfiles":
        return { status: 200, body: { value: [{ id: "autopilot", displayName: "Enrollment", language: "en-US", deviceNameTemplate: secret, assignments: [] }] } }
      case "deviceManagement/roleAssignments":
        return { status: 200, body: { value: [{ displayName: "Incomplete assignment without an ID" }] } }
      case "identity/conditionalAccess/policies":
        return { status: 200, body: { value: [{ id: "shared", displayName: "MFA for all", state: "enabled",
          conditions: { users: { includeUsers: ["All"] }, applications: { includeApplications: ["All"] } },
          grantControls: { operator: "OR", builtInControls: ["mfa"] } }] } }
      case "identity/conditionalAccess/namedLocations":
        return { status: 403, body: { error: { message: secret } } }
      default: return { status: 200, body: { value: [] } }
    }
  })
  const api = vi.fn()
  const profile = fakeDeps().tenant(TENANT_A)!
  const printPdf = vi.fn(async () => Buffer.from("%PDF-test"))
  const deps = fakeDeps({ plans: { [TENANT_A]: plan }, graph: () => graph, api, printPdf,
    tenant: id => id === TENANT_A ? { ...profile, storageAccountName: "" } : null,
    pdfBranding: vi.fn(async () => ({ companyName: "Contoso Consulting" })),
  })
  const destination = vi.fn(async (name: string): Promise<string | undefined> => join(dir, name))
  const access = vi.fn(async (_tenant: string, _evidence: boolean, _folders?: string[]) => {})
  const service = new DocumentationService({
    access, deps, appStore: deps.store, encrypted: true, fetch: vi.fn(), token: vi.fn(), folder: vi.fn(), destination,
  })
  onTestFinished(() => service.clear())
  const output = () => readFileSync(join(dir, destination.mock.lastCall![0]))
  return { access, service, graph, api, deps, destination, output, dir, printPdf }
}

it.each(["community", "pro", "msp"] as const)("%s exports live PDF and Word without backups, storage or Graph requests at save time", async plan => {
  const { service, graph, api, deps, destination, printPdf, output } = fixture(plan)
  const progress = vi.fn()
  const job = randomUUID()
  const live = await service.collect(TENANT_A, ["intune", "entra"], job, progress)
  expect(progress).toHaveBeenCalledWith(expect.objectContaining({ job, workload: "intune" }))
  expect(progress).toHaveBeenCalledWith(expect.objectContaining({ job, workload: "entra" }))
  expect(JSON.stringify(live)).not.toContain(secret)
  expect(JSON.stringify(live)).not.toMatch(/cameraBlocked|builtInControls|shared|backupId/)
  expect(live.sections.some(s => s.label === "Named locations" && s.status === "unavailable")).toBe(true)
  expect(live.sections.some(s => s.label === "Intune role assignments" && s.status === "partial" && !s.items.length)).toBe(true)
  const items = live.sections.flatMap(s => s.items)
  const camera = items.find(item => item.name === "Camera policy")!
  const mfa = items.find(item => item.name === "MFA for all")!
  expect(graph.mock.calls.every(([method]) => method === "GET")).toBe(true)
  expect(camera.index).not.toBe(mfa.index)
  expect(camera.omitted).toBe(1)
  for (const name of ["Custom profile", "Managed browser"]) {
    const section = live.sections.find(s => s.items.some(i => i.name === name))!
    expect(section.status).toBe("partial")
    expect(section.items.find(i => i.name === name)?.omitted).toBe(1)
  }
  expect(items.find(i => i.name === "Managed apps")).toMatchObject({ settings: 4 })
  expect(items.find(i => i.name === "Enrollment")).toMatchObject({ omitted: 1, settings: 1 })
  expect(live.sections.find(s => s.label === "Mobile and desktop apps")?.selectedFieldsOnly).toBe(true)
  expect(JSON.stringify(live)).not.toMatch(/screenCaptureBlocked|basicIntegrity|en-US|deviceNameTemplate/)
  graph.mockClear()
  expect(await service.exportLive(live.handle, [camera.index], "pdf", randomUUID())).toEqual({ saved: true })
  expect(destination.mock.lastCall![0]).toMatch(/^Intune-configuration-.*\.pdf$/)
  const html = vi.mocked(deps.printPdf!).mock.calls[0]![0]
  expect(html).toContain("Camera policy")
  expect(html).toContain("Top-level properties omitted")
  expect(html).toContain("Intune role assignments")
  expect(html).not.toContain("Incomplete assignment without an ID")
  expect(html).not.toMatch(/MFA for all|PRIVATE_PAYLOAD|Backup:|Named locations/)
  expect(output().toString()).toBe("%PDF-test")
  expect(printPdf).toHaveBeenCalledTimes(1)
  await service.exportLive(live.handle, [mfa.index], "docx", randomUUID())
  const xml = await (await JSZip.loadAsync(output())).file("word/document.xml")!.async("string")
  expect(xml).toContain("MFA for all")
  expect(xml).toContain("Access denied by Microsoft Graph.")
  expect(xml).not.toMatch(/Camera policy|Intune role assignments|PRIVATE_PAYLOAD|Backup:/)
  const brand = plan === "community" ? "TenuVault" : "Contoso Consulting"
  expect(html).toContain(brand)
  expect(xml).toContain(brand)
  if (plan === "community") expect(deps.pdfBranding).not.toHaveBeenCalled()
  else expect(deps.pdfBranding).toHaveBeenCalledWith(TENANT_A)
  expect(graph).not.toHaveBeenCalled()
  expect(api).not.toHaveBeenCalled()
  expect([...deps.store.values]).toEqual([])
})

it("searches only supported redacted settings with the original session, without another Graph read", async () => {
  const { service, graph, deps } = fixture()
  const { handle, sections } = await service.collect(TENANT_A, ["intune", "entra"], randomUUID())
  const index = (name: string) => sections.flatMap(s => s.items).find(i => i.name === name)!.index
  graph.mockClear()
  const search = (query: unknown) => service.searchSettings(handle, query)
  expect(await search(" Camera BLOCKED: yes ")).toEqual([index("Camera policy")])
  expect(await search("basic integrity")).toEqual([index("Managed apps")])
  expect(await search("state: enabled")).toEqual([index("MFA for all")])
  for (const query of [secret, "Top-level properties omitted", "OMA values", "presentation values", "deviceNameTemplate", "shared"])
    expect(await search(query)).toEqual([])
  for (const query of [null, [], " ", "a".repeat(201)]) await expect(search(query)).rejects.toThrow()
  expect(graph).not.toHaveBeenCalled()
  deps.actor = () => ({ id: "another", name: "Other" })
  await expect(search("state")).rejects.toThrow(/expired/)
  service.cancel(handle)
  await expect(search("state")).rejects.toThrow(/expired/)
})

it("collects, searches and exports every policy in a paged 2,624-policy Settings Catalog", async () => {
  setSettingsCatalogSource(join(process.cwd(), "resources/settings-catalog"))
  onTestFinished(resetSettingsCatalog)
  const { service, deps, graph, output } = fixture()
  graph.mockImplementation(largeIntune)
  const { handle, sections } = await service.collect(TENANT_A, ["intune"], randomUUID())
  const section = sections.find(s => s.label.startsWith("Settings Catalog"))!
  expect(section.status).toBe("complete")
  expect(section.items).toHaveLength(policyCount)
  expect(section.items.every(item => item.settings === 24 && item.assignments === 2)).toBe(true)
  expect(JSON.stringify(section)).not.toMatch(/PRIVATE_CANARY|Presharedkey|Archive Scanning|Pilot devices|settingDefinitionId/)
  graph.mockClear()
  const indexes = section.items.map(i => i.index)
  expect(await service.searchSettings(handle, "archive scanning")).toEqual(indexes)
  expect(await service.searchSettings(handle, "Turns off cloud protection")).toEqual(indexes.slice(-1))
  for (const term of ["PRIVATE_CANARY", "Presharedkey", "Value withheld", "Pilot devices", "device_vendor_msft_policy_config"])
    expect(await service.searchSettings(handle, term)).toEqual([])

  for (const format of ["pdf", "docx"]) {
    const job = randomUUID()
    const events: LiveExportProgress[] = []
    expect(await service.exportLive(handle, indexes, format, job, e => events.push(e))).toEqual({ saved: true })
    expect(events.every(e => e.job === job && e.total === policyCount)).toBe(true)
    expect([...new Set(events.map(e => e.phase))]).toEqual(["destination", "preparing", "rendering", "saving"])
    expect(events.at(-1)?.completed).toBe(policyCount)
    expect(JSON.stringify(events)).not.toMatch(/policy|canary|pilot|archive/i)
    // The test printer captures the precise HTML passed to Electron. Word
    // content comes from the actual archive after publication and CRC checks.
    const text = format === "pdf" ? vi.mocked(deps.printPdf!).mock.calls[0]![0]
      : await (await JSZip.loadAsync(output(), { checkCRC32: true })).file("word/document.xml")!.async("string")
    if (format === "pdf") expect(text.match(/class="compact"/g)).toHaveLength(policyCount)
    expect(text.match(/Windows endpoint protection \d{4}/g)).toEqual(indexes.map((_, n) => policyName(n)))
    expect(text.match(/10000000-0000-4000-8000-00000000\d{4}/g)).toEqual(indexes.map((_, n) => policyId(n)))
    expect(text.match(/Allow Archive Scanning/g)).toHaveLength(policyCount)
    expect(text.match(/PSExec and WMI commands/g)).toHaveLength(policyCount)
    expect(text.match(/Exclude group · Pilot devices/g)).toHaveLength(policyCount)
    expect(text.match(/Include All devices/g)).toHaveLength(policyCount)
    expect(text).toContain("Turns off Cloud Protection")
    expect(text).not.toContain("PRIVATE_CANARY")
    expect(await service.savedFile(handle, job, "reveal", async (_path, _action, verify) => verify())).toBe("ok")
  }
  expect(graph).not.toHaveBeenCalled()
}, 30_000)

it("validates the workload and tenant before reading and keeps collected data scoped to the current session", async () => {
  const { service, graph, deps, destination } = fixture()
  for (const scope of [[], ["intune", "intune"], ["users"], ["https://example.com/"]])
    await expect(service.collect(TENANT_A, scope, randomUUID())).rejects.toThrow()
  await expect(service.collect("invalid", ["entra"], randomUUID())).rejects.toThrow()
  await expect(service.collect(TENANT_B, ["entra"], randomUUID())).rejects.toThrow()
  expect(graph).not.toHaveBeenCalled()
  const initial = await service.collect(TENANT_A, ["entra"], randomUUID())
  expect(graph.mock.calls.some(([, path]) => path.startsWith("deviceManagement/"))).toBe(false)
  const save = (handle: string, indexes: number[] = [0]) => service.exportLive(handle, indexes, "pdf", randomUUID())
  for (const indexes of [[], [-1], [1.5], [0, 100000]]) await expect(save(initial.handle, indexes)).rejects.toThrow()
  const next = await service.collect(TENANT_A, ["intune"], randomUUID())
  await expect(save(initial.handle)).rejects.toThrow(/expired/)
  service.cancel(next.handle)
  await expect(save(next.handle)).rejects.toThrow(/expired/)
  const final = await service.collect(TENANT_A, ["entra"], randomUUID())
  deps.now = () => new Date("2028-01-01")
  await expect(save(final.handle)).rejects.toThrow(/expired/)
  expect(destination).not.toHaveBeenCalled()
})

it("keeps live collection and export running through unrelated account changes", async () => {
  const { service, destination, dir, output } = fixture()
  const pending = service.collect(TENANT_A, ["intune"], randomUUID())
  service.clear(TENANT_B)
  const { handle } = await pending
  service.clear(TENANT_B)
  destination.mockImplementationOnce(async name => {
    service.clear(TENANT_B)
    return join(dir, name)
  })
  await service.exportLive(handle, [0], "docx", randomUUID())
  const xml = await (await JSZip.loadAsync(output())).file("word/document.xml")!.async("string")
  expect(xml).toContain("Camera policy")
})

it.each([TENANT_A, undefined, "invalid"])("invalidates live work on account change %s", async changed => {
  const { service, destination, dir } = fixture()
  const pending = service.collect(TENANT_A, ["intune"], randomUUID())
  service.clear(changed)
  await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  const { handle } = await service.collect(TENANT_A, ["intune"], randomUUID())
  destination.mockImplementationOnce(async name => {
    service.clear(changed)
    return join(dir, name)
  })
  const save = () => service.exportLive(handle, [0], "docx", randomUUID())
  await expect(save()).rejects.toMatchObject({ name: "AbortError" })
  await expect(save()).rejects.toThrow(/expired/)
  expect(readdirSync(dir)).toEqual([])
})

function timedDialog(minutes: number) {
  const context = fixture()
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
  // Node's native AbortSignal.timeout uses internal timers outside the fake clock.
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException("Processing timed out", "TimeoutError")), ms)
    return controller.signal
  })
  onTestFinished(() => {
    timeout.mockRestore()
    vi.useRealTimers()
  })
  context.deps.now = () => new Date()
  context.destination.mockImplementation(async name => {
    vi.advanceTimersByTime(minutes * 60_000)
    return join(context.dir, name)
  })
  return context
}

it("gives a long collection its own timeout and starts the preview lifetime when collection finishes", async () => {
  const { service, graph } = timedDialog(0)
  graph.mockImplementationOnce(async () => {
    vi.advanceTimersByTime(29 * 60_000)
    return { status: 200, body: { value: [] } }
  })
  const { handle } = await service.collect(TENANT_A, ["intune"], randomUUID())
  vi.advanceTimersByTime(29 * 60_000)
  expect(await service.searchSettings(handle, "camera blocked")).toHaveLength(1)
  vi.advanceTimersByTime(60_000)
  await expect(service.searchSettings(handle, "camera blocked")).rejects.toThrow(/expired/)
})

it.each(["pdf", "docx"])("allows an eleven-minute dialog before processing a live %s", async format => {
  const { service, output } = timedDialog(11)
  const preview = await service.collect(TENANT_A, ["entra"], randomUUID())
  await expect(service.exportLive(preview.handle, [0], format, randomUUID())).resolves.toEqual({ saved: true })
  if (format === "pdf") expect(output().toString()).toBe("%PDF-test")
  else expect(await (await JSZip.loadAsync(output())).file("word/document.xml")!.async("string")).toContain("MFA for all")
})

it("expires the collection after thirty minutes even with the dialog open", async () => {
  const { service, dir, printPdf } = timedDialog(30)
  const preview = await service.collect(TENANT_A, ["entra"], randomUUID())
  await expect(service.exportLive(preview.handle, [0], "pdf", randomUUID())).rejects.toThrow(/expired/)
  expect(printPdf).not.toHaveBeenCalled()
  expect(readdirSync(dir)).toEqual([])
})

it("keeps the job reserved and cancellable while choosing a destination", async () => {
  const { service, destination, dir, printPdf } = timedDialog(11)
  const preview = await service.collect(TENANT_A, ["entra"], randomUUID())
  const job = randomUUID()
  const save = () => service.exportLive(preview.handle, [0], "pdf", job)
  destination.mockImplementationOnce(async name => {
    vi.advanceTimersByTime(11 * 60_000)
    await expect(save()).rejects.toThrow(/Another report/)
    service.cancel(job)
    return join(dir, name)
  })
  await expect(save()).rejects.toMatchObject({ name: "AbortError" })
  expect(printPdf).not.toHaveBeenCalled()
  expect(readdirSync(dir)).toEqual([])
  await expect(save()).resolves.toEqual({ saved: true })
})

it("stops waiting on a stalled destination dialog and never publishes to a late destination", async () => {
  const { service, destination, dir, printPdf } = fixture()
  const { handle } = await service.collect(TENANT_A, ["entra"], randomUUID())
  let resolve!: (path: string) => void
  destination.mockReturnValueOnce(new Promise<string>(done => { resolve = done }))
  const job = randomUUID()
  const save = service.exportLive(handle, [0], "pdf", job)
  await vi.waitFor(() => expect(destination).toHaveBeenCalledOnce())
  service.cancel(job)
  await expect(save).rejects.toMatchObject({ name: "AbortError" })
  resolve(join(dir, "late.pdf"))
  expect(printPdf).not.toHaveBeenCalled()
  expect(readdirSync(dir)).toEqual([])
})

it("cancels the export before staging when the final progress update arrives", async () => {
  const { service, dir } = fixture()
  const { handle } = await service.collect(TENANT_A, ["entra"], randomUUID())
  const job = randomUUID()
  await expect(service.exportLive(handle, [0], "docx", job, event => {
    if (event.phase === "saving") service.cancel(job)
  })).rejects.toMatchObject({ name: "AbortError" })
  expect(readdirSync(dir)).toEqual([])
})

it("aborts live processing ten minutes after the destination is chosen", async () => {
  const { service, dir, printPdf } = timedDialog(11)
  const preview = await service.collect(TENANT_A, ["entra"], randomUUID())
  printPdf.mockImplementationOnce(async () => {
    vi.advanceTimersByTime(10 * 60_000)
    return Buffer.from("%PDF-test")
  })
  await expect(service.exportLive(preview.handle, [0], "pdf", randomUUID())).rejects.toMatchObject({ name: "TimeoutError" })
  expect(printPdf).toHaveBeenCalledOnce()
  expect(readdirSync(dir)).toEqual([])
})

it.each(["actor", "plan", "cancel"])("rechecks %s during the live save dialog and leaves no file", async change => {
  const { service, deps, destination, dir } = fixture()
  const preview = await service.collect(TENANT_A, ["entra"], randomUUID())
  const job = randomUUID()
  destination.mockImplementation(async name => {
    if (change === "actor") deps.actor = () => ({ id: "changed", name: "Other" })
    if (change === "plan") deps.plan = async () => "pro"
    if (change === "cancel") service.cancel(job)
    return join(dir, name)
  })
  await expect(service.exportLive(preview.handle, [0], "pdf", job)).rejects.toThrow()
  expect(readdirSync(dir)).toEqual([])
})

it.each(["plan", "connection", "recheck"])("cancels refresh during a stalled %s check and keeps the saved file", async stage => {
  const { service, graph, deps } = fixture()
  const { handle } = await service.collect(TENANT_A, ["entra"], randomUUID())
  const saved = randomUUID()
  await service.exportLive(handle, [0], "pdf", saved)
  graph.mockClear()
  const stall = vi.fn(() => new Promise<never>(() => {}))
  if (stage === "connection") vi.spyOn(deps, "graph").mockImplementationOnce(stall)
  else {
    const plan = vi.spyOn(deps, "plan")
    if (stage === "recheck") plan.mockResolvedValueOnce("community")
    plan.mockImplementationOnce(stall)
  }
  const job = randomUUID()
  const refresh = service.collect(TENANT_A, ["entra"], job)
  await vi.waitFor(() => expect(stall).toHaveBeenCalledOnce())
  service.cancel(job)
  await expect(refresh).rejects.toMatchObject({ name: "AbortError" })
  if (stage !== "recheck") expect(graph).not.toHaveBeenCalled()
  await expect(service.savedFile(handle, saved, "open", async () => "ok")).resolves.toBe("ok")
})

it.each(["plan", "pdfBranding"] as const)("cancels a stalled %s check before publishing an export", async stage => {
  const { service, deps, dir, printPdf } = fixture("pro")
  const { handle } = await service.collect(TENANT_A, ["entra"], randomUUID())
  const stall = vi.fn(() => new Promise<never>(() => {}))
  vi.spyOn(deps, stage).mockImplementationOnce(stall)
  const job = randomUUID()
  const save = service.exportLive(handle, [0], "pdf", job)
  await vi.waitFor(() => expect(stall).toHaveBeenCalledOnce())
  service.cancel(job)
  await expect(save).rejects.toMatchObject({ name: "AbortError" })
  expect(printPdf).not.toHaveBeenCalled()
  expect(readdirSync(dir)).toEqual([])
})

it.each(["intune", "entra"])("cancels a stalled %s refresh without losing the previous export", async workload => {
  const { service, graph } = fixture()
  const { handle } = await service.collect(TENANT_A, [workload], randomUUID())
  const saved = randomUUID()
  await service.exportLive(handle, [0], "pdf", saved)
  graph.mockClear().mockImplementation(() => new Promise(() => {}))
  const job = randomUUID()
  const refresh = service.collect(TENANT_A, [workload], job)
  await vi.waitFor(() => expect(graph).toHaveBeenCalled())
  service.cancel(job)
  await expect(refresh).rejects.toMatchObject({ name: "AbortError" })
  for (const [, , , options] of graph.mock.calls) {
    expect(() => options!.beforeAttempt!()).toThrow(/aborted/i)
  }
  await expect(service.savedFile(handle, saved, "open", async () => "ok")).resolves.toBe("ok")
})

it("follows valid configuration pages and refuses links outside the original resource, loops and invalid collections", async () => {
  const base = "https://graph.microsoft.com/v1.0/"
  const graph = vi.fn<GraphCall>()
  const reader = liveReader(TENANT_A, graph, new AbortController().signal, vi.fn())
  const page = (link: string) => ({ status: 200, body: { value: [{ id: "1" }], "@odata.nextLink": link } })
  graph.mockResolvedValueOnce(page(base + "applications?$skiptoken=A%2BB")).mockResolvedValueOnce({ status: 200, body: { value: [{ id: "2" }] } })
  expect(await reader.list("applications", { version: "v1.0" })).toEqual([{ id: "1" }, { id: "2" }])
  expect(graph.mock.lastCall?.[1]).toBe("applications?$skiptoken=A%2BB")
  for (const link of [base + "applications", base + "users", "https://example.com/v1.0/applications", base + "applications#fragment"]) {
    graph.mockClear().mockResolvedValueOnce(page(link))
    await expect(reader.list("applications", { version: "v1.0" })).rejects.toThrow()
    expect(graph).toHaveBeenCalledTimes(1)
  }
  graph.mockResolvedValueOnce({ status: 200, body: { value: [null] } })
  await expect(reader.list("applications")).rejects.toThrow()
})

it("hands only the latest intact export to a native action, without reading Graph again", async () => {
  const { service, graph, dir, destination } = fixture()
  const { handle } = await service.collect(TENANT_A, ["entra"], randomUUID())
  const use = vi.fn(async () => "ok" as const)
  graph.mockClear()
  const pdf = randomUUID()
  const word = randomUUID()
  expect(await service.savedFile(handle, pdf, "open", use)).toBe("unavailable")
  await service.exportLive(handle, [0], "pdf", pdf)
  const opening = service.savedFile(handle, pdf, "open", use)
  expect(await service.savedFile(handle, pdf, "send", use)).toBe("failed")
  expect(await opening).toBe("ok")
  expect(use).toHaveBeenLastCalledWith(join(dir, destination.mock.lastCall![0]), "open", expect.any(Function))
  await service.exportLive(handle, [0], "docx", word)
  expect(await service.savedFile(handle, pdf, "send", use)).toBe("unavailable")
  expect(await service.savedFile(handle, word, "send", use)).toBe("ok")
  const path = join(dir, destination.mock.lastCall![0])
  expect(use).toHaveBeenLastCalledWith(path, "send", expect.any(Function))
  expect(() => service.savedFile(handle, path, "open", use)).toThrow()
  expect(() => service.savedFile(handle, word, path, use)).toThrow()
  expect(await service.savedFile(randomUUID(), word, "open", use)).toBe("unavailable")
  writeFileSync(path, Buffer.alloc(readFileSync(path).length))
  expect(await service.savedFile(handle, word, "send", use)).toBe("unavailable")
  rmSync(path)
  expect(await service.savedFile(handle, word, "open", use)).toBe("unavailable")
  expect(use).toHaveBeenCalledTimes(2)
  expect(graph).not.toHaveBeenCalled()
})

it.each(["cancel", "sign-out", "expire", "actor"])("blocks access to the saved file after %s", async change => {
  const { service, deps } = fixture()
  const { handle } = await service.collect(TENANT_A, ["entra"], randomUUID())
  const use = vi.fn()
  const job = randomUUID()
  await service.exportLive(handle, [0], "pdf", job)
  if (change === "cancel") service.cancel(handle)
  if (change === "sign-out") service.clear(TENANT_A)
  if (change === "expire") deps.now = () => new Date("2028-01-01")
  if (change === "actor") deps.actor = () => ({ id: "changed", name: "Other" })
  expect(await service.savedFile(handle, job, "send", use)).toBe("unavailable")
  expect(use).not.toHaveBeenCalled()
})

it("allows retry after temporary access checks fail without handing off an unverified file", async () => {
  const { service, deps } = fixture()
  const { handle } = await service.collect(TENANT_A, ["entra"], randomUUID())
  const job = randomUUID()
  await service.exportLive(handle, [0], "pdf", job)
  const use = vi.fn(async () => "ok" as const)
  const open = () => service.savedFile(handle, job, "open", use)
  vi.spyOn(deps, "plan").mockRejectedValueOnce(Error("temporary license error"))
  expect(await open()).toBe("failed")
  const read = vi.spyOn(files, "matchingDocument")
  onTestFinished(() => read.mockRestore())
  read.mockRejectedValueOnce(Object.assign(Error("locked"), { code: "EBUSY" }))
  expect(await open()).toBe("failed")
  expect(use).not.toHaveBeenCalled()
  expect(await open()).toBe("ok")
  expect(use).toHaveBeenCalledOnce()
})

it.each(["plan", "file"])("cancels a stalled %s check before native handoff and allows retry", async stage => {
  const { service, deps } = fixture()
  const { handle } = await service.collect(TENANT_A, ["entra"], randomUUID())
  const job = randomUUID()
  await service.exportLive(handle, [0], "pdf", job)
  const use = vi.fn(async () => "ok" as const)
  const stall = vi.fn(() => new Promise<never>(() => {}))
  if (stage === "plan") vi.spyOn(deps, "plan").mockImplementationOnce(stall)
  else {
    const read = vi.spyOn(files, "matchingDocument").mockImplementationOnce(stall)
    onTestFinished(() => read.mockRestore())
  }
  const opening = service.savedFile(handle, job, "open", use)
  await vi.waitFor(() => expect(stall).toHaveBeenCalledOnce())
  service.cancel(job)
  expect(await opening).toBe("cancelled")
  expect(use).not.toHaveBeenCalled()
  expect(await service.savedFile(handle, job, "open", use)).toBe("ok")
})

it("revalidates the file and the session before a delayed manual handoff", async () => {
  const { service } = fixture()
  const { handle } = await service.collect(TENANT_A, ["entra"], randomUUID())
  const job = randomUUID()
  await service.exportLive(handle, [0], "pdf", job)
  const result = await service.savedFile(handle, job, "send", async (path, _action, verify) => {
    const original = readFileSync(path)
    writeFileSync(path, "changed")
    expect(await verify()).toBe("unavailable")
    writeFileSync(path, original)
    expect(await verify()).toBe("ok")
    service.clear(TENANT_A)
    return verify()
  })
  expect(result).toBe("unavailable")
})

it("rechecks the original ticket workloads after revocation for search and export", async () => {
  const { service, access, destination } = fixture()
  const { handle } = await service.collect(TENANT_A, ["intune", "entra"], randomUUID())
  access.mockRejectedValue(new Error("revoked"))
  await expect(service.searchSettings(handle, "camera")).rejects.toThrow("revoked")
  await expect(service.exportLive(handle, [0], "pdf", randomUUID())).rejects.toThrow()
  expect(access).toHaveBeenCalledWith(TENANT_A, false, ["DeviceConfigurations", "ConditionalAccessPolicies"])
  expect(destination).not.toHaveBeenCalled()
})
