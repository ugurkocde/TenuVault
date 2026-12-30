import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("../../src/renderer/components/ServiceBackupNotice", () => ({ ServiceBackupNotice: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const scheduleState = vi.hoisted(() => ({ saved: true, current: [] as unknown[], set: vi.fn(async () => []) }))
const syncStatus = vi.hoisted(() => vi.fn(async (): Promise<import("../../src/shared/azure-settings").AzureLocalStatus> => ({ account: "stcontoso", enabled: false, owner: false })))
const licenseStatus = vi.hoisted(() => ({ current: null as unknown }))

vi.mock("../../src/renderer/lib/bridge", () => ({
  bridge: {
    schedules: { set: scheduleState.set },
    settingsTransfer: { azureStatus: syncStatus },
    app: { info: async () => ({ version: "1.0.0", platform: "darwin", trayIconLoaded: true }) },
    preferences: { get: async () => ({ startAtLogin: false, keepRunningInTray: true, retentionDays: 30, autoUpdate: true, nightlyUpdates: false, autoUpdateManaged: false }), set: async () => ({}) },
    backgroundLaunch: { status: async () => ({ supported: true, installed: false }) },
    backupReader: { status: async () => ({ supported: true, available: false, reader: null }) },
    backups: { exportRecoveryKey: async () => ({ saved: scheduleState.saved = true }), scope: () => new Promise(() => undefined), settings: async () => ({ localFolder: "/tmp/backups", keyFingerprint: "AAAA", recoveryExported: scheduleState.saved, hasLocalBackups: false }) },
    license: { open: async () => undefined },
    storage: { getItemSync: () => null, setItem: async () => undefined, removeItem: async () => undefined },
  },
}))
vi.mock("../../src/renderer/lib/license", async (original) => ({
  ...(await original<typeof import("../../src/renderer/lib/license")>()),
  useLicense: () => ({ status: licenseStatus.current, error: null, refresh: async () => undefined }),
}))
vi.mock("../../src/renderer/lib/schedules", async (original) => ({
  ...(await original<typeof import("../../src/renderer/lib/schedules")>()),
  useSchedules: () => ({ schedules: scheduleState.current, error: null, loading: false, reload: () => undefined }),
  useRefusals: () => ({ refusals: [], error: null, loading: false, reload: () => undefined }),
}))
vi.mock("~/contexts/TenantContext", () => ({ useTenants: () => [], useTenantOperations: () => ({}) }))

import { BackupSchedulePanel } from "../../src/renderer/components/BackupSchedulePanel"

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.replaceChildren()
  licenseStatus.current = null
  scheduleState.saved = true
  scheduleState.current = []
  scheduleState.set.mockReset()
  vi.useRealTimers()
})

function statusFor(plan: "community" | "pro" | "msp") {
  const paid = plan !== "community"
  const tenant = { tenantId: "tenant", signedIn: true, activated: paid, entitled: paid, source: paid ? "key" : null, plan, tenants: paid ? 2 : null, expiresAt: paid ? "2030-01-01T00:00:00.000Z" : null, validUntil: null, shared: null, shareNeedsSignIn: false, displayKey: null, message: null }
  return { hasKey: paid, keyState: paid ? "active" : "none", keyMessage: null, keyHint: null, persisted: true, offline: false, message: null, plan: paid ? plan : null, tenantLimit: paid ? 2 : null, validUntil: null, communityTenantId: paid ? null : "tenant", tenants: [tenant] }
}

async function azureRadio(extra: Partial<import("react").ComponentProps<typeof BackupSchedulePanel>> = {}): Promise<HTMLButtonElement> {
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  act(() => root.render(createElement(MemoryRouter, null, createElement(BackupSchedulePanel, { tenantId: "tenant", tenantName: "Contoso", ...extra }))))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  return [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((radio) => radio.textContent?.includes("In Azure"))!
}

describe("Azure cloud runner option", () => {
  it("carries the Pro badge for Community and still opens the cloud setup", async () => {
    licenseStatus.current = statusFor("community")
    const radio = await azureRadio()
    expect(radio.textContent).toContain("In Azure, no computer neededPro")
    expect(radio.disabled).toBe(false)
    await act(async () => radio.click())
    expect(radio.getAttribute("aria-checked")).toBe("true")
  })

  it("shows no badge on Pro, MSP or while the plan is not known", async () => {
    for (const status of [statusFor("pro"), statusFor("msp"), null]) {
      licenseStatus.current = status
      const radio = await azureRadio()
      expect(radio.textContent).toContain("In Azure, no computer needed")
      expect(radio.textContent).not.toContain("neededPro")
      document.body.replaceChildren()
    }
  })
})

it.each(["daily", "monthly"] as const)("shows the saved %s schedule fallback on Community", async frequency => {
  licenseStatus.current = statusFor("community")
  scheduleState.current = [{ tenantId: "tenant", frequency, enabled: true, time: "02:00", monthDay: frequency === "monthly" ? -1 : undefined, fallbackWeekday: 1, since: "2026-11-01T00:00:00Z", attempts: 0, nextRunAt: null }]
  await azureRadio()
  expect(document.querySelector("#schedule-frequency-weekly")?.getAttribute("aria-checked")).toBe("true")
  expect(document.querySelector("#schedule-frequency-daily")?.getAttribute("aria-checked")).toBe("false")
  expect([...document.querySelectorAll("button")].find(button => button.textContent === "Save")?.disabled).toBe(true)
  expect(document.body.textContent).toContain("Runs weekly on Monday at 02:00 on Community. Your saved schedule returns with Pro.")
})

it.each(["daily", "weekly"] as const)("confirms a paused %s Azure switch without editing the schedule", async (frequency) => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date("2026-11-09T12:00:00Z"))
  licenseStatus.current = statusFor("community")
  scheduleState.current = [{ tenantId: "tenant", frequency, enabled: true, time: "02:00", fallbackWeekday: frequency === "daily" ? 1 : undefined, weekday: frequency === "weekly" ? 4 : undefined, since: "2026-11-01T00:00:00Z", attempts: 0, nextRunAt: null }]
  const tenant = { name: "Contoso", credentials: { tenantId: "tenant" }, resources: { storageAccountName: "stcontoso" } } as import("~/contexts/TenantContext").Tenant
  const onStorageChange = vi.fn()
  await azureRadio({ tenant, onStorageChange })
  expect(document.body.textContent).toContain("Paused: Azure storage needs Pro")
  expect(document.body.textContent).not.toContain("Upcoming backups on this computer")
  const button = [...document.querySelectorAll('button')].find(button => button.textContent === "Switch to weekly local backups")!
  await act(async () => button.click())
  expect(onStorageChange).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain("Your existing Azure backups are kept")
  const confirm = [...document.querySelectorAll('button')].find(button => button.textContent === "Switch to local backups")!
  await act(async () => confirm.click())
  expect(scheduleState.set).not.toHaveBeenCalled()
  expect(onStorageChange).toHaveBeenCalledWith(tenant, { kind: "local" })
})

