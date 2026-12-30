import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const bridge = vi.hoisted(() => ({
  settingsTransfer: { azureStatus: vi.fn(async (): Promise<import("../../src/shared/azure-settings").AzureLocalStatus> => ({ account: "teststore", enabled: false, owner: false })) },
  schedules: { list: vi.fn(), set: vi.fn() },
  backups: { settings: vi.fn(), exportRecoveryKey: vi.fn() },
}))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge }))
vi.mock("../../src/renderer/lib/plan-dialog", () => ({ showFeaturePlanError: vi.fn() }))

import { FirstBackupNextSteps } from "../../src/renderer/components/FirstBackupNextSteps"

const TENANT = "11111111-1111-1111-1111-111111111111"
const roots: Root[] = []
const containers: HTMLDivElement[] = []

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  for (const container of containers.splice(0)) container.remove()
  localStorage.clear()
  vi.resetAllMocks()
})

async function render(local: boolean) {
  bridge.schedules.list.mockResolvedValue([])
  bridge.backups.settings.mockResolvedValue({ localFolder: "/backups", keyFingerprint: "AAAA", recoveryExported: false, hasLocalBackups: true })
  const container = document.createElement("div")
  document.body.appendChild(container)
  containers.push(container)
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(FirstBackupNextSteps, { tenantId: TENANT, plan: "pro", local })))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  return container
}

describe("first backup next steps", () => {
  it("asks to save the recovery key for backups on this device", async () => {
    const container = await render(true)
    expect(container.textContent).toContain("Save your recovery key")
  })

  it("leaves the recovery key out for Azure storage, which does not depend on it", async () => {
    const container = await render(false)
    expect(container.textContent).toContain("Turn on daily backups")
    expect(container.textContent).not.toContain("recovery key")
    expect(bridge.backups.settings).not.toHaveBeenCalled()
  })

  it("does not offer to schedule the first Azure backup on a follower", async () => {
    bridge.settingsTransfer.azureStatus.mockResolvedValueOnce({ account: "teststore", enabled: true, owner: false })
    const container = await render(false)
    expect(container.textContent).toContain("The publishing profile manages")
    expect(container.querySelector("button")).toBeNull()
  })

  it("warns about a changed publisher during onboarding", async () => {
    bridge.settingsTransfer.azureStatus.mockResolvedValueOnce({ account: "teststore", enabled: true, owner: false, problem: "replaced" })
    const container = await render(false)
    expect(container.textContent).toContain("check who changed the file")
    expect(container.querySelector("button")).toBeNull()
  })

  it("retires the dashboard first-backup banner when daily backups are turned on", async () => {
    bridge.schedules.set.mockResolvedValue([{ tenantId: TENANT, enabled: true, frequency: "daily", time: "02:00" }])
    const container = await render(false)
    const button = [...container.querySelectorAll("button")].find(b => b.textContent === "Turn on daily backups")!
    await act(async () => button.click())
    expect(localStorage.getItem(`tenuvault:dashboard:first-backup:${TENANT}`)).toBe("1")
  })
})
