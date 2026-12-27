import { randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import JSZip from "jszip"
import { expect, it, onTestFinished, vi } from "vitest"
import { DocumentationService } from "../src/main/documentation/service"
import { liveReader } from "../src/main/documentation/live-reader"
import type { GraphCall } from "../src/portal/lib/policies/graph-restore"
import { fakeDeps, TENANT_A, TENANT_B } from "./feature-helpers"

const secret = "PRIVATE_PAYLOAD"
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "tv-config-"))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const graph = vi.fn<GraphCall>(async (_method, path): ReturnType<GraphCall> => {
    switch (path.split("?")[0]) {
      case "deviceManagement/deviceConfigurations":
        return { status: 200, body: { value: [{ id: "shared", displayName: "Camera policy", cameraBlocked: true, assignments: [], secret }] } }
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
  const deps = fakeDeps({ plans: { [TENANT_A]: "community" }, graph: () => graph, api, printPdf,
    tenant: id => id === TENANT_A ? { ...profile, storageAccountName: "" } : null,
    pdfBranding: vi.fn(),
  })
  const destination = vi.fn(async (name: string): Promise<string | undefined> => join(dir, name))
  const service = new DocumentationService({
    deps, appStore: deps.store, encrypted: true, fetch: vi.fn(), token: vi.fn(), folder: vi.fn(), destination,
  })
  onTestFinished(() => service.clear())
  const output = () => readFileSync(join(dir, destination.mock.lastCall![0]))
  return { service, graph, api, deps, destination, output, dir, printPdf }
}

it("exports selected live values without a backup, a storage account or any Graph requests at save time", async () => {
  const { service, graph, api, deps, destination, printPdf, output } = fixture()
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
  graph.mockClear()
  expect(await service.exportLive(live.handle, [camera.index], "pdf", randomUUID())).toEqual({ saved: true })
  expect(destination.mock.lastCall![0]).toMatch(/^Intune-configuration-.*\.pdf$/)
  const html = vi.mocked(deps.printPdf!).mock.calls[0]![0]
  expect(html).toContain("Camera policy")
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
  expect(deps.pdfBranding).not.toHaveBeenCalled()
  expect(graph).not.toHaveBeenCalled()
  expect(api).not.toHaveBeenCalled()
  expect([...deps.store.values]).toEqual([])
})

it("validates the workload and tenant before reading and keeps collected data scoped to the current session", async () => {
  const { service, graph, deps, destination } = fixture()
  for (const scope of [[], ["intune", "intune"], ["users"], ["https://example.com/"]])
    await expect(service.collect(TENANT_A, scope, randomUUID())).rejects.toThrow()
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
