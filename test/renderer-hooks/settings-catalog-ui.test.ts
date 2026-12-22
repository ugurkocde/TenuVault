import { rmSync } from "node:fs"
import { act, createElement, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Tenant } from "../../src/portal/contexts/TenantContext"
import type { SettingNames } from "../../src/shared/intune/drift"
import type { Item } from "../../src/shared/intune/registry"
import type { OibCatalog } from "../../src/shared/oib/types"
import { describePolicy, policyChanges } from "../../src/shared/oib/policy-settings"
import { catalogNames, resetSettingsCatalog, setSettingsCatalogSource } from "../../src/main/settings-catalog/catalog"
import { customPolicy, settingViews } from "../../src/main/features/custom-baselines/model"
import { comparePolicy } from "../../src/main/features/baseline-upgrades/merge"
import type { Baseline, Comparison, Deployment, Rebase, VersionView } from "../../src/renderer/features/custom-baselines/api"
import type { ChangeSet } from "../../src/renderer/features/shared/change-set"
import { tempDir, writeCatalog } from "../settings-catalog-fixture"

vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: {} }))
vi.mock("../../src/renderer/lib/toast", () => ({ toast: vi.fn() }))
vi.mock("../../src/renderer/lib/plan-dialog", () => ({ showFeaturePlanError: () => false }))
vi.mock("../../src/portal/contexts/TenantContext", () => ({ useTenants: () => [tenant], useTenantById: () => undefined }))

import BaselineDetail from "../../src/renderer/features/custom-baselines/BaselineDetail"
import { PolicyChanges, PolicySettings } from "../../src/renderer/components/oib/PolicySettings"

