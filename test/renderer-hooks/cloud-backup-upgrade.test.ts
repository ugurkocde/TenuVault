import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { CloudBackupSettings } from "../../src/renderer/components/CloudBackupSettings"
import type { Tenant } from "../../src/portal/contexts/TenantContext"
import type { CloudBackupConfig, CloudBackupStatus } from "../../src/shared/cloud-backup"

vi.mock("@desktop/lib/bridge", () => ({ bridge: { backups: { scope: async () => ({ scope: { excluded: [] } }) } } }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it("checks the runbook version and counts older pending audit receipts only once", async () => {
  const config: CloudBackupConfig = {
    tenantId: "tenant", subscriptionId: "subscription", resourceGroup: "rg", automationAccount: "automation",
    storageAccount: "store", scheduleName: "Daily", frequency: "daily", time: "", weekday: 0, timeZone: "UTC", tenantKey: "tenant", linked: true,
  }
  const status: CloudBackupStatus = {
    lastRunAt: "2026-11-24T01:00:00Z", lastStatus: "Success", lastMessage: "Backup completed.", backupFolder: null,
    runbookVersion: "1.5.0", auditCapability: true,
  }
  const node = document.createElement("div")
  const root = createRoot(node)
  const render = (runbookVersion: string) => act(async () => root.render(createElement(CloudBackupSettings, {
    tenant: undefined, plan: "pro",
    cloud: { config, status: { ...status, runbookVersion }, secondaryCopy: null, statusError: null, refresh: vi.fn(), save: vi.fn(), clear: vi.fn() },
  })))
  try {
    await render("1.5.0")
    expect.soft(node.textContent).toContain("Run the setup script again with the same values")
    expect.soft(node.textContent).toContain("include the latest Intune types in scheduled backups")
    await render("1.7.0")
    expect.soft(node.textContent).toContain("include the latest Intune types in scheduled backups")
    await render("1.9.0")
    expect.soft(node.textContent).toContain("include the latest Intune types in scheduled backups")
    await render("1.10.0")
    expect.soft(node.textContent).toContain("include the latest Intune types in scheduled backups")
    await render("1.11.0")
    expect.soft(node.textContent).not.toContain("Update the Azure backup runbook.")
    status.auditPending = 3
    status.auditOlderPending = 2
    status.auditOlderUnchecked = true
    await render("1.12.0")
    expect(node.textContent).toContain("At least 3 Azure audit events are pending delivery.")
    expect.soft(node.textContent).not.toContain("Update the Azure backup runbook.")
    await render("1.1.0")
    expect(node.textContent).toContain("recovery key from Key Vault")
  } finally {
    await act(async () => root.unmount())
  }
})

it("shows the last second copy of the saved target, also without a regular run", async () => {
  const config: CloudBackupConfig = {
    tenantId: "tenant", subscriptionId: "subscription", resourceGroup: "rg", automationAccount: "automation",
    storageAccount: "store", secondaryStorageAccount: "copystore", secondaryContainer: "intune-backups", scheduleName: "Daily", frequency: "daily", time: "", weekday: 0, timeZone: "UTC", tenantKey: "tenant", linked: true,
  }
  const node = document.createElement("div")
  const root = createRoot(node)
  const show = (secondaryCopy: Parameters<typeof CloudBackupSettings>[0]["cloud"]["secondaryCopy"]) => act(async () => root.render(createElement(CloudBackupSettings, {
    tenant: undefined, plan: "pro",
    cloud: { config, status: null, secondaryCopy, statusError: null, refresh: vi.fn(), save: vi.fn(), clear: vi.fn() },
  })))
  const render = (storageAccount: string, result: "Verified" | "Failed") => show({ lastRunAt: "2026-12-22T01:00:00Z", storageAccount, container: "intune-backups", result })
  try {
    await show("unavailable")
    expect(node.textContent).toContain("The result of the last copy could not be read.")
    await render("copystore", "Failed")
    expect(node.textContent).toContain("could not be verified")
    await render("copystore", "Verified")
    expect(node.textContent).toContain("Last copy verified")
    await render("formerstore", "Verified")
    expect(node.textContent).not.toContain("Last copy verified")
  } finally {
    await act(async () => root.unmount())
  }
})

it("only offers a PowerShell setup command for Azure storage", async () => {
  const node = document.createElement("div")
  const root = createRoot(node)
  const cloud = { config: null, status: null, secondaryCopy: null, statusError: null, refresh: vi.fn(), save: vi.fn(), clear: vi.fn() }
  const render = (storageAccountName: string) => act(async () => root.render(createElement(CloudBackupSettings, {
    tenant: { credentials: { tenantId: "tenant" }, resources: { storageAccountName } } as Tenant, plan: "pro", cloud,
  })))
  try {
    await render("azurestorage")
    const method = node.querySelector<HTMLSelectElement>("#cloud-setup-method")!
    await act(async () => { method.value = "script"; method.dispatchEvent(new Event("change", { bubbles: true })) })
    expect(node.textContent).toContain("Copy setup command")
    await render("tvlocal-test")
    expect(node.textContent).not.toContain("Copy setup command")
    expect(node.querySelector("code")).toBeNull()
  } finally {
    await act(async () => root.unmount())
  }
})
