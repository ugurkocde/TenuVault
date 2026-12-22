import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { OibOverview } from "../../src/renderer/components/oib/OibOverview"
import type { OibComparison, OibVersions, ValidationRun } from "../../src/shared/oib/types"

vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: {} }))
vi.mock("../../src/renderer/lib/plan-dialog", () => ({ showFeaturePlanError: () => false }))
vi.mock("~/contexts/TenantContext", () => ({ useSelectedTenant: () => ({ selectedTenant: null }) }))
vi.mock("../../src/renderer/components/oib/jobs", () => ({ useOibJobs: () => [], markSeen: () => undefined }))
vi.mock("../../src/renderer/components/oib/DeployPanel", () => ({ RunsList: () => null }))
vi.mock("../../src/renderer/components/oib/TenantConflictPanel", () => ({ TenantConflictPanel: () => null }))
vi.mock("../../src/renderer/components/oib/EarlierComparisons", () => ({ EarlierComparisons: () => null }))

const tenant = { tenantId: "tenant-a", appId: "app", name: "Tenant A" }
const match = (status: string) => ({ source: status, status, legacy: [] })
const comparison = (platform: "windows" | "macos", statuses: string[]): OibComparison => ({
  tenantId: tenant.tenantId, platform, commit: "c", reference: "r", comparedAt: "2026-12-05T10:00:00Z", tenantPolicyCount: statuses.length,
  matches: statuses.map(match) as OibComparison["matches"], deprecated: [], conflicts: [],
})
const validation = (platform: "windows" | "macos", statuses: string[]): ValidationRun => ({
  runId: platform, tenantId: tenant.tenantId, platform, commit: "c", reference: "r", validatedAt: "2026-12-05T11:00:00Z", selection: "all",
  results: statuses.map((status, index) => ({ source: `${index}`, name: `${index}`, folder: "ConfigurationPolicies", tenantPolicyId: `${index}`, tenantPolicyName: `${index}`, status })) as ValidationRun["results"],
})
let answers: Record<string, () => Response>
let root: Root
let container: HTMLDivElement

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  answers = {
    "oib-comparisons": () => Response.json({ comparisons: [comparison("windows", ["current", "current", "outdated"]), comparison("macos", ["current", "current"])] }),
    "oib-validations": () => Response.json({ runs: [validation("macos", ["compliant", "compliant"])] }),
    "oib-assignment-snapshots": () => Response.json({ snapshots: [{ tenantId: tenant.tenantId, platform: "macos", commit: "c", reference: "r", readAt: "2026-12-05T12:00:00Z", deployed: 2, assigned: 2, unassigned: 0, unreadable: 0 }] }),
  }
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => answers[JSON.parse(String(init.body)).action]!()))
  container = document.body.appendChild(document.createElement("div"))
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

async function render() {
  const versions = null as OibVersions | null
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(OibOverview, { tenant, versions, checkingVersions: false, onRefreshVersions: () => undefined }))))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
}

const row = (platform: string) => [...container.querySelectorAll("tbody tr")].find(entry => entry.querySelector("th")?.textContent === platform)!

it("shows one row per platform with its status and next action", async () => {
  await render()
  expect(container.querySelectorAll("table")).toHaveLength(1)
  expect([...container.querySelectorAll("thead th")].map(cell => cell.textContent)).toEqual(["Platform", "Compared", "Validated", "Assigned", "Conflicts", "Next action"])
  const windows = row("Windows")
  expect(windows.textContent).toContain("2 current · 1 outdated · 0 missing")
  expect(windows.textContent).toContain("Not validated yet")
  expect(windows.querySelector("a")?.textContent).toContain("Review in Manage")
  const macos = row("macOS")
  expect(macos.textContent).toContain("2 compliant · 0 drifted")
  expect(macos.textContent).toContain("2 of 2 assigned")
  expect(macos.textContent).toContain("Up to date")
  expect(row("iOS").querySelector("a")?.textContent).toContain("Compare")
  expect(container.textContent).not.toContain("Recent runs")
  const links = [...container.querySelectorAll("a")].map(link => link.getAttribute("href"))
  for (const href of ["/portal/oib/manage/existing", "/portal/oib/validate", "/portal/oib/manage/assignments", "/portal/oib/deploy"]) expect(links).toContain(href)
})

it("keeps accepted updates and validation results out of review counts", async () => {
  const saved = comparison("macos", ["outdated"])
  saved.matches[0]!.accepted = { id: "acceptance", acceptedAt: saved.comparedAt, reason: "Expected", owner: "Administrator" }
  answers["oib-comparisons"] = () => Response.json({ comparisons: [saved] })
  answers["oib-validations"] = () => Response.json({ runs: [validation("macos", ["accepted"])] })
  await render()
  const [compared, validated] = row("macOS").querySelectorAll("td")
  expect(compared?.textContent).toContain("0 outdated")
  expect(compared?.textContent).toContain("1 accepted")
  expect(validated?.textContent).toContain("1 accepted")
  expect(row("macOS").textContent).not.toContain("need review")
  expect(row("macOS").textContent).toContain("Up to date")
})

it("shows a comparisons error once and does not suggest comparing", async () => {
  answers["oib-comparisons"] = () => Response.json({ error: "Saved comparisons could not be read." }, { status: 500 })
  await render()
  expect(container.textContent?.match(/Saved comparisons could not be read\./g)).toHaveLength(1)
  expect(row("Windows").textContent).toContain("Unknown")
  expect(row("Windows").querySelector("a")).toBeNull()
  expect(row("Windows").textContent).toContain("Comparison unavailable")
  expect(container.textContent).not.toContain("Up to date")
  answers["oib-comparisons"] = () => Response.json({ comparisons: [comparison("macos", ["current"])] })
  await act(async () => row("Windows").querySelector("button")!.click())
  expect(row("macOS").textContent).toContain("Up to date")
  expect(container.textContent).not.toContain("Comparison unavailable")
})

it.each(["oib-validations", "oib-assignment-snapshots"])("does not claim success when %s fails", async action => {
  answers[action] = () => Response.json({ error: "Unavailable" }, { status: 500 })
  await render()
  expect(row("macOS").textContent).toContain("Retry")
  expect(container.textContent).not.toContain("Up to date")
})

it("sends unreadable assignments back for review", async () => {
  answers["oib-assignment-snapshots"] = () => Response.json({ snapshots: [{ platform: "macos", unreadable: 1 }] })
  await render()
  expect(row("macOS").textContent).toContain("Check assignments")
})
