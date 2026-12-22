import { rmSync } from "node:fs"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter, useLocation, useNavigate, type NavigateFunction } from "react-router-dom"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { getSettingsCatalogEntry, resetSettingsCatalog, searchSettingsCatalog, setSettingsCatalogSource, settingsCatalogCategories } from "../../src/main/settings-catalog/catalog"
import { SettingsExplorer } from "../../src/renderer/pages/SettingsExplorerPage"
import { tempDir, writeCatalog } from "../settings-catalog-fixture"

vi.mock("~/contexts/TenantContext", () => ({ useTenants: () => [], useSelectedTenant: () => ({}) }))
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
let navigate: NavigateFunction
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
    if (body.action === "settings-explorer-search") {
      const configured = body.configured ? (scanned ? new Set([id]) : null) : undefined
      const result = await searchSettingsCatalog(body.query, body.category, body.page, { scope: body.scope, ...(configured !== undefined ? { ids: configured ?? new Set() } : {}) })
      return Response.json(configured === undefined ? result : { ...result, scanned: configured !== null })
    }
    if (body.action === "settings-explorer-categories") return Response.json(await settingsCatalogCategories())
    if (body.action === "settings-explorer-get") return Response.json(await getSettingsCatalogEntry(body.id))
    if (body.action === "oib-conflict-scan") return runScan()
    if (body.action === "settings-explorer-usage") return Response.json(scanned && body.tenantId === tenant.tenantId
      ? { scannedAt, partial: false, policies: body.id === id ? [
        { name: "Example policy", assignment: "assigned", values: ["High Plus"], id: "policy-1", folder: "ConfigurationPolicies", oib: true },
        { name: "Second policy", assignment: "assigned", values: ["High Plus"], id: "policy-2", folder: "ConfigurationPolicies", oib: false },
        { name: "Pilot policy", assignment: "unassigned", values: ["Default State"], id: "policy-3", folder: "ConfigurationPolicies", oib: false },
      ] : [] }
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
  navigate = useNavigate()
  return createElement(SettingsExplorer, { tenant: selected })
}

async function render(selected: typeof tenant | null, url = "/settings-explorer") {
  await act(async () => root.render(createElement(QueryClientProvider, { client },
    createElement(MemoryRouter, { initialEntries: [url] }, createElement(ExplorerLocation, { selected })))))
  await settle(() => expect(container.querySelector("ul")).not.toBeNull())
}

const button = (text: string) => [...container.querySelectorAll("button")].find(entry => entry.textContent?.includes(text))!
const details = () => container.querySelector('section[aria-label="Setting details"]')!
const searchInput = () => container.querySelector<HTMLInputElement>('input[type="search"]')!
async function click(text: string) {
  await act(async () => button(text).click())
}

function type(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}
const search = (value: string) => type(searchInput(), value)
const categoryInput = () => container.querySelector<HTMLInputElement>('input[aria-label="Category"]')!

it("debounces multiword search, filters by category and paginates without reading a tenant", async () => {
  await render(null)
  expect(container.textContent).toContain("Page 1 of 2")
  expect(button("Cloud Block Level").textContent).toContain("Device")
  expect(button("Cloud Block Level").querySelector('[title="Cloud Block Level"]')?.textContent).toBe("Cloud Block Level")
  expect(button("Cloud Block Level").querySelector(`[aria-hidden="true"][title="${category}"]`)?.textContent).toBe("… › Defender › Scan")
  expect(button("Cloud Block Level").querySelector(".sr-only")?.textContent).toBe(category)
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
  expect([...container.querySelectorAll("datalist option")].map(option => option.getAttribute("value"))).toContain("Browser")
  type(categoryInput(), "Brow")
  expect(new URLSearchParams(locationSearch).get("category")).toBeNull()
  type(categoryInput(), "Browser")
  await settle(() => expect(container.textContent).toContain("No settings match your search."))
  expect(new URLSearchParams(locationSearch).get("category")).toBe("Browser")
  expect(requests.filter(entry => entry.action === "settings-explorer-categories")).toHaveLength(1)
  expect(requests.every(entry => ["settings-explorer-search", "settings-explorer-categories"].includes(String(entry.action)))).toBe(true)
})

