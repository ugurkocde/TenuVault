import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { SharedAdministration } from "../../src/renderer/components/SharedAdministration"
import { SecondaryCopies } from "../../src/renderer/components/SecondaryCopies"

const mocks = vi.hoisted(() => ({ managed: vi.fn(), copies: vi.fn(), openExternal: vi.fn() }))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: { backups: mocks, app: mocks } }))
vi.mock("~/contexts/TenantContext", () => ({ useTenants: () => [{ id: 1, name: "Example", credentials: { tenantId: "tenant" } }] }))
vi.mock("~/components/ConfirmDialog", () => ({ useConfirm: () => ({}) }))
vi.mock("../../src/renderer/lib/toast", () => ({ toast: vi.fn() }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const copies = { location: { kind: "folder", root: "Example" }, lastBackup: "backup-2026-12-15-010000",
  lastObject: "a".repeat(64) + ".tvc", capturedAt: "2026-12-15T01:00:00Z", lastVerified: Date.now(), needsAttention: 1, pending: 0 }
const service = { revision: 3, account: "tvlocal-example", copies, pending: 1, secondaryId: "id",
  policy: { schedule: { enabled: true, frequency: "daily", time: "01:00", timeZone: "Europe/Berlin" }, scope: { excluded: [] }, retentionDays: 30 },
  lastTick: "2026-12-16T04:00:00Z", lastSuccess: { time: copies.capturedAt, backup: copies.lastBackup },
  operations: [{ actor: "S-1-5-21-42", action: "recovery", completed: true, time: copies.capturedAt }] }
let root: Root
let container: HTMLDivElement
beforeEach(() => {
  vi.clearAllMocks()
  Object.defineProperty(navigator, "platform", { value: "Win32", configurable: true })
  container = document.body.appendChild(document.createElement("div"))
  root = createRoot(container)
  mocks.managed.mockResolvedValue(service)
  mocks.copies.mockResolvedValue(copies)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  Reflect.deleteProperty(navigator, "platform")
})

async function click(label: string) {
  const button = [...container.querySelectorAll("button")].find(b => b.textContent === label)
  expect(button, label).toBeDefined()
  await act(async () => button!.click())
}

it("keeps the setup guide on connection errors and distinguishes a paused licence from a scheduled run", async () => {
  mocks.managed.mockRejectedValueOnce(new Error("Cannot reach"))
  await act(async () => root.render(createElement(SharedAdministration)))
  await click("Connect to this computer’s service")
  expect(container.textContent).toContain("Cannot reach")
  await click("Open the Windows service setup guide")
  expect(mocks.openExternal).toHaveBeenCalledWith(expect.stringContaining("/multiple-admins/#share-a-schedule-on-one-windows-computer"))
  await click("Connect to this computer’s service")
  expect(container.textContent).toContain("Paused, refresh the service licence")
  expect(container.textContent).toContain("Last successful backup")
  expect(container.textContent).toContain("Last service check")
  expect(container.textContent).toContain("Export recovery key · Completed")
  expect(container.textContent).toContain("S-1-5-21-42")
  expect(container.textContent).toContain("Copies are failing, retention is paused")
  mocks.managed.mockResolvedValue({ ...service, expires: new Date(Date.now() + 3600000).toISOString() })
  await click("Reload shared settings")
  expect(container.textContent).toContain("Scheduled · Revision 3")
  const zone = [...container.querySelectorAll("select")].find(s => s.value === "Europe/Berlin")!
  await act(async () => { zone.value = "UTC"; zone.dispatchEvent(new Event("change", { bubbles: true })) })
  await click("Save shared settings")
  expect(mocks.managed).toHaveBeenLastCalledWith("tenant", expect.objectContaining({ policy: expect.objectContaining({
    schedule: expect.objectContaining({ timeZone: "UTC" }),
  }) }))
  await click("Save service recovery index…")
  expect(mocks.managed).toHaveBeenLastCalledWith("tenant", { action: "index" })
})

it("shows capture time and keeps retry and discard available for exhausted sources", async () => {
  await act(async () => root.render(createElement(SecondaryCopies, { active: true })))
  expect(container.textContent).toContain("Selected backup captured " + new Date(copies.capturedAt).toLocaleString())
  expect(container.textContent).toContain("Copies are failing, retention is paused")
  await click("Save recovery index…")
  await click("Retry now")
  await click("Discard pending and stop…")
  for (const action of ["index", "retry", "abandon"]) expect(mocks.copies).toHaveBeenCalledWith("tenant", { action })
})
