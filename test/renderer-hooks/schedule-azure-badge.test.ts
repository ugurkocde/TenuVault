import { BackupScheduler } from "../../src/main/backup/scheduler"
import { HostedSettingsSync } from "../../src/main/hosted-settings/service"
import { OTHER_SCHEDULE_OWNER, SHARED_ACCESS_PAUSE, UNCONFIRMED_SCHEDULE_OWNER, type HostedSettingsState } from "../../src/shared/hosted-settings"
import { memoryStore } from "../helpers"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("../../src/renderer/components/ServiceBackupNotice", () => ({ ServiceBackupNotice: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const scheduleState = vi.hoisted(() => ({ saved: true, current: [] as unknown[], set: vi.fn(async () => []) }))
const hosted = vi.hoisted(() => ({ api: undefined as object | undefined, tenantId: "aaaaaaaa-1111-4111-8111-111111111111" }))
const licenseStatus = vi.hoisted(() => ({ current: null as unknown }))

vi.mock("../../src/renderer/lib/bridge", () => ({
  bridge: {
    get hostedSettings() { return hosted.api },
    schedules: { set: scheduleState.set },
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
vi.mock("~/contexts/TenantContext", () => ({ useTenants: () => hosted.api ? [{ name: "Example", credentials: { tenantId: hosted.tenantId } }] : [], useTenantOperations: () => ({}) }))

import { HostedSettingsCard } from "../../src/renderer/components/HostedSettingsCard"
import { BackupSchedulePanel } from "../../src/renderer/components/BackupSchedulePanel"

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.replaceChildren()
  licenseStatus.current = null
  scheduleState.saved = true
  scheduleState.current = []
  hosted.api = undefined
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

it.each([
  [OTHER_SCHEDULE_OWNER, true],
  [SHARED_ACCESS_PAUSE, true],
  [UNCONFIRMED_SCHEDULE_OWNER, true],
  ["Paused: this tenant uses cloud backups.", false],
])("shows a skipped slot with reason %s and a shared settings link only when relevant", async (reason, linksToSharedSettings) => {
  licenseStatus.current = statusFor("pro")
  scheduleState.current = [{ tenantId: "tenant", frequency: "daily", enabled: true, time: "02:00", since: "2026-11-01T00:00:00Z",
    attempts: 0, nextRunAt: null, lastSkipped: { slot: "2026-12-01T02:00:00Z", reason } }]
  await azureRadio()
  expect(document.body.textContent).toContain(reason)
  expect(document.body.textContent).toContain("Last skipped backup")
  expect(document.body.textContent).not.toContain("Upcoming backups on this computer")
  expect(Boolean(document.querySelector('a[href*="section=transfer&tenant=tenant"]'))).toBe(linksToSharedSettings)
})

it.each(["refresh", "stop sharing"])("unlocks the saved schedule through the %s controls while sync stays off", async action => {
  const { tenantId } = hosted
  const store = memoryStore()
  const since = "2026-12-01T01:00:00Z"
  store.set(`hostedSettings.mode.${tenantId}`, "enabled")
  store.set(`hostedSettings.otherScheduleOwnerSince.${tenantId}`, since)
  // A previous version stamped the skip after disabling this schedule.
  store.set("backup.schedules", JSON.stringify({ [tenantId]: { tenantId, frequency: "weekly", weekday: 1, enabled: false,
    time: "02:00", since, attempts: 0, lastSkipped: { slot: since, reason: OTHER_SCHEDULE_OWNER } } }))
  const scheduler = new BackupScheduler(store, vi.fn(), () => { scheduleState.current = scheduler.stored() })
  scheduleState.current = scheduler.stored()
  const listeners = new Set<(state: HostedSettingsState) => void>()
  const prepare = vi.fn()
  const request = vi.fn(async (_identity: unknown, { action }: { action: string }) => action === "delete"
    ? { kind: "disabled" as const, revision: 3 }
    : { kind: "read" as const, revision: 3, updatedAt: since, settings: { app: {}, tenant: { schedule: null } } })
  const sync = new HostedSettingsSync({
    store, client: { request }, account: () => "profile",
    identity: async () => ({ installId: tenantId, publicClientProof: "proof", appVersion: "1", os: "win32" }),
    clearSkipped: id => scheduler.clearSkipped(id), setRetention: vi.fn(), capture: vi.fn(), prepare, applied: vi.fn(),
    changed: state => listeners.forEach(listener => listener(state)),
  })
  hosted.api = {
    state: async () => sync.state(tenantId),
    onApplied: () => vi.fn(),
    onChanged: (listener: (state: HostedSettingsState) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    setEnabled: sync.setEnabled.bind(sync), refreshOwner: sync.refreshOwner.bind(sync), stopSharing: sync.stopSharing.bind(sync),
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")))
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null,
    createElement(HostedSettingsCard, { active: true }), createElement(BackupSchedulePanel, { tenantId, tenantName: "Example" }))))
  const button = (label: string) => [...document.querySelectorAll("button")].find(node => node.textContent === label)!
  const checkbox = [...document.querySelectorAll("label")].find(node => node.textContent?.includes("Back up Example automatically"))!.querySelector("input")!
  expect(checkbox.disabled).toBe(true)
  expect(document.body.textContent).toContain("select “Run the schedule here instead”")
  expect(document.body.textContent).not.toContain("turn sync on to take over")
  expect(() => sync.assertLocalSchedule(tenantId)).toThrow("Run the schedule here instead")
  await act(async () => document.querySelector<HTMLElement>('#hosted-settings [role="switch"]')!.click())
  expect(checkbox.disabled).toBe(true)
  expect(button("Save").disabled).toBe(true)
  expect(() => sync.assertLocalSchedule(tenantId)).toThrow("turn sync on to take over")
  if (action === "refresh") await act(async () => button("Check schedule owner").click())
  else {
    await act(async () => button("Stop sharing for everyone…").click())
    await act(async () => button("Stop sharing").click())
  }
  expect(request.mock.calls.map(([, body]) => body.action)).toEqual([action === "refresh" ? "read" : "delete"])
  expect(prepare).not.toHaveBeenCalled()
  expect(sync.state(tenantId)).toMatchObject({ enabled: false, sharing: action === "refresh" })
  expect(scheduler.stored()[0]?.lastSkipped).toBeUndefined()
  expect(document.body.textContent).not.toContain(OTHER_SCHEDULE_OWNER)
  expect(checkbox.disabled).toBe(false)
  await act(async () => checkbox.click())
  expect(button("Save").disabled).toBe(false)
  await act(async () => button("Save").click())
  expect(scheduleState.set).toHaveBeenCalledWith(expect.objectContaining({ tenantId, enabled: true }))
  await sync.assertScheduleSave(tenantId)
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
