import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { conflictSentence, TenantConflictPanel } from "../../src/renderer/components/oib/TenantConflictPanel"
import { CONFLICT_RISKS, type ConflictRisk, type TenantConflictScan } from "../../src/shared/oib/tenant-conflicts"

vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: {} }))
vi.mock("../../src/renderer/lib/plan-dialog", () => ({ showFeaturePlanError: () => false }))

const tenant = { tenantId: "tenant-a", appId: "app", name: "Tenant A" }
const fixture = (): TenantConflictScan => ({
  version: 1, tenantId: tenant.tenantId, scannedAt: "2026-12-04T10:00:00Z", startedAt: "2026-12-04T09:59:00Z",
  policies: [
    { key: "stock", id: "stock", name: "Stock protection", folder: "ConfigurationPolicies", origin: "oib", identity: "OIBID:stock", assignments: { state: "assigned", targets: [{ kind: "group", id: "pilot", inherited: false }] } },
    { key: "inactive", id: "inactive", name: "Unassigned policy", folder: "ConfigurationPolicies", origin: "other", identity: "", assignments: { state: "unassigned", targets: [] } },
    { key: "custom", id: "custom", name: "Custom protection", folder: "ConfigurationPolicies", origin: "other", identity: "Custom-baseline deployment recorded", assignments: { state: "assigned", targets: [{ kind: "group", id: "pilot", inherited: true, filterId: "filter", filterMode: "include" }] } },
  ],
  findings: (Object.keys(CONFLICT_RISKS) as ConflictRisk[]).flatMap(risk => [
    { oibKey: "stock", otherKey: risk === "inactive" ? "inactive" : "custom", settingId: `setting_${risk}`, label: `Protection ${risk}`, category: "Defender", oibValue: "High", otherValue: "High Plus", kind: "conflict" as const, risk, evidence: ["Shared group: pilot", "Filters require review"] },
    { oibKey: "stock", otherKey: risk === "inactive" ? "inactive" : "custom", settingId: `duplicate_${risk}`, label: `Duplicate ${risk}`, oibValue: "Enabled", otherValue: "Enabled", kind: "duplicate" as const, risk, evidence: ["Shared group: pilot"] },
  ]),
  coverage: [
    { folder: "ConfigurationPolicies", label: "Settings Catalog", status: "partial", listed: 2, read: 2, settings: 8, notes: ["A grouped rule was not comparable"] },
    { folder: "AppConfigurationPolicies", label: "App configuration", status: "unsupported", listed: 0, read: 0, settings: 0, notes: ["Not scanned"] },
  ],
  limitations: ["Native identifiers only; cross-format equivalents are not mapped."],
  omittedFindings: 0,
})

let root: Root
let container: HTMLDivElement
let requests: Array<Record<string, unknown>>
let saved: TenantConflictScan | null
let live: () => Promise<Response>
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  requests = []
  saved = null
  live = async () => Response.json({ ...fixture(), saved: true })
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    requests.push(body)
    if (url !== "/api/oib") throw new Error(`Unexpected request: ${url}`)
    if (body.action === "oib-conflict-scan-saved") return Response.json({ scan: body.tenantId === tenant.tenantId ? saved : null })
    if (body.action === "oib-conflict-scan") return live()
    throw new Error(`Unexpected action: ${body.action}`)
  }))
  container = document.body.appendChild(document.createElement("div"))
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

async function render(selected = tenant, refreshKey = 0) {
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(TenantConflictPanel, { key: selected.tenantId, tenant: selected, refreshKey }))))
}
async function click(text: string) {
  const button = [...document.querySelectorAll("button")].find(entry => entry.textContent?.includes(text))
  expect(button, `button ${text}`).toBeTruthy()
  await act(async () => button!.click())
}

