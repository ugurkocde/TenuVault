import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { BackupSummary } from "../../src/portal/components/backup/types"

vi.mock("../../src/renderer/components/ServiceBackupNotice", () => ({ ServiceBackupNotice: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const state = vi.hoisted(() => ({ warnings: [] as string[], tenant: 0, damagedFiles: 3, sealed: 0, refresh: (() => Promise.resolve("updated")) as () => Promise<string> }))
const downloadState = vi.hoisted(() => ({ rows: [] as BackupSummary[], storage: "", search: "", loading: false, unread: undefined as string[] | undefined, retention: { days: 30 } as Record<string, number> }))
const licenseState = vi.hoisted(() => ({ status: null as { tenants: never[]; backupsReadOnlyTenantIds: string[] } | null }))
const backups = vi.hoisted(() => ({ importRecoveryKey: vi.fn(), openFolder: vi.fn() }))
vi.mock("react-router-dom", () => ({ useSearchParams: () => [new URLSearchParams(downloadState.search), vi.fn()], Link: ({ children, to }: { children: string; to: string }) => createElement("a", { href: to }, children) }))
const tenants = vi.hoisted(() => [
  { id: 1, name: "Contoso", status: "healthy", credentials: { tenantId: "11111111-1111-1111-1111-111111111111", appId: "app" }, resources: { storageAccountName: "tvlocal-11111111-1111-1111-1111-111111111111" } },
  { id: 2, name: "Fabrikam", status: "healthy", credentials: { tenantId: "22222222-2222-2222-2222-222222222222", appId: "app" }, resources: { storageAccountName: "tvlocal-22222222-2222-2222-2222-222222222222" } },
])
vi.mock("~/contexts/TenantContext", () => ({
  useTenants: () => tenants,
  useSelectedTenant: () => {
    const tenant = tenants[state.tenant]!
    return { selectedTenantId: tenant.id, selectedTenant: downloadState.storage ? { ...tenant, resources: { storageAccountName: downloadState.storage } } : tenant, setSelectedTenantId: vi.fn() }
  },
  useTenantOperations: () => ({ updateTenant: vi.fn() }),
}))
vi.mock("@desktop/lib/license", () => ({ tenantLicense: () => undefined, useTenantPlan: () => null, useLicense: () => ({ status: licenseState.status, signedInTenantIds: new Set(), error: null, refresh: async () => {} }) }))
vi.mock("@desktop/lib/bridge", () => ({ bridge: { license: { open: vi.fn() }, backups: { ...backups, retention: async () => downloadState.retention } } }))
vi.mock("@desktop/lib/backup-list", () => ({
  useBackupList: () => ({ warnings: state.warnings, unread: downloadState.unread, backups: downloadState.rows, loading: downloadState.loading, error: "", unresolved: 0, sealed: state.sealed, damagedFiles: state.damagedFiles, damagedFileNames: [], damagedKinds: { counts: { key: state.damagedFiles, os: 0, duplicate: 0, damaged: 0 }, codes: [], names: { key: [], os: [], duplicate: [], damaged: [] } }, refresh: () => state.refresh() }),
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
  document.body.innerHTML = ""
  downloadState.rows = []
  downloadState.storage = ""
  downloadState.search = ""
  downloadState.loading = false
  downloadState.retention = { days: 30 }
  downloadState.unread = undefined
  state.damagedFiles = 3
  licenseState.status = null
  vi.unstubAllGlobals()
})

describe("Backup Details", () => {
  function renderBackup(fields: Record<string, unknown> = {}) {
    state.tenant = 0
    downloadState.rows = [{ id: "backup-2020-01-01-000000", timestamp: "2020-01-01T00:00:00Z", status: "Success", totalPolicies: 1, type: null, scope: null, size: 1, duration: null, changes: null, comparedWith: null, ...fields }]
    const container = document.body.appendChild(document.createElement("div"))
    const root = createRoot(container)
    roots.push(root)
    const render = () => act(() => root.render(createElement(BackupRestorePage)))
    render()
    const button = (label: string) => [...container.querySelectorAll("button")].find(node => node.textContent?.trim() === label)
    return { container, button, render }
  }

  it("offers only browsing and download for a tenant whose license ended", () => {
    licenseState.status = { tenants: [], backupsReadOnlyTenantIds: [tenants[0]!.credentials.tenantId] }
    const { container, button, render } = renderBackup()
    expect(container.textContent).toContain("This tenant's backups are read-only because its license ended.")
    expect(button("Download")!.disabled).toBe(false)
    expect(button("Restore from this backup")!.disabled).toBe(true)
    expect(button("Run Backup")!.disabled).toBe(true)
    // Another tenant is not affected.
    state.tenant = 1
    render()
    expect(container.textContent).not.toContain("read-only because its license ended")
    expect(button("Run Backup")!.disabled).toBe(false)
  })

  it("marks the monthly and yearly copies on the timeline", async () => {
    const { container, render } = renderBackup()
    const row = (id: string, retentionQuality: BackupSummary["retentionQuality"]) => ({ ...downloadState.rows[0]!, id, timestamp: id.replace(/^backup-(\d+-\d+-\d+)-(\d\d)(\d\d)(\d\d)$/, "$1T$2:$3:$4Z"), retentionQuality })
    downloadState.rows = [row("backup-2020-02-20-120000", "partial"), row("backup-2020-02-10-120000", "full"), row("backup-2020-01-20-120000", "full"), row("backup-2020-01-10-120000", "full")]
    const labels = () => [...container.querySelectorAll("span")].map(node => node.textContent).filter(text => /copy$/.test(text ?? ""))
    await act(async () => render())
    expect(labels()).toEqual([])
    downloadState.retention = { days: 30, retentionMonths: 3, retentionYears: 1 }
    const second = document.body.appendChild(document.createElement("div")), root = createRoot(second)
    roots.push(root)
    await act(async () => root.render(createElement(BackupRestorePage)))
    expect([...second.querySelectorAll("span")].map(node => node.textContent).filter(text => /copy$/.test(text ?? ""))).toEqual(["Monthly and yearly copy", "Monthly copy"])
    // A longer shared window moves the label with the copy that cleanup keeps.
    vi.setSystemTime(new Date("2020-04-25T12:00:00Z"))
    downloadState.retention = { days: 90, retentionMonths: 3 }
    const third = document.body.appendChild(document.createElement("div")), shared = createRoot(third)
    roots.push(shared)
    await act(async () => shared.render(createElement(BackupRestorePage)))
    expect([...third.querySelectorAll("span")].map(node => node.textContent).filter(text => /copy$/.test(text ?? ""))).toEqual(["Monthly copy"])
    vi.useRealTimers()
  })

  it("uses the current shared days when Backup History refreshes a changed storage account", async () => {
    downloadState.retention = { days: 30, retentionMonths: 1 }
    const { container, render } = renderBackup({ retentionQuality: "full", id: "backup-2020-02-20-120000" })
    vi.setSystemTime(new Date("2020-04-25T12:00:00Z"))
    await act(async () => render())
    expect(container.textContent).toContain("Monthly copy")
    downloadState.storage = "anewstorageaccount"
    downloadState.retention = { days: 90, retentionMonths: 1 }
    downloadState.rows = [...downloadState.rows]
    await act(async () => render())
    expect(container.textContent).not.toContain("Monthly copy")
    vi.useRealTimers()
  })

  it("shows no copy label for a month with a backup that could not be read", async () => {
    downloadState.retention = { days: 30, retentionMonths: 1 }
    downloadState.unread = ["backup-2020-02-25-120000"]
    const { container, render } = renderBackup({ retentionQuality: "full", id: "backup-2020-02-20-120000" })
    downloadState.rows = [...downloadState.rows, { ...downloadState.rows[0]!, id: "backup-2020-01-20-120000", timestamp: "2020-01-20T12:00:00Z", scope: { excluded: [], description: "January" } }]
    await act(async () => render())
    const rows = [...container.querySelectorAll("button")].filter(node => node.querySelector("h3")).map(node => node.textContent!.includes("Monthly copy"))
    expect(rows).toEqual([false, true])
  })

  it("opens the exact backup requested from the Dashboard", () => {
    const { container, render } = renderBackup()
    downloadState.search = "backup=backup-2020-01-01-000000"
    downloadState.rows = [
      { ...downloadState.rows[0]!, id: "backup-2020-01-02-000000", timestamp: "2020-01-02T00:00:00Z", scope: { excluded: [], description: "Newer run" } },
      { ...downloadState.rows[0]!, scope: { excluded: [], description: "Requested run" } },
    ]
    render()
    const selected = container.querySelector("button.border-primary")
    expect(selected?.textContent).toContain("Requested run")
  })

  it("reveals cleanup details only after the requested tenant is selected", () => {
    state.damagedFiles = 1526
    const { container, render } = renderBackup()
    const details = () => container.querySelector('button[aria-label*="backup files need attention"]')!
    const timeline = container.querySelector<HTMLElement>('[aria-label="Backup Timeline"]')!
    timeline.scrollIntoView = vi.fn()
    downloadState.search = `tenant=${tenants[1]!.credentials.tenantId}&review=cleanup`
    render()
    expect(details().getAttribute("aria-expanded")).toBe("false")
    state.tenant = 1
    downloadState.search = ""
    state.damagedFiles = 0
    downloadState.loading = true
    render()
    expect(timeline.scrollIntoView).not.toHaveBeenCalled()
    state.damagedFiles = 1526
    downloadState.loading = false
    render()
    expect(document.activeElement).toBe(timeline)
    expect(timeline.scrollIntoView).toHaveBeenCalledOnce()
    expect(details().getAttribute("aria-expanded")).toBe("true")
    expect(container.textContent).toContain("Save full file list (CSV)")
    state.tenant = 0
    render()
    expect(details().getAttribute("aria-expanded")).toBe("false")
  })

  it("explains an unavailable local backup when the missing file cannot be listed", () => {
    state.damagedFiles = 0
    const reason = "1 file listed in its manifest is missing or damaged."
    const { container, render } = renderBackup({ status: "unavailable", error: reason })
    const timeline = container.querySelector<HTMLElement>('[aria-label="Backup Timeline"]')!
    timeline.scrollIntoView = vi.fn()
    downloadState.search = `tenant=${tenants[0]!.credentials.tenantId}&review=cleanup`
    render()
    downloadState.search = ""
    render()
    const details = timeline.querySelector<HTMLElement>('[role="region"][aria-label*="1 backup is unavailable"]')!
    expect(details.hidden).toBe(false)
    expect(details.textContent).toContain(reason)
    expect(details.textContent).toContain("Restore them from a copy")
    expect(timeline.textContent).not.toContain("Save full file list")
    state.damagedFiles = 1
    render()
    expect(timeline.textContent).toContain("1 backup file needs attention.")
    expect(timeline.textContent).not.toContain("Missing files can keep automatic cleanup paused.")
    state.damagedFiles = 0
    downloadState.storage = "azureaccount"
    render()
    expect(timeline.textContent).not.toContain("Missing files can keep automatic cleanup paused.")
  })

  it("shows an unread type with its reason even if the backup holds some of its policies", () => {
    const { container } = renderBackup({
      scope: { included: ["CompliancePolicies"], excluded: [], description: "Custom" },
      counts: { CompliancePolicies: 1 },
      coverage: "incomplete",
      notRead: ["CompliancePolicies"],
      notReadReasons: { CompliancePolicies: "The read timed out." },
    })
    const row = [...container.querySelectorAll("details li")].find(node => node.textContent?.startsWith("Compliance policies"))!
    expect(row.textContent).toContain("Not read: The read timed out.")
    expect(row.textContent).not.toContain("None in the tenant")
  })

  it("labels the result Completed and shows coverage separately in history", () => {
    const { container } = renderBackup({
      coverage: "incomplete",
      scope: { included: ["CompliancePolicies", "DeviceConfigurations"], excluded: [], description: "Custom" },
      readableTypes: ["CompliancePolicies"],
      notRead: ["DeviceConfigurations"],
      notReadCauses: { DeviceConfigurations: "permission" },
    })
    expect([...container.querySelectorAll("button span")].map(node => node.textContent)).toContain("Completed")
    expect([...container.querySelectorAll("button span")].map(node => node.textContent)).toContain("Coverage incomplete")
    const status = [...container.querySelectorAll("dt")].find(node => node.textContent === "Run status")
    expect(status?.nextElementSibling?.textContent).toBe("Completed")
    expect(container.querySelector('[aria-label="Backup coverage"]')?.textContent).toContain("1 of 2")
    expect([...container.querySelectorAll('[data-notice-tone="neutral"] [hidden]')].map(panel => panel.textContent).join(" ")).toContain("Permission not granted")
  })

  it("shows a type read successfully with zero results as empty even when other reads failed", () => {
    const { container } = renderBackup({
      status: "CompletedWithWarnings",
      scope: { included: ["CompliancePolicies", "ConfigurationPolicies"], excluded: [], description: "Custom" },
      emptyTypes: ["CompliancePolicies"],
      notRead: ["ConfigurationPolicies"],
    })
    const row = [...container.querySelectorAll("details li")].find(node => node.textContent?.startsWith("Compliance policies"))!
    expect(row.textContent).toContain("None in the tenant")
  })

  it("keeps partial counts separate from confirmed empty and unknown coverage", () => {
    const { container } = renderBackup({
      scope: { included: ["ConfigurationPolicies", "CompliancePolicies", "DeviceConfigurations"], excluded: [], description: "Custom" },
      counts: { DeviceConfigurations: 3 },
      readableTypes: ["CompliancePolicies"],
      notRead: ["DeviceConfigurations"],
      notReadCauses: { DeviceConfigurations: "role" },
      emptyTypes: ["CompliancePolicies"],
    })
    const coverage = container.querySelector('[aria-label="Backup coverage"]')!
    expect(coverage.textContent).toContain("1 of 3")
    expect(container.textContent).toContain("Coverage unknown for 1 type.")
    expect([...container.querySelectorAll('[data-notice-tone="neutral"] [hidden]')].map(panel => panel.textContent).join(" ")).toContain("Your role can't do this")
    const row = [...container.querySelectorAll("details li")].find(node => node.textContent?.includes("Not read:"))!
    expect(row.textContent).toContain("3")
    expect(row.textContent).toContain("Your role can't do this")
    expect(container.textContent).toContain("None in the tenant")
  })

  it("keeps full Download enabled beside Download ordinary only when the companion is temporarily unreadable", async () => {
    const fetch = vi.fn().mockImplementation(async () => Response.json({ saved: true }))
    vi.stubGlobal("fetch", fetch)
    const { container, button } = renderBackup({ ordinaryOnlyAvailable: true })
    expect(button("Download")?.disabled).toBe(false)
    expect(button("Download ordinary only")?.disabled).toBe(false)
    await click(container, "Download")
    await click(container, "Download ordinary only")
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(init.body))).toEqual([
      expect.objectContaining({ ordinaryOnly: false, largeInventory: true }),
      expect.objectContaining({ ordinaryOnly: true, largeInventory: true }),
    ])
  })

  it("offers ordinary-only after a 503 only for the backup list that started the download", async () => {
    vi.stubGlobal("alert", vi.fn())
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ordinaryOnlyAvailable: true }, { status: 503 })))
    const { container, button, render } = renderBackup()
    await click(container, "Download")
    expect(button("Download")?.disabled).toBe(false)
    expect(button("Download ordinary only")?.disabled).toBe(false)
    downloadState.rows = [...downloadState.rows]
    render()
    expect(button("Download")?.disabled).toBe(false)
    expect(button("Download ordinary only")).toBeUndefined()
  })

  it.each(["tenant", "storage"])("drops a late ordinary-only offer after switching %s away and back", async scope => {
    vi.stubGlobal("alert", vi.fn())
    let finish!: (response: Response) => void
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { finish = resolve })))
    const { container, button, render } = renderBackup()
    await click(container, "Download")
    if (scope === "tenant") state.tenant = 1
    else downloadState.storage = "anotheraccount"
    render()
    state.tenant = 0
    downloadState.storage = ""
    render()
    await act(async () => finish(Response.json({ ordinaryOnlyAvailable: true }, { status: 503 })))
    expect(button("Download")?.disabled).toBe(false)
    expect(button("Download ordinary only")).toBeUndefined()
  })
})

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function click(container: HTMLElement, label: string) {
  const button = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)
  if (!button) throw new Error(`No button ${label}`)
  await act(async () => button.click())
  await flush()
}