it("replaces a pending search draft when navigating to an earlier query", async () => {
  await render(null, "/settings-explorer?q=tracking")
  search(" Test ")
  await settle(() => expect(new URLSearchParams(locationSearch).get("q")).toBe("Test"))
  search("pending search")
  await act(async () => { void navigate("?q=tracking") })
  expect(searchInput().value).toBe("tracking")
  await settle(() => expect(button("Tracking prevention")).toBeDefined())
  expect(locationSearch).toBe("?q=tracking")
})

it("drops a pending search draft when navigation changes only the selected setting", async () => {
  await render(null, "/settings-explorer?q=tracking")
  vi.useFakeTimers()
  try {
    search("track")
    const destination = "?q=tracking&setting=browser_tracking"
    await act(async () => { void navigate(destination) })
    await act(async () => vi.advanceTimersByTime(200))
    expect(searchInput().value).toBe("tracking")
    expect(locationSearch).toBe(destination)
  } finally {
    vi.useRealTimers()
  }
})

it.each(["setting", "category"])("keeps a pending search draft after writing the %s", async parameter => {
  await render(null, "/settings-explorer?q=tracking")
  vi.useFakeTimers()
  try {
    search("Test")
    const value = parameter === "setting" ? "browser_tracking" : "Browser"
    if (parameter === "setting") {
      await click("Tracking prevention")
    } else {
      type(categoryInput(), value)
    }
    expect(searchInput().value).toBe("Test")
    await act(async () => vi.advanceTimersByTime(200))
    const params = new URLSearchParams(locationSearch)
    expect(params.get("q")).toBe("Test")
    expect(params.get(parameter)).toBe(value)
  } finally {
    vi.useRealTimers()
  }
})

it("keeps typing while a debounced URL write is landing", async () => {
  await render(null, "/settings-explorer?q=tracking&category=Browser")
  vi.useFakeTimers()
  try {
    search("Tes")
    act(() => {
      vi.advanceTimersByTime(200)
      expect(new URLSearchParams(locationSearch).get("q")).toBe("tracking")
      search("Test")
    })
    expect(new URLSearchParams(locationSearch).get("q")).toBe("Tes")
    expect(searchInput().value).toBe("Test")
    await act(async () => {
      button("Tracking prevention").click()
      vi.advanceTimersByTime(200)
    })
    expect(new URLSearchParams(locationSearch)).toEqual(new URLSearchParams("q=Test&category=Browser&setting=browser_tracking"))
  } finally {
    vi.useRealTimers()
  }
})

it("resets pagination when the URL search or category changes", async () => {
  await render(null, "/settings-explorer?q=Test")
  await click("Next")
  await settle(() => expect(container.textContent).toContain("Page 2 of 2"))
  await act(async () => { void navigate("?q=setting") })
  await settle(() => expect(container.textContent).toContain("Page 1 of 2"))
  await click("Next")
  await settle(() => expect(container.textContent).toContain("Page 2 of 2"))
  await act(async () => { void navigate("?q=setting&category=Browser") })
  await settle(() => expect(container.textContent).toContain("Page 1 of 2"))
  expect(requests).toContainEqual({ action: "settings-explorer-search", query: "setting", category: "", page: 0 })
  expect(requests).toContainEqual({ action: "settings-explorer-search", query: "setting", category: "Browser", page: 0 })
})

it("removes an unknown category and keeps the URL search", async () => {
  await render(null, "/settings-explorer?q=tracking&category=Unknown")
  await settle(() => expect(button("Tracking prevention")).toBeDefined())
  expect(locationSearch).toBe("?q=tracking")
  expect(categoryInput().value).toBe("")
})

it("retries the category list when it fails to load", async () => {
  const fetch = vi.mocked(globalThis.fetch)
  const original = fetch.getMockImplementation()!
  fetch.mockImplementation((...args) => JSON.parse(String(args[1]?.body)).action === "settings-explorer-categories"
    ? Promise.resolve(Response.json({ error: "Categories unavailable" }, { status: 500 }))
    : original(...args))
  await render(null)
  await settle(() => expect(button("Try again")?.type).toBe("button"))
  fetch.mockImplementation(original)
  await click("Try again")
  await settle(() => expect(container.querySelector('input[aria-label="Category"]')).not.toBeNull())
})