describe("OIB tenant conflict review", () => {
  it("loads only cached results on mount and refresh; scans only after an explicit click", async () => {
    await render()
    expect(container.textContent).toContain("Not scanned yet")
    await render(tenant, 1)
    expect(requests.map(request => request.action)).toEqual(["oib-conflict-scan-saved", "oib-conflict-scan-saved"])
    await click("Scan tenant")
    expect(requests.at(-1)).toMatchObject({ action: "oib-conflict-scan", tenantId: tenant.tenantId, appId: tenant.appId })
    expect(container.textContent).toContain("Saved scan:")
    expect(container.textContent).toContain("4 settings conflict with other policies, 4 are duplicates.")
    const coverage = container.querySelector("details")!
    expect(coverage.open).toBe(false)
    expect(coverage.querySelector("summary")?.textContent).toBe("What this scan covers")
    expect(coverage.textContent).toContain("App configuration: unsupported")
  })

  it("groups findings and shows one readable sentence per policy with assigned and duplicate filters", async () => {
    saved = fixture()
    saved.findings.push({ ...saved.findings[0]!, otherKey: "inactive", otherValue: "Low", risk: "inactive", evidence: [] })
    await render()
    await click("Review settings")
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent?.match(/Protection overlapping/g)).toHaveLength(1)
    expect(dialog.textContent).toContain("'Stock protection' sets High and 'Custom protection' sets High Plus (both include the same group).")
    const explorer = [...dialog.querySelectorAll("a")].find(link => link.textContent === "Open in Settings Explorer")
    expect(explorer?.getAttribute("href")).toBe("/portal/settings-explorer?setting=setting_overlapping")
    const details = dialog.querySelector("details")!
    expect(details.open).toBe(false)
    expect(details.textContent).toContain("Shared group: pilot")
    await act(async () => dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
    expect(dialog.textContent).not.toContain("Protection inactive")
    await click("Duplicates")
    expect(dialog.textContent).toContain("Duplicate overlapping")
    expect(dialog.textContent).toContain("Also set to the same value (Enabled) in 'Custom protection'")
    expect(dialog.textContent).not.toContain("High Plus")
    const search = dialog.querySelector<HTMLInputElement>('input[type="search"]')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "nonexistent")
      search.dispatchEvent(new Event("input", { bubbles: true }))
    })
    expect(dialog.textContent).toContain("No settings match these filters")
  })

  it("names a shared broad assignment and formats boolean values", () => {
    const scan = fixture()
    const finding = { ...scan.findings[0]!, oibValue: "true", otherValue: "false", evidence: ["Both include All devices."] }
    expect(conflictSentence(finding, scan.policies[0], scan.policies[2])).toBe(
      "'Stock protection' sets Enabled and 'Custom protection' sets Disabled (both include All devices).",
    )
  })

  it("retains the saved results and timestamp after a failed rescan", async () => {
    saved = fixture()
    live = async () => Response.json({ error: "Tenant read denied" }, { status: 403 })
    await render()
    await click("Rescan tenant")
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Tenant read denied")
    expect(container.textContent).toContain("previous saved scan remains unchanged")
    expect(container.querySelector("time")?.dateTime).toBe(saved.scannedAt)
    expect(container.textContent).toContain("Review settings")
  })

  it("shows a coverage warning and keeps the previous results after an incomplete rescan", async () => {
    saved = fixture()
    const warning = "This scan could not read everything, so the previous complete scan was kept."
    live = async () => Response.json({ ...fixture(), scannedAt: "2026-12-05T10:00:00Z", findings: [], saved: false, warning })
    await render()
    await click("Rescan tenant")
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(warning)
    expect(container.querySelector("time")?.dateTime).toBe(saved.scannedAt)
    expect(container.textContent).toContain("4 settings conflict with other policies")
  })

  it("does not show a late tenant-A result after switching to tenant B", async () => {
    let finish!: (value: Response) => void
    live = () => new Promise(resolve => { finish = resolve })
    await render()
    await click("Scan tenant")
    expect(container.textContent).toContain("Scanning tenant policies")
    await render({ ...tenant, tenantId: "tenant-b", name: "Tenant B" })
    await act(async () => finish(Response.json({ ...fixture(), saved: true })))
    expect(container.textContent).toContain("Not scanned yet")
    expect(container.textContent).not.toContain("Review settings")
    expect(requests.at(-1)).toMatchObject({ action: "oib-conflict-scan-saved", tenantId: "tenant-b" })
  })

  it("does not present an empty or truncated scan as a clean assessment", async () => {
    saved = { ...fixture(), policies: [], findings: [], omittedFindings: 3 }
    await render()
    expect(container.textContent).toContain("The scan found no deployed OIB policies to compare")
    expect(container.querySelector("details")?.textContent).toContain("3 additional findings could not be shown")
    expect(container.textContent).not.toContain("No overlaps found")
  })
})