it("keeps a schedule paused by sync removal off without replacing its saved recurrence", async () => {
  licenseStatus.current = statusFor("community")
  scheduleState.current = [{ tenantId: "tenant", frequency: "daily", enabled: false, time: "02:00", fallbackWeekday: 1, pausedAfterSyncRemoval: true, since: "2026-11-01T00:00:00Z", attempts: 0, nextRunAt: null }]
  await azureRadio()
  const notice = document.querySelector('[data-notice-tone="warning"]')!
  expect(notice.textContent).toContain("Paused after settings sync was removed")
  const button = notice.querySelector("button")!
  expect(button.textContent).toBe("Keep off")
  await act(async () => button.click())
  expect(scheduleState.set).toHaveBeenCalledExactlyOnceWith({ tenantId: "tenant", frequency: "daily", enabled: false, time: "02:00" })
})

it("offers to save the unsaved local key and refreshes the notice after export", async () => {
  scheduleState.saved = false
  await azureRadio()
  expect(document.body.textContent).toContain("3 · Automatic backups")
  const notice = document.querySelector('[data-notice-tone="warning"]')!
  expect(notice.textContent).toContain("Recovery key AAAA")
  const button = notice.querySelector("button")!
  expect(button.textContent).toBe("Save recovery key")
  await act(async () => button.click())
  expect(document.body.textContent).toContain("recovery key AAAA saved")
  expect(document.body.contains(notice)).toBe(false)
})

it("blocks Daily even at the saved Pro time after a downgrade", async () => {
  licenseStatus.current = statusFor("community")
  scheduleState.current = [{ tenantId: "tenant", frequency: "daily", enabled: true, time: "02:00", fallbackWeekday: 1, since: "2026-11-01T00:00:00Z", attempts: 0, nextRunAt: null }]
  await azureRadio()
  await act(async () => document.querySelector<HTMLElement>("#schedule-frequency-daily")!.click())
  expect(document.body.textContent).toContain("Daily and flexible backup schedules")
  const save = [...document.querySelectorAll("button")].find(button => button.textContent === "Save")!
  expect(save.disabled).toBe(true)
  await act(async () => save.click())
  expect(scheduleState.set).not.toHaveBeenCalled()
  expect(document.querySelector("#schedule-frequency-daily")?.getAttribute("aria-checked")).toBe("true")
})


it("links a joined Azure profile to the correct settings without offering a second personal schedule", async () => {
  licenseStatus.current = statusFor("pro")
  syncStatus.mockResolvedValueOnce({ account: "stcontoso", enabled: true, owner: false })
  const tenant = { name: "Contoso", credentials: { tenantId: "tenant" }, resources: { storageAccountName: "stcontoso" } } as import("~/contexts/TenantContext").Tenant
  await azureRadio({ tenant })
  const label = [...document.querySelectorAll("label")].find(item => item.textContent?.includes("Back up Contoso automatically"))
  expect(label?.querySelector("input")?.disabled).toBe(true)
  expect(document.querySelector('a[href$="#azure-settings-sync"]')?.getAttribute("href")).toBe("/portal/settings?section=storage&tenant=tenant#azure-settings-sync")
})

it("explains a damaged sync record instead of attributing the schedule to another profile", async () => {
  licenseStatus.current = statusFor("pro")
  syncStatus.mockResolvedValueOnce({ problem: "damaged", account: "stcontoso", enabled: true, owner: false })
  const tenant = { name: "Contoso", credentials: { tenantId: "tenant" }, resources: { storageAccountName: "stcontoso" } } as import("~/contexts/TenantContext").Tenant
  await azureRadio({ tenant })
  expect(document.body.textContent).toContain("sync record is damaged")
  expect(document.body.textContent).not.toContain("The publishing profile manages")
})
