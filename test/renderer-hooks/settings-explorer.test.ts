import { rmSync } from "node:fs"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { resetSettingsCatalog, searchSettingsCatalog, setSettingsCatalogSource } from "../../src/main/settings-catalog/catalog"
import { SettingsExplorer } from "../../src/renderer/pages/SettingsExplorerPage"
import { tempDir, writeCatalog } from "../settings-catalog-fixture"

vi.mock("@desktop/lib/bridge", () => ({ bridge: {} }))

const id = "device_vendor_msft_policy_config_defender_cloudblocklevel"
const tenant = { tenantId: "tenant-a", appId: "fixture", name: "Test tenant" }
const category = "Defender › Scan"
let folder: string
let requests: Array<Record<string, unknown>>
let scanned: boolean
let root: Root
let container: HTMLDivElement
let client: QueryClient

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  folder = tempDir()
  writeCatalog(folder, {
    categories: { defender: { n: "Defender" }, scan: { n: "Scan", p: "defender" }, browser: { n: "Browser" } },
    settings: {
      [id]: { n: "Cloud Block Level", d: "Set the cloud protection level.", c: "scan", o: { [`${id}_0`]: "Default State", [`${id}_4`]: "High Plus" } },
      browser_tracking: { n: "Tracking prevention", d: "Block web tracking.", c: "browser" },
      ...Object.fromEntries(Array.from({ length: 42 }, (_, index) => [`test_${index}`, { n: `Test setting ${index}`, c: "browser" }])),
    },
  })
  setSettingsCatalogSource(folder)
  requests = []
  scanned = false
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    requests.push(body)
    if (body.action === "settings-explorer-search") return Response.json(await searchSettingsCatalog(body.query, body.category, body.page))
    if (body.action === "oib-conflict-scan") {
      scanned = true
      return Response.json({ saved: true })
    }
    if (body.action === "settings-explorer-usage") return Response.json(scanned && body.tenantId === tenant.tenantId
      ? { scannedAt: "2026-12-01T10:00:00Z", partial: false, policies: [{ name: "Example policy", assignment: "assigned", values: ["High Plus"] }] }
      : { scannedAt: null, partial: false, policies: [] })
    throw new Error("Unexpected request")
  }))
  container = document.body.appendChild(document.createElement("div"))
  root = createRoot(container)
  client = new QueryClient()
})

afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  container.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  resetSettingsCatalog()
  rmSync(folder, { recursive: true, force: true })
})

async function settle(probe: () => void) {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
    probe()
  })
}

async function render(selected: typeof tenant | null) {
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(SettingsExplorer, { tenant: selected }))))
  await settle(() => expect(container.textContent).toContain("Cloud Block Level"))
}

const button = (text: string) => [...container.querySelectorAll("button")].find(entry => entry.textContent?.includes(text))!
async function click(text: string) {
  await act(async () => button(text).click())
}

function search(value: string) {
  const input = container.querySelector<HTMLInputElement>('input[type="search"]')!
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

it("debounces multiword search, filters by category and paginates without reading a tenant", async () => {
  await render(null)
  expect(container.textContent).toContain("Page 1 of 2")
  await click("Next")
  await settle(() => expect(container.textContent).toContain("Page 2 of 2"))
  search("clou")
  search("CLOUD Scan protection defender_cloudblocklevel")
  expect(requests.some(entry => entry.query === "clou")).toBe(false)
  await settle(() => expect(container.textContent).toContain("1 setting"))
  expect(container.textContent).toContain(category)
  expect(container.textContent).not.toContain("Tracking prevention")
  const filter = container.querySelector<HTMLSelectElement>('select[aria-label="Category"]')!
  await act(async () => {
    filter.value = "Browser"
    filter.dispatchEvent(new Event("change", { bubbles: true }))
  })
  await settle(() => expect(container.textContent).toContain("No settings match your search."))
  expect(requests.every(entry => entry.action === "settings-explorer-search")).toBe(true)
})

it("shows setting details and cached tenant policies, with a copy button and an explicit scan", async () => {
  const writeText = vi.fn(async (_value: string) => undefined)
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
  await render(null)
  await click("Cloud Block Level")
  const detail = container.querySelector('section[aria-label="Setting details"]')!
  expect(detail.textContent).toContain("Set the cloud protection level.")
  expect(detail.textContent).toContain("Default State")
  expect(detail.textContent).toContain("High Plus")
  expect(detail.textContent).toContain("Connect or select a tenant")
  expect(detail.querySelector("code")?.textContent).toBe(id)
  await click("Copy")
  expect(writeText).toHaveBeenCalledWith(id)
  await render(tenant)
  await settle(() => expect(detail.textContent).toContain("Scan the tenant to see where"))
  expect(requests.some(entry => entry.action === "oib-conflict-scan")).toBe(false)
  await click("Scan tenant")
  await settle(() => expect(detail.textContent).toContain("Example policy"))
  expect(detail.textContent).toContain("Assigned")
  expect(requests.filter(entry => entry.action === "oib-conflict-scan")).toEqual([{ action: "oib-conflict-scan", tenantId: tenant.tenantId, appId: tenant.appId }])
  await render({ ...tenant, tenantId: "tenant-b" })
  await settle(() => expect(detail.textContent).toContain("Scan the tenant to see where"))
  expect(detail.textContent).not.toContain("Example policy")
  Reflect.deleteProperty(navigator, "clipboard")
})