const NOTIFY = "device_vendor_msft_policy_config_webthreatdefense_notifymalicious"
const CLOUD = "device_vendor_msft_policy_config_defender_cloudblocklevel"
const description = "Configures Enhanced Phishing Protection notifications for malicious content."
const category = "Smart Screen"
const tenant: Tenant = {
  id: 1, name: "Lab", domain: "", status: "", lastBackup: "", configCount: null, storageUsed: "", client: "", license: "", region: "", tags: [],
  users: null, devices: null, complianceRate: null, industry: "", environment: "", lastSync: "", syncStatus: "",
  policies: { compliance: null, configuration: null, apps: null }, credentials: { tenantId: "tenant", appId: "app", clientSecret: "" },
}
const record = { tenantId: "tenant", createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T10:00:00Z", summary: "" }
const base = { platform: "windows" as const, commit: "a".repeat(40), reference: "OIB Windows", sourceId: null, backupFolder: null, collectedAt: null }
const baseline: Baseline = { ...record, id: "baseline", title: "Lab baseline", status: "active", kind: "baseline", origin: "oib", name: "Lab baseline", provenance: base, currentVersion: 1, versions: [{ version: 1, versionId: "version", name: "Lab baseline", note: "Initial", createdAt: record.createdAt, actor: null, contentHash: "hash", policies: 1, base }], excluded: [], latestKnownRelease: null, deployments: [] }
const choice = (id: string, value: number): Item => ({ settingInstance: { "@odata.type": "#microsoft.graph.deviceManagementConfigurationChoiceSettingInstance", settingDefinitionId: id, choiceSettingValue: { "@odata.type": "#microsoft.graph.deviceManagementConfigurationChoiceSettingValue", value: `${id}_${value}`, children: [] } } })
const snapshot = { name: "Endpoint protection", platforms: "windows10", technologies: "mdm", settings: [choice(NOTIFY, 1), choice(CLOUD, 0)] }
const changedSnapshot = { ...snapshot, settings: [choice(NOTIFY, 0), choice(CLOUD, 2)] }
const policy = customPolicy(snapshot.name, snapshot)
const comparison: Comparison = {
  ...record, id: "comparison", title: "Saved tenant comparison", status: "compared", kind: "tenant", baselineId: baseline.id, version: 1,
  label: "Compared with the baseline, not device compliance.", source: { type: "live", readAt: record.createdAt }, counts: { differences: 1 },
  tenantPolicies: [{ key: policy.key, name: policy.name, state: "matched", note: null, differences: [{ key: `${NOTIFY}#1`, kind: "local-kept", needsResolution: false, base: "Enabled", local: "Disabled", upstream: null, note: null }] }],
}
const rebase: Rebase = {
  ...record, id: "rebase", title: "Saved OIB update", status: "ready", kind: "rebase", baselineId: baseline.id, fromVersion: 1, toVersion: null,
  upstream: { ...base, commit: "b".repeat(40) }, unresolved: 0,
  entries: [{ key: policy.key, name: policy.name, kind: "matched", comparison: comparePolicy(snapshot, snapshot, changedSnapshot), blockers: [], choice: null, resolutions: {}, unresolved: 0 }],
}
const deployment: Deployment = { ...record, id: "deployment", title: "Saved deployment", status: "change-set", baselineId: baseline.id, baselineTenantId: tenant.credentials!.tenantId, baselineName: baseline.name, version: 1, changeSetId: "change-set", operations: {}, policies: [] }
const diffPath = `settings.${NOTIFY}.settingInstance.choiceSettingValue.value`
const changeSet: ChangeSet = {
  ...record, id: "change-set", title: "Review Lab baseline", status: "in-review", kind: "change", origin: { workflow: "custom-baseline", recordId: deployment.id },
  targetTenantId: record.tenantId, sourceTenantId: null, sourceVersion: "1", ticket: null, dependencies: [], proposalId: "proposal", contentHash: "hash", review: null,
  preChange: null, results: {}, rollbackOf: null, attempts: 0, lastError: null,
  operations: [{ key: "op-1", folder: "ConfigurationPolicies", action: "update", targetId: "target", name: "Update protection", source: null, proposedHash: "hash", setsAssignments: false, assignmentsHash: null,
    diff: [{ path: diffPath, definitionId: NOTIFY, change: "changed", before: `${NOTIFY}_0`, after: `${NOTIFY}_1` }], diffTruncated: false }],
}
const catalog: OibCatalog = { platform: "windows", commit: base.commit, reference: base.reference, source: "", license: "", manifest: false, policies: [], deprecated: [] }
const oibTenant = { tenantId: "tenant", appId: "app", name: "Lab" }
const oibItem = { source: "policy.json", name: snapshot.name, folder: "ConfigurationPolicies", snapshot: { ...snapshot, settings: [...snapshot.settings, ...Array.from({ length: 8 }, (_, index) => choice(`unrelated_${index}`, 1))] } }
let names: SettingNames
let source: string
let version: VersionView
let withNames: boolean
let requests: Array<Record<string, unknown>>
let root: Root
let client: QueryClient
let container: HTMLDivElement

beforeAll(async () => {
  source = tempDir()
  writeCatalog(source, {
    categories: { screen: { n: category }, phishing: { n: "Enhanced Phishing Protection", p: "screen" } },
    settings: {
      [NOTIFY]: { n: "Notify Malicious", d: description, c: "phishing", o: { [`${NOTIFY}_0`]: "Disabled", [`${NOTIFY}_1`]: "Enabled" } },
      [CLOUD]: { n: "Cloud Block Level", o: { [`${CLOUD}_0`]: "Default State", [`${CLOUD}_2`]: "High", [`${CLOUD}_4`]: "High Plus", [`${CLOUD}_6`]: "Zero Tolerance" } },
    },
  })
  setSettingsCatalogSource(source)
  const loaded = await catalogNames([NOTIFY, CLOUD])
  expect(loaded).not.toBeNull()
  names = loaded!.names
})

afterAll(() => {
  resetSettingsCatalog()
  rmSync(source, { recursive: true, force: true })
})

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  withNames = true
  requests = []
  version = {
    ...record, id: "version", title: "Initial version", status: "frozen", kind: "version", baselineId: baseline.id, version: 1, name: baseline.name, note: "Initial", base, contentHash: "hash",
    policies: [{ key: policy.key, name: policy.name, platforms: "windows10", technologies: "mdm", nonPortable: [], settings: settingViews(policy, names) }],
  }
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const body: Record<string, unknown> = JSON.parse(String(init.body))
    requests.push(body)
    if (url === "/api/oib") {
      if (body.action === "oib-versions") return Response.json({ main: { commit: base.commit }, platforms: [], releases: [] })
      if (body.action === "oib-policy-settings") return Response.json(describePolicy(oibItem, names))
      if (body.action === "oib-policy-changes") return Response.json(policyChanges(oibItem, { id: "target", name: "Tenant protection", policy: { ...oibItem.snapshot, settings: [choice(NOTIFY, 0), choice(CLOUD, 2), ...Array.from({ length: 8 }, (_, index) => choice(`unrelated_${index}`, 0))] } }, names))
    }
    if (url === "/api/custom-baselines") {
      const settingNames = withNames ? names : undefined
      if (body.action === "get" && body.kind === "comparison") return Response.json({ comparison, settingNames })
      if (body.action === "get" && body.kind === "deployment") return Response.json({ deployment, changeSets: [changeSet], settingNames })
      if (body.action === "get") return Response.json({ baseline, version, rebases: [rebase], settingNames })
      if (body.action === "save-version") return Response.json({ baseline })
    }
    throw new Error(`Unexpected request: ${url} ${body.action}`)
  }))
  container = document.body.appendChild(document.createElement("div"))
  root = createRoot(container)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