const cards = (container: HTMLElement, title: string) => [...container.querySelectorAll("[data-notice-tone] > div > p")].filter(summary => summary.textContent?.includes(title)).length

describe("Backup History notices", () => {
  it("shows the large-storage provisioning warning without hiding ordinary history", () => {
    state.warnings = ["Storage not provisioned for large backups. Rerun New-TenuVaultStorage.ps1 -BackupReaderAppId <application ID>."]
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push(root)
    act(() => root.render(createElement(BackupRestorePage)))
    const warning = container.querySelector('[data-notice-tone="warning"]')!
    expect(warning.textContent).toContain("New-TenuVaultStorage.ps1")
    expect(warning.querySelector("[hidden]")?.textContent).toContain("Storage not provisioned for large backups")
    state.warnings = []
  })

  it("shows one card per notice for each tenant, also when both notices are shown and the tenant changes", () => {
    state.damagedFiles = 3
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push(root)
    state.tenant = 0
    state.sealed = 2
    act(() => root.render(createElement(BackupRestorePage)))
    expect(cards(container, "backup files need attention")).toBe(1)
    expect(cards(container, "older Azure backups need a recovery key")).toBe(1)
    state.tenant = 1
    state.damagedFiles = 4
    act(() => root.render(createElement(BackupRestorePage)))
    expect(cards(container, "backup files need attention")).toBe(1)
    expect(cards(container, "older Azure backups need a recovery key")).toBe(1)
    expect(container.textContent).toContain("TenuVault cannot read 4 files")
  })

  it.each(["updated", "failed"])("keeps a key import check started for one tenant off the next tenant's card when it ends %s after the switch", async (outcome) => {
    backups.importRecoveryKey.mockResolvedValue({ localFolder: "/backups", keyFingerprint: "BBBB", recoveryExported: true, hasLocalBackups: true })
    let finish!: () => void
    state.refresh = () => new Promise((resolve) => { finish = () => resolve(outcome) })
    state.tenant = 0
    state.sealed = 0
    state.damagedFiles = 3
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push(root)
    act(() => root.render(createElement(BackupRestorePage)))
    await click(container, "Details")
    await click(container, "Import recovery key")
    const textarea = container.querySelector("textarea")!
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!
    act(() => {
      setter.call(textarea, "TVK2.example")
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await click(container, "Import")
    expect(container.textContent).toContain("Checking the backups again...")

    // The admin selects the second tenant while the first tenant's list is still read again.
    state.tenant = 1
    state.damagedFiles = 4
    act(() => root.render(createElement(BackupRestorePage)))
    await act(async () => finish())
    await flush()

    expect(container.textContent).toContain("TenuVault cannot read 4 files")
    const toggle = [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Details")!
    expect(toggle.getAttribute("aria-expanded")).toBe("false")
    expect(toggle.textContent?.trim()).toBe("Details")
    expect(container.querySelector("textarea")).toBeNull()
    expect(container.textContent).not.toContain("Checking the backups again...")
    expect(container.textContent).not.toContain("still cannot read")
    expect(container.textContent).not.toContain("could not be checked again")
    state.refresh = () => Promise.resolve("updated")
  })
})

it.each(["intune", "entra"])("checks the recovery drill tab for a %s-only Restore Operator", async workload => {
  downloadState.search = "tab=drill"
  state.tenant = 0
  Object.defineProperty(navigator, "platform", { value: "Win32", configurable: true })
  Object.defineProperty(window, "tenuvault", { configurable: true, value: { backups: {
    effectiveAccess: async () => ({ governed: true, available: true, mode: "roles", rights: { restore: [workload] } }),
    onAccessChanged: () => () => {},
  } } })
  vi.stubGlobal("fetch", async () => Response.json({ drills: [] }))
  try {
    const root = createRoot(document.body.appendChild(document.createElement("div")))
    roots.push(root)
    await act(async () => root.render(createElement(BackupRestorePage)))
    expect(document.body.textContent?.includes("Recovery drills with a timed restore")).toBe(workload === "intune")
    if (workload === "entra") expect(document.body.textContent).toContain("Restore Operator")
  } finally {
    Reflect.deleteProperty(window, "tenuvault")
    Reflect.deleteProperty(navigator, "platform")
  }
})
