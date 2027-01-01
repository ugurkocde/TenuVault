import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BACKUP_SERVICE_AREAS } from "@desktop/lib/backup-service"
import { manifestCoverage } from "../../src/shared/backup-outcomes"
import { backupReadCoverage, recordedBackupTypes } from "../../src/shared/intune/backup-read-coverage"
import type { BackupSummary } from "../../src/portal/components/backup/types"

vi.mock("../../src/renderer/components/ServiceBackupNotice", () => ({ ServiceBackupNotice: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const state = vi.hoisted(() => ({ backups: [] as unknown[], plan: null as "pro" | "msp" | "community" | null, auditLog: undefined as false | undefined, readable: ["intune", "entra"] }))
vi.mock("react-router-dom", () => ({ useSearchParams: () => [new URLSearchParams("tab=history"), vi.fn()], Link: ({ children, to }: { children: string; to: string }) => createElement("a", { href: to }, children) }))
const tenant = vi.hoisted(() => ({ id: 1, name: "Contoso", status: "healthy", credentials: { tenantId: "11111111-1111-1111-1111-111111111111", appId: "app" }, resources: { storageAccountName: "tvlocal-11111111-1111-1111-1111-111111111111" } }))
vi.mock("~/contexts/TenantContext", () => ({
  useTenants: () => [tenant],
  useSelectedTenant: () => ({ selectedTenantId: tenant.id, selectedTenant: tenant, setSelectedTenantId: vi.fn() }),
  useTenantOperations: () => ({ updateTenant: vi.fn() }),
}))
vi.mock("@desktop/lib/license", () => ({ useTenantPlan: () => state.plan, tenantLicense: () => state, useLicense: () => ({ status: { tenants: [] }, signedInTenantIds: new Set(), error: null, refresh: async () => {} }) }))
vi.mock("@desktop/lib/bridge", () => ({ bridge: { license: { open: vi.fn() }, backups: { retention: async () => ({ days: 30 }) } } }))
vi.mock("@desktop/lib/tenant-access", () => ({ useTenantAccess: () => ({
  reason: (permission: string, workloads: string[] = []) => permission === "history.read" && !workloads.every(id => state.readable.includes(id)) ? "Viewer required" : undefined,
  forTenant: () => undefined,
}) }))
vi.mock("@desktop/lib/backup-list", () => ({
  useBackupList: () => ({ backups: state.backups, loading: false, error: "", unresolved: 0, sealed: 0, damagedFiles: 0, damagedFileNames: [], damagedKinds: { counts: { key: 0, os: 0, duplicate: 0, damaged: 0 }, codes: [], names: { key: [], os: [], duplicate: [], damaged: [] } }, refresh: async () => "updated" }),
}))
vi.mock("@desktop/components/BackupSchedulePanel", () => ({ BackupSchedulePanel: () => null }))
vi.mock("@desktop/components/RunBackupDialog", () => ({ RunBackupDialog: () => null }))
vi.mock("~/components/tenants/backup-progress-modal", () => ({ BackupProgressModal: () => null }))
vi.mock("~/components/backup/backup-changes-dialog", () => ({ BackupChangesDialog: () => null }))
vi.mock("~/components/backup/restore-wizard", () => ({ RestoreWizard: () => null }))

import BackupRestorePage from "../../src/portal/app/portal/backup/page"

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  vi.unstubAllGlobals()
  document.body.innerHTML = ""
  state.plan = null
  state.auditLog = undefined
  state.readable = ["intune", "entra"]
})

const backup = (fields: Partial<BackupSummary>): BackupSummary => ({
  id: "backup-2026-11-10-020000", timestamp: "2026-11-10T02:00:00Z", type: "scheduled", status: "Success", totalPolicies: 12, counts: { DeviceConfigurations: 12 },
  scope: { excluded: [], description: "Everything" }, failures: 0, skippedTypes: [], failedTypes: [], size: 2048, duration: 30, changes: null, comparedWith: null, ...fields,
})

function renderBackup(entry: BackupSummary): HTMLDivElement {
  state.backups = [entry]
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => root.render(createElement(BackupRestorePage)))
  return container
}

const details = (entry: BackupSummary) => renderBackup(entry).textContent ?? ""