it("shows setting details and cached tenant policies, with a copy button and an explicit scan", async () => {
  const writeText = vi.fn(async (_value: string) => undefined)
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
  await render(null)
  await click("Cloud Block Level")
  expect(details().textContent).toContain("Set the cloud protection level.")
  expect(requests.some(entry => entry.action === "settings-explorer-get")).toBe(false)
  const detail = details()
  expect(detail.textContent).toContain("Set the cloud protection level.")
  expect(detail.textContent).toContain("Default State")
  expect(detail.textContent).toContain("High Plus")
  expect(detail.querySelector('a[href="/portal/onboarding"]')?.textContent).toBe("Connect a tenant")
  expect(detail.querySelector("code")?.textContent).toBe(id)
  await click("Copy")
  expect(writeText).toHaveBeenCalledWith(id)
  await render(tenant)
  await settle(() => expect(detail.textContent).toContain("Scan the tenant to see where"))
  expect(detail.textContent).not.toContain("OpenIntuneBaseline:")
  expect(requests.some(entry => entry.action === "oib-conflict-scan")).toBe(false)
  await click("Scan tenant")
  await settle(() => expect(detail.textContent).toContain("Example policy"))
  expect(detail.textContent).toContain("Assigned")
  expect(button("Rescan")).toBeDefined()
  expect(detail.querySelector("time")?.dateTime).toBe(scannedAt)
  expect(detail.querySelector("time")?.title).toBe(new Date(scannedAt).toLocaleString())
  expect(detail.querySelector("time")?.parentElement?.nextElementSibling?.textContent)
    .toBe("OpenIntuneBaseline: set to High Plus by 1 deployed OIB policy.")
  expect(detail.textContent).toContain("Coverage shown here is limited to OIB policies deployed in this tenant when the scan ran.")
  expect(requests.filter(entry => entry.action === "oib-conflict-scan")).toEqual([{ action: "oib-conflict-scan", tenantId: tenant.tenantId, appId: tenant.appId }])
  const rows = [...detail.querySelectorAll("li")].filter(row => row.querySelector("code"))
  expect(rows.map(row => row.querySelector("code")?.textContent)).toEqual(["policy-1", "policy-2", "policy-3"])
  expect(rows[0]!.textContent).toContain("OIB")
  expect(rows[1]!.textContent).not.toContain("OIB")
  const link = rows[0]!.querySelector("a")!
  expect(link.href).toContain(`https://intune.microsoft.com/#@${tenant.tenantId}/view/`)
  expect(link.href).toContain("policyId/policy-1")
  expect(link.target).toBe("_blank")
  expect(rows.map(row => row.textContent?.includes("Different value"))).toEqual([false, false, true])
  expect(detail.textContent).toContain("These policies set different values.")
  expect([...detail.querySelectorAll("a")].find(link => link.textContent === "See OIB policy conflicts")?.getAttribute("href")).toBe("/portal/oib")
  await render({ ...tenant, tenantId: "tenant-b" })
  await settle(() => expect(detail.textContent).toContain("Scan the tenant to see where"))
  expect(detail.textContent).not.toContain("Example policy")
  await render(tenant)
  await click("Test setting 0")
  await settle(() => expect(details().textContent).toContain("OpenIntuneBaseline: no deployed OIB policy in the saved scan sets this setting."))
  Reflect.deleteProperty(navigator, "clipboard")
})

it("refreshes usage after a saved scan even when a pre-scan read is still pending", async () => {
  const fetch = vi.mocked(globalThis.fetch)
  let release!: (response: Response) => void
  const staleUsage = new Promise<Response>(resolve => { release = resolve })
  await render(tenant)
  fetch.mockImplementationOnce(() => staleUsage)
  await click("Cloud Block Level")
  expect(details().textContent).toContain("Loading saved policies")
  await click("Scan tenant")
  await settle(() => expect(details().textContent).toContain("Example policy"))
  await act(async () => release(Response.json({ scannedAt: null, partial: false, policies: [] })))
  expect(details().textContent).toContain("Example policy")
})