async function render(element: ReactElement) {
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, element))))
  await flush()
}
async function click(text: string) {
  const button = [...container.querySelectorAll("button")].find((entry) => entry.textContent?.includes(text))
  expect(button, `button ${text}`).toBeTruthy()
  await act(async () => button!.click())
  await flush()
}
function input(element: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value)
    element.dispatchEvent(new Event("input", { bubbles: true }))
  })
}
const baselinePage = (allowed = true) => createElement(BaselineDetail, { tenant, baselineId: baseline.id, allowed, deployments: [deployment], comparisons: [comparison], onChanged: () => undefined })

describe("catalog-backed baseline screens", () => {
  it("filters by category, description, friendly name and ID, expands matches and restores settings when cleared", async () => {
    await render(baselinePage())
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!
    for (const query of ["Smart Screen", "notifications content", "NOTIFY MALICIOUS", "webthreatdefense_notifymalicious", "Enabled"]) {
      input(search, query)
      expect(container.querySelector("tbody")?.textContent).toContain("Notify Malicious")
      expect(container.querySelector("tbody")?.textContent).toContain(description)
      expect(container.querySelector("tbody")?.textContent).toContain(`${category} \u203a Enhanced Phishing Protection`)
      expect(container.querySelector("tbody")?.textContent).not.toContain("Cloud Block Level")
      expect(container.textContent).toContain("1 of 2 settings")
    }
    input(search, "does-not-exist")
    expect(container.textContent).toContain("No settings in this version match the search.")
    input(search, "")
    await click(policy.name)
    expect(container.querySelector("tbody")?.textContent).toContain("Cloud Block Level")
  })

  it("offers all named options in catalog order and saves the raw choice ID", async () => {
    await render(baselinePage())
    await click(policy.name)
    const dropdown = container.querySelector<HTMLSelectElement>(`select[aria-label="Cloud Block Level"]`)!
    expect([...dropdown.options].map((option) => [option.value, option.text])).toEqual([["0", "Default State"], ["2", "High"], ["4", "High Plus"], ["6", "Zero Tolerance"]].map(([value, label]) => [`${CLOUD}_${value}`, label]))
    expect(dropdown.value).toBe(`${CLOUD}_0`)
    const toggle = container.querySelector<HTMLSelectElement>(`select[aria-label="Notify Malicious"]`)!
    expect([...toggle.options].map((option) => option.text)).toEqual(["Disabled", "Enabled"])
    await act(async () => { dropdown.value = `${CLOUD}_4`; dropdown.dispatchEvent(new Event("change", { bubbles: true })) })
    input([...container.querySelectorAll("label")].find((label) => label.textContent?.startsWith("Change note"))!.querySelector("input")!, "Use High Plus")
    await click("Save as version 2")
    expect(requests.find((request) => request.action === "save-version")).toMatchObject({ id: baseline.id, fromVersion: 1, note: "Use High Plus", edits: [{ type: "set", policyKey: policy.key, settingKey: CLOUD, path: "", value: `${CLOUD}_4` }] })
  })

  it("keeps named values read-only when the plan disallows editing", async () => {
    await render(baselinePage(false))
    await click(policy.name)
    expect(container.querySelector("tbody")?.textContent).toContain("Default State")
    expect(container.querySelector("tbody")?.textContent).toContain("Enabled")
    expect(container.querySelector("tbody select")).toBeNull()
  })

  it("passes names through the baseline page into comparison, rebase and deployment review", async () => {
    await render(baselinePage())
    await click("Compare")
    await click("Saved tenant comparison")
    const compared = container.querySelector('section[aria-label="Comparison"] tbody td')!
    expect(compared.textContent).toContain("Notify Malicious")
    expect(compared.querySelector("details")?.open).toBe(false)
    expect(compared.querySelector("details")?.textContent).toContain(`${NOTIFY}#1`)
    await click("OIB updates")
    await click(policy.name)
    const rebased = container.querySelector('section[aria-label="Saved OIB update"] tbody td')!
    expect(rebased.textContent).toContain("Notify Malicious")
    expect(rebased.querySelector("details")?.textContent).toContain(NOTIFY)
    await click("Deploy")
    await click("Saved deployment")
    await click("Update protection")
    const reviewed = container.querySelector('section[aria-label="Deployment"]')!
    expect(reviewed.textContent).toContain("Notify Malicious")
    expect(reviewed.textContent).toContain("Disabled to Enabled")
    expect(reviewed.textContent).toContain(diffPath)
    expect(requests.every((request) => ["get", "oib-versions"].includes(String(request.action)))).toBe(true)
  })

  it("retains derived names and editable values, and raw review IDs, when the catalog is unavailable", async () => {
    withNames = false
    version = { ...version, namesMissing: true, policies: [{ ...version.policies[0]!, settings: settingViews(policy) }] }
    await render(baselinePage())
    expect(container.textContent).toContain("The Settings Catalog names could not be loaded")
    await click(policy.name)
    expect(container.querySelector("tbody")?.textContent).toContain("webthreatdefense notifymalicious")
    expect(container.querySelector(`select[aria-label*="notifymalicious"]`)).not.toBeNull()
    await click("Compare")
    await click("Saved tenant comparison")
    expect(container.querySelector('section[aria-label="Comparison"] tbody td details')?.textContent).toContain(`${NOTIFY}#1`)
    await click("OIB updates")
    await click(policy.name)
    expect(container.querySelector('section[aria-label="Saved OIB update"] tbody td details')?.textContent).toContain(NOTIFY)
    await click("Deploy")
    await click("Saved deployment")
    await click("Update protection")
    expect(container.querySelector('section[aria-label="Deployment"]')?.textContent).toContain(diffPath)
    expect(container.querySelector('section[aria-label="Deployment"]')?.textContent).not.toContain("Notify Malicious")
  })
})

