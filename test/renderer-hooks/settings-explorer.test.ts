import { rmSync } from "node:fs"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter, useLocation } from "react-router-dom"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { getSettingsCatalogEntry, resetSettingsCatalog, searchSettingsCatalog, setSettingsCatalogSource, settingsCatalogCategories } from "../../src/main/settings-catalog/catalog"
import { SettingsExplorer } from "../../src/renderer/pages/SettingsExplorerPage"
import { tempDir, writeCatalog } from "../settings-catalog-fixture"

vi.mock("@desktop/lib/bridge", () => ({ bridge: {} }))

const id = "device_vendor_msft_policy_config_defender_cloudblocklevel"
const tenant = { tenantId: "tenant-a", appId: "fixture", name: "Test tenant" }
const category = "Windows › Defender › Scan"
const scannedAt = "2026-12-01T10:00:00Z"
let folder: string
let requests: Array<Record<string, unknown>>
let scanned: boolean
let runScan: () => Promise<Response>
let locationSearch: string
let root: Root
let container: HTMLDivElement
let client: QueryClient

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  folder = tempDir()
  writeCatalog(folder, {
    categories: { windows: { n: "Windows" }, defender: { n: "Defender", p: "windows" }, scan: { n: "Scan", p: "defender" }, browser: { n: "Browser" } },
    settings: {
      [id]: { n: "Cloud Block Level", d: "Set the cloud protection level.", c: "scan", o: { [`${id}_0`]: "Default State", [`${id}_4`]: "High Plus" } },
      browser_tracking: { n: "Tracking prevention", d: "Block web tracking.", c: "browser" },
      ...Object.fromEntries(Array.from({ length: 42 }, (_, index) => [`test_${index}`, { n: `Test setting ${index}`, c: "browser" }])),
    },
  })
  setSettingsCatalogSource(folder)
  requests = []
  scanned = false
  runScan = async () => {
    scanned = true
    return Response.json({ saved: true, scannedAt })
  }
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    requests.push(body)
    if (body.action === "settings-explorer-search") return Response.json(await searchSettingsCatalog(body.query, body.category, body.page))
    if (body.action === "settings-explorer-categories") return Response.json(await settingsCatalogCategories())
    if (body.action === "settings-explorer-get") return Response.json(await getSettingsCatalogEntry(body.id))
    if (body.action === "oib-conflict-scan") return runScan()
    if (body.action === "settings-explorer-usage") return Response.json(scanned && body.tenantId === tenant.tenantId
      ? { scannedAt, partial: false, policies: [{ name: "Example policy", assignment: "assigned", values: ["High Plus"] }] }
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

function ExplorerLocation({ selected }: { selected: typeof tenant | null }) {
  locationSearch = useLocation().search
  return createElement(SettingsExplorer, { tenant: selected })
}

async function render(selected: typeof tenant | null, url = "/settings-explorer") {
  await act(async () => root.render(createElement(QueryClientProvider, { client },
    createElement(MemoryRouter, { initialEntries: [url] }, createElement(ExplorerLocation, { selected })))))
  await settle(() => expect(container.querySelector("ul")).not.toBeNull())
}

const button = (text: string) => [...container.querySelectorAll("button")].find(entry => entry.textContent?.includes(text))!
const details = () => container.querySelector('section[aria-label="Setting details"]')!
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
  expect(button("Cloud Block Level").textContent).toContain("Device")
  expect(button("Cloud Block Level").querySelector("[title]")?.textContent).toBe("… › Defender › Scan")
  expect(button("Cloud Block Level").querySelector("[title]")?.getAttribute("title")).toBe(category)
  expect(button("Cloud Block Level").textContent).not.toContain("Set the cloud protection level.")
  const scroll = vi.fn()
  Object.defineProperty(container.querySelector('section[aria-label="Catalog search"] > div'), "scrollIntoView", { value: scroll })
  await click("Next")
  expect(scroll).toHaveBeenCalledWith({ block: "nearest" })
  await settle(() => expect(container.textContent).toContain("Page 2 of 2"))
  search("clou")
  search("CLOUD Scan protection defender_cloudblocklevel")
  expect(requests.some(entry => entry.query === "clou")).toBe(false)
  await settle(() => expect(container.textContent).toContain("1 setting"))
  expect(new URLSearchParams(locationSearch).get("q")).toBe("CLOUD Scan protection defender_cloudblocklevel")
  expect(container.textContent).not.toContain("Tracking prevention")
  const filter = container.querySelector<HTMLSelectElement>('select[aria-label="Category"]')!
  await act(async () => {
    filter.value = "Browser"
    filter.dispatchEvent(new Event("change", { bubbles: true }))
  })
  await settle(() => expect(container.textContent).toContain("No settings match your search."))
  expect(new URLSearchParams(locationSearch).get("category")).toBe("Browser")
  expect(requests.filter(entry => entry.action === "settings-explorer-categories")).toHaveLength(1)
  expect(requests.every(entry => ["settings-explorer-search", "settings-explorer-categories"].includes(String(entry.action)))).toBe(true)
})