it("keeps scan state per tenant across settings and shows an amber warning for an unsaved scan", async () => {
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
  await render({ ...tenant, tenantId: "tenant-b" })
  await settle(() => expect(details().textContent).toContain("Scan the tenant to see where"))
  expect(button("Scan tenant").disabled).toBe(false)
  expect(button("Scanning tenant…")).toBeUndefined()
  await render(tenant)
  expect(button("Scanning tenant…").disabled).toBe(true)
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

it("retries the catalog and linked setting when the bundled catalog cannot be opened", async () => {
  rmSync(folder, { recursive: true, force: true })
  await act(async () => root.render(createElement(QueryClientProvider, { client },
    createElement(MemoryRouter, { initialEntries: ["/settings-explorer?setting=x"] },
      createElement(ExplorerLocation, { selected: null })))))
  await settle(() => expect(details().querySelector('[role="alert"]')?.textContent)
    .toContain("The bundled catalog could not be opened, so this setting cannot be shown."))
  await settle(() => expect(client.getQueryData(["settings-explorer-get", "x"])).toBeNull())
  expect(details().children).toHaveLength(1)
  expect(button("Try again")?.type).toBe("button")
  await click("Try again")
  expect(requests.filter(entry => entry.action === "settings-explorer-search")).toHaveLength(2)
  expect(requests.filter(entry => entry.action === "settings-explorer-get" && entry.id === "x")).toHaveLength(2)
})

it("filters by platform and by settings configured in the saved tenant scan", async () => {
  await render(tenant)
  const platform = container.querySelector<HTMLSelectElement>('select[aria-label="Platform"]')!
  await act(async () => {
    platform.value = "Device"
    platform.dispatchEvent(new Event("change", { bubbles: true }))
  })
  await settle(() => expect(container.textContent).toContain("1 setting"))
  expect(button("Cloud Block Level")).toBeDefined()
  expect(new URLSearchParams(locationSearch).get("scope")).toBe("Device")
  expect(requests).toContainEqual({ action: "settings-explorer-search", query: "", category: "", page: 0, scope: "Device" })
  await act(async () => { platform.value = ""; platform.dispatchEvent(new Event("change", { bubbles: true })) })
  const configured = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(input => input.parentElement?.textContent?.includes("Configured in tenant"))!
  await act(async () => configured.click())
  await settle(() => expect(container.textContent).toContain("No saved scan of this tenant yet."))
  expect(requests.at(-1)).toMatchObject({ configured: true, tenantId: tenant.tenantId })
  expect(container.textContent).toContain("Clear Configured in tenant")
  await act(async () => configured.click())
  await settle(() => expect(button("Cloud Block Level")).toBeDefined())
  await click("Cloud Block Level")
  await settle(() => expect(button("Scan tenant")).toBeDefined())
  await click("Scan tenant")
  await act(async () => configured.click())
  await settle(() => expect(container.textContent).toContain("1 setting"))
  expect(button("Cloud Block Level")).toBeDefined()
  expect(new URLSearchParams(locationSearch).get("configured")).toBe("1")
})

it("disables the configured filter without a tenant", async () => {
  await render(null, "/settings-explorer?configured=1")
  const configured = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(input => input.parentElement?.textContent?.includes("Configured in tenant"))!
  expect(configured.disabled).toBe(true)
  expect(configured.checked).toBe(false)
  expect(requests.filter(entry => entry.action === "settings-explorer-search").every(entry => !("configured" in entry))).toBe(true)
})

it("moves through results with the arrow keys across pages and focuses search with slash", async () => {
  await render(null, "/settings-explorer?q=Test")
  const key = (target: Element, name: string) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })) })
  const rows = () => [...container.querySelectorAll<HTMLButtonElement>("ul button[aria-pressed]")]
  rows()[0]!.focus()
  await key(rows()[0]!, "ArrowDown")
  expect(document.activeElement).toBe(rows()[1])
  await settle(() => expect(rows()[1]!.getAttribute("aria-pressed")).toBe("true"))
  expect(new URLSearchParams(locationSearch).get("setting")).toBeTruthy()
  const last = rows().at(-1)!
  last.focus()
  await key(last, "ArrowDown")
  await settle(() => expect(container.textContent).toContain("Page 2 of 2"))
  await settle(() => expect(document.activeElement).toBe(rows()[0]))
  await settle(() => expect(rows()[0]!.getAttribute("aria-pressed")).toBe("true"))
  await key(rows()[0]!, "ArrowUp")
  await settle(() => expect(container.textContent).toContain("Page 1 of 2"))
  await settle(() => expect(document.activeElement).toBe(rows().at(-1)))
  await settle(() => expect(rows().at(-1)!.getAttribute("aria-pressed")).toBe("true"))
  await key(document.body, "/")
  expect(document.activeElement).toBe(searchInput())
  search("Test /")
  await key(searchInput(), "/")
  expect(searchInput().value).toBe("Test /")
})