describe("catalog-backed OIB setting lists", () => {
  it("displays captions and filters settings by category and description", async () => {
    await render(createElement(PolicySettings, { tenant: oibTenant, catalog, source: oibItem.source, name: oibItem.name }))
    await click("Show settings")
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!
    for (const query of ["Smart Screen", "notifications content"]) {
      input(search, query)
      expect(container.querySelectorAll("dt")).toHaveLength(1)
      expect(container.querySelector("dt")?.textContent).toContain("Notify Malicious")
      expect(container.querySelector("dt")?.textContent).toContain(description)
      expect(container.querySelector("dd")?.textContent).toBe("Enabled")
    }
    input(search, "no-match")
    expect(container.textContent).toContain("No settings match the filter.")
    input(search, "")
    expect(container.querySelectorAll("dt")).toHaveLength(10)
  })

  it("displays and filters changed settings with their catalog captions and option labels", async () => {
    await render(createElement(PolicyChanges, { tenant: oibTenant, catalog, source: oibItem.source, targetId: "target", targetName: "Tenant protection" }))
    await click("Show what changes")
    expect(container.querySelector("tbody tr")?.textContent).toContain("Notify Malicious")
    expect(container.querySelector("tbody tr")?.textContent).toContain("DisabledEnabled")
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')
    expect(search).not.toBeNull()
    for (const query of ["Smart Screen", "notifications content"]) {
      input(search!, query)
      expect(container.querySelectorAll("tbody tr")).toHaveLength(1)
      expect(container.querySelector("tbody tr")?.textContent).toContain(description)
    }
    input(search!, "no-match")
    expect(container.textContent).toContain("No settings match the filter.")
    input(search!, "")
    expect(container.querySelectorAll("tbody tr")).toHaveLength(10)
  })
})