describe("Backup Details and coverage", () => {
  it.each([[true, "Not recorded"], [false, "0 KB"]] as const)("labels the size in history and details for shared=%s", (shared, label) => {
    const page = renderBackup(backup({ shared, size: 0 }))
    const sizes = [...page.querySelectorAll("span")].filter(span => span.textContent === "Size")
    expect(sizes.map(span => span.nextElementSibling?.textContent)).toEqual([label, label])
    if (shared) expect(page.textContent).not.toContain("0 KB")
  })

  it.each([
    ["pro", undefined, true],
    ["pro", false, false],
    ["community", undefined, false],
    ["msp", false, true],
  ] as const)("shows archive exports for %s with auditLog %s only when entitled", (plan, auditLog, visible) => {
    state.plan = plan
    state.auditLog = auditLog
    const text = details(backup({ auditArchive: { from: "2026-11-09T02:00:00Z", to: "2026-11-10T02:00:00Z", count: 10 } }))
    expect(text.includes("Intune audit archive")).toBe(visible)
    expect(text.includes("Export archive (JSON)")).toBe(visible)
    expect(text.includes("Export CSV")).toBe(visible)
  })

  it.each([["complete", "Complete"], ["incomplete", "Coverage incomplete"], [null, "Coverage unknown"]] as const)("labels changes and restoration for %s coverage", (coverage, label) => {
    const page = renderBackup(backup({ coverage, changes: { added: 2, modified: 3, removed: 1 }, comparedWith: "older" }))
    const row = [...page.querySelectorAll("button")].find(button => button.querySelector("h3"))!
    for (const text of [label, "2 added", "3 modified", "1 removed", "View details"]) expect(row.textContent).toContain(text)
    expect(row.textContent).not.toContain("and restore")
  })

  it("qualifies an empty comparison on the history card when some types could not be compared", () => {
    const page = renderBackup(backup({ changes: { added: 0, modified: 0, removed: 0 }, comparedWith: "older", unknownTypes: ["DeviceConfigurations"] }))
    const text = [...page.querySelectorAll("button")].find(button => button.textContent?.includes("Changes") && button.querySelector("h3"))?.textContent
    expect(text).toContain("No changes found in the types compared.")
    expect(text).toContain("1 type not compared")
  })

  it("offers Browse for saved ordinary items and complete directory inventories", () => {
    const counts = { DeviceConfigurations: 12, Groups: 84, EntraDevices: 82 }
    const scope = { included: Object.keys(counts), excluded: [], description: "Selected" }
    const labels = (entry: Partial<BackupSummary>) => [...renderBackup(backup({ counts, scope, ...entry })).querySelectorAll("button")].filter(button => button.textContent === "Browse").map(button => button.getAttribute("aria-label"))
    const ordinary = "Browse device configuration profiles"
    expect(labels({ companionId: "backup-large-1" })).toEqual(["Browse Groups", "Browse Entra devices", ordinary])
    expect(labels({ companionId: "backup-large-1", largeProblems: [{ folder: "Groups", reason: "Stopped" }] })).toEqual(["Browse Entra devices", ordinary])
    expect(labels({ companionId: "backup-large-1", status: "unavailable" })).toEqual([])
    expect(labels({})).toEqual([ordinary])
    expect(labels({ status: "Running" })).toEqual([])
  })

  it.each([
    ["Failed", true, false],
    ["Cancelled", true, false],
    ["Success", true, true],
    ["Failed", false, true],
    ["Cancelled", false, true],
  ] as const)("sets ordinary and inventory Browse for %s with shared=%s", (status, shared, visible) => {
    const counts = { DeviceConfigurations: 12, Groups: 84 }
    const page = renderBackup(backup({ status, shared, counts, companionId: "backup-large-1" }))
    const labels = [...page.querySelectorAll('button[aria-label^="Browse "]')].map(button => button.getAttribute("aria-label"))
    expect(labels).toEqual(visible ? ["Browse Groups", "Browse device configuration profiles"] : [])
  })

  it("hides only ordinary Browse when the ordinary manifest stopped early in a mixed shared run", () => {
    const mixed = { shared: true, status: "incomplete", largeProblems: [{ folder: "Groups", reason: "Missing companion" }] }
    const browse = 'button[aria-label="Browse device configuration profiles"]'
    expect(renderBackup(backup({ ...mixed, ordinaryStoppedEarly: true })).querySelector(browse)).toBeNull()
    expect(renderBackup(backup(mixed)).querySelector(browse)).not.toBeNull()
    const savedGroups = renderBackup(backup({
      shared: true, status: "CompletedWithWarnings", ordinaryStoppedEarly: true,
      counts: { DeviceConfigurations: 12, Groups: 84 }, companionId: "backup-large-1",
    }))
    expect(savedGroups.querySelector(browse)).toBeNull()
    expect(savedGroups.querySelector('button[aria-label="Browse Groups"]')).not.toBeNull()
  })

  it("offers Browse only for the workloads whose history the role can read", () => {
    const counts = { DeviceConfigurations: 12, ConditionalAccessPolicies: 3 }
    const browse = () => [...renderBackup(backup({ counts, scope: { included: Object.keys(counts), excluded: [], description: "Selected" } })).querySelectorAll("button")]
      .filter(button => button.textContent === "Browse").length
    expect(browse()).toBe(2)
    state.readable = ["intune"]
    expect(browse()).toBe(1)
    state.readable = []
    expect(browse()).toBe(0)
  })

  it("lists ordinary items from the primary backup and reads one only on expansion, with retry", async () => {
    const entry = backup({ companionId: "backup-large-1" })
    const path = entry.id + "/DeviceConfigurations/Contoso.json"
    const read = vi.fn().mockResolvedValueOnce(Response.json({ content: { groups: [{ folder: "DeviceConfigurations", policies: [{ path, displayName: "Contoso" }] }] } }))
      .mockResolvedValueOnce(Response.json({ error: "The backup file could not be read." }, { status: 502 }))
      .mockResolvedValueOnce(Response.json({ snapshot: { setting: true } }))
    vi.stubGlobal("fetch", read)
    const page = renderBackup(entry)
    const browse = page.querySelector<HTMLButtonElement>('[aria-label^="Browse "]')!
    expect(browse.closest("details")?.open).toBe(false)
    await act(async () => browse.click())
    const dialog = document.querySelector('[role="dialog"]')!
    const click = (name: string) => act(async () => [...dialog.querySelectorAll("button")].find(button => button.textContent === name)!.click())
    expect(read).toHaveBeenCalledTimes(1)
    await click("Contoso")
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("could not be read")
    await click("Try again")
    expect(JSON.parse(dialog.querySelector("pre")!.textContent!)).toEqual({ setting: true })
    expect(read.mock.calls.map(([url, init]) => [url, JSON.parse(init.body).backupId, JSON.parse(init.body).itemPath]))
      .toEqual([undefined, path, path].map(item => ["/api/list-backup-contents", entry.id, item]))
  })

  it("counts unlicensed Remote Help in the denominator without an access warning", () => {
    const types = BACKUP_SERVICE_AREAS.find(group => group.id === "intune")!.areas.flatMap(area => area.types)
    const remote = types.find(type => type.folder === "RemoteHelpSettings")!
    const readableTypes = types.filter(type => type !== remote).slice(0, 58).map(type => type.folder)
    const text = details(backup({ coverage: "complete", readableTypes, scope: { included: [...readableTypes, remote.folder], excluded: [], description: "Selected" },
      notRead: [remote.folder], notReadCauses: { RemoteHelpSettings: "license" }, notReadReasons: { RemoteHelpSettings: remote.optionalAvailabilityReason! } }))
    expect(text).toContain("58 of 59 readable")
    expect(text).toContain("Remote Help settings were not read")
    expect(text).toContain("Complete")
    expect(text).not.toMatch(/Needs access|Add access/)
  })

  it("keeps unknown coverage visible and names each type in Details", () => {
    // A scheduled backup as the Backup Reader: nothing failed and nothing was denied, yet two types are not in it.
    const text = details(backup({ coverage: "incomplete", notRead: ["DeviceCategories", "DeviceCleanupRules"] }))
    expect(text).toContain("Backup Details")
    expect(text).toContain("Coverage unknown for 2 types.")
  })

  it("deduplicates a missing type, keeps failures visible, and shows one action", () => {
    const page = renderBackup(backup({
      coverage: "incomplete", failures: 3, notRead: ["PowerShellScripts", "DeviceCategories"], failedTypes: ["DeviceCategories"],
      skippedTypes: ["PowerShellScripts", "PowerShellScripts"], notReadCauses: { PowerShellScripts: "permission" },
    }))
    const card = page.querySelector('[data-notice-tone="error"]')!
    expect(card.querySelector('[role="alert"]')?.textContent).toBe("3 items or types could not be read. Needs access for 1 backup type.")
    const toggle = card.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    const panel = document.getElementById(toggle.getAttribute("aria-controls")!)!
    expect(panel.hidden).toBe(true)
    expect(card.querySelectorAll("a")).toHaveLength(1)
    expect(card.querySelector('[aria-label^="Dismiss"]')).toBeNull()
    act(() => toggle.click())
    expect(panel.hidden).toBe(false)
    expect(toggle.getAttribute("aria-expanded")).toBe("true")
    expect(panel.textContent).toContain("Intune (2)")
    const entries = [...panel.querySelectorAll("li > p")].map(row => row.textContent?.toLowerCase())
    expect(entries.filter(label => label === "windows powershell scripts")).toHaveLength(1)
    expect(entries).toContain("device categories")
  })

  it("reports only recorded omissions for a legacy backup without a selected scope", () => {
    const text = details(backup({ coverage: null, readableTypes: ["DeviceConfigurations"], skippedTypes: ["PowerShellScripts"] }))
    expect(text).toContain("Needs access for 1 backup type.")
    expect(text).not.toContain("Coverage unknown for")
  })

  it.each([{ included: undefined }, { included: ["DeviceConfigurations"] }])("omits Windows 365 from Details when the backup did not select it (%j)", ({ included }) => {
    const text = details(backup({
      scope: { excluded: ["CloudPcAlertRules"], included, description: "Custom" },
      coverage: "complete", readableTypes: included,
    }))
    expect(text).toContain("Backup Details")
    expect(text).not.toContain("Windows 365")
  })

  it("shows selected Windows 365 coverage and any exclusions in the area", () => {
    const text = details(backup({
      scope: { excluded: ["CloudPcAlertRules"], included: ["CloudPcProvisioningPolicies"], description: "Custom" },
      coverage: "complete", readableTypes: ["CloudPcProvisioningPolicies"],
    }))
    expect(text).toContain("Windows 365 provisioning policiesNone in the tenant")
    expect(text).toContain("Windows 365 alert rulesNot included in this backup")
  })

  it("explains the alert rules a Backup Reader leaves out without asking for access", () => {
    const reason = "Microsoft Graph lets only a signed-in admin read this type, so the Backup Reader leaves it out. Manual backups include it."
    // As the backup list builds it from the manifest of a Backup Reader run.
    const metadata = {
      Status: "Success", Coverage: "Complete", Failures: 0, SkippedTypes: ["CloudPcAlertRules"], FailedTypes: [], Scope: { Excluded: [], Included: ["CloudPcProvisioningPolicies"] },
      Outcomes: [{ Folder: "CloudPcProvisioningPolicies", Outcome: "saved", Saved: 0 }, { Folder: "CloudPcAlertRules", Outcome: "skipped", Cause: "signedIn", Reason: reason, Reader: true }],
    }
    const text = details(backup({
      scope: { excluded: [], included: recordedBackupTypes(metadata), description: "Custom" }, skippedTypes: metadata.SkippedTypes,
      ...manifestCoverage(metadata), readableTypes: [...backupReadCoverage(metadata).readable],
    }))
    expect(text).toContain(`Windows 365 alert rules${reason}`)
    expect(text).not.toContain("Needs access")
    expect(text).not.toContain("Coverage unknown")
    expect(text).not.toContain("Add access")
  })

  it("shows nothing about coverage for a complete backup, or for one made before coverage was recorded", () => {
    expect(details(backup({ coverage: "complete", notRead: [] }))).not.toContain("Coverage incomplete")
    expect(details(backup({ coverage: null, notRead: [] }))).not.toContain("Coverage incomplete")
    expect(details(backup({}))).not.toContain("Coverage incomplete")
  })
})