it("shows setting details and cached tenant policies, with a copy button and an explicit scan", async () => {
  const writeText = vi.fn(async (_value: string) => undefined)
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
  await render(null)
  await click("Cloud Block Level")
  await settle(() => expect(details().textContent).toContain("Set the cloud protection level."))
  const detail = details()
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
  expect(button("Rescan")).toBeDefined()
  expect(detail.querySelector("time")?.dateTime).toBe(scannedAt)
  expect(detail.querySelector("time")?.title).toBe(new Date(scannedAt).toLocaleString())
  expect(requests.filter(entry => entry.action === "oib-conflict-scan")).toEqual([{ action: "oib-conflict-scan", tenantId: tenant.tenantId, appId: tenant.appId }])
  await render({ ...tenant, tenantId: "tenant-b" })
  await settle(() => expect(detail.textContent).toContain("Scan the tenant to see where"))
  expect(detail.textContent).not.toContain("Example policy")
  Reflect.deleteProperty(navigator, "clipboard")
})

it("keeps a tenant scan running across settings and shows an amber warning for an unsaved scan", async () => {
  scanned = true
  let release!: (response: Response) => void
  runScan = () => new Promise(resolve => { release = resolve })
  await render(tenant)
  await click("Cloud Block Level")
  await settle(() => expect(button("Rescan")).toBeDefined())
  await click("Rescan")
  await click("Test setting 0")
  await settle(() => expect(details().querySelector("h2")?.textContent).toBe("Test setting 0"))
  expect(button("Scanning tenant…").disabled).toBe(true)
  expect(button("Scanning tenant…").getAttribute("aria-busy")).toBe("true")
  expect(details().querySelector('[role="status"]')?.textContent).toContain("You can keep browsing settings.")
  expect(requests.filter(entry => entry.action === "oib-conflict-scan")).toHaveLength(1)
  const warning = "The previous complete scan was kept."
  await act(async () => release(Response.json({ saved: false, warning, scannedAt })))
  await settle(() => expect(details().textContent).toContain(warning))
  const notice = [...details().querySelectorAll('[role="status"]')].find(element => element.textContent === warning)
  expect(notice?.className).toContain("text-amber")
  expect(details().querySelector('[role="alert"]')).toBeNull()
  expect(button("Rescan")).toBeDefined()
})

it("opens a linked setting outside the filtered results and keeps the selection when searching", async () => {
  await render(null, `/settings-explorer?q=tracking&category=Browser&setting=${id}`)
  await settle(() => expect(details().querySelector("code")?.textContent).toBe(id))
  expect(requests).toContainEqual({ action: "settings-explorer-search", query: "tracking", category: "Browser", page: 0 })
  expect(requests).toContainEqual({ action: "settings-explorer-get", id })
  expect(button("Cloud Block Level")).toBeUndefined()
  search("Test")
  await settle(() => expect(new URLSearchParams(locationSearch).get("q")).toBe("Test"))
  expect(new URLSearchParams(locationSearch).get("setting")).toBe(id)
  expect(details().querySelector("code")?.textContent).toBe(id)
})

it("reports an unknown linked setting", async () => {
  await render(null, "/settings-explorer?setting=unknown")
  await settle(() => expect(details().textContent).toContain("This setting is not in the bundled catalog."))
})
