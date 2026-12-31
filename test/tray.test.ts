import { beforeEach, describe, expect, it, vi } from "vitest"
import { AppTray, trayMenuTemplate, type TrayActions } from "../src/main/tray"

const mocks = vi.hoisted(() => ({
  buildFromTemplate: vi.fn(template => template),
  setContextMenu: vi.fn(),
}))

vi.mock("electron", () => ({
  app: { getName: () => "TenuVault" },
  Menu: { buildFromTemplate: mocks.buildFromTemplate },
  nativeImage: { createFromPath: () => ({ isEmpty: () => false, setTemplateImage: vi.fn() }) },
  Tray: class {
    setContextMenu = mocks.setContextMenu
    setToolTip() {}
    on() {}
  },
}))
vi.mock("../resources/tray.png?asset", () => ({ default: "tray.png" }))
vi.mock("../resources/trayTemplate.png?asset", () => ({ default: "trayTemplate.png" }))

const actions = (): TrayActions => ({ open: vi.fn(), backUpAll: vi.fn(), nextBackup: () => null, quit: vi.fn() })
const backupNote = "Backups also run when TenuVault is closed"

describe("background backup tray notice", () => {
  beforeEach(() => vi.clearAllMocks())

  it("disables the all-tenant action and explains missing shared access", () => {
    const menu = trayMenuTemplate(actions(), false, "Access denied by the Windows service.")
    expect(menu[1]).toMatchObject({ enabled: false })
    expect(menu[2]).toMatchObject({ enabled: false, label: "Access denied by the Windows service." })
  })

  it("places a disabled closed-app backup notice directly above Quit when installed", () => {
    const menu = trayMenuTemplate(actions(), true)
    expect(menu.at(-2)).toEqual({ label: backupNote, enabled: false })
    expect(menu.at(-1)).toMatchObject({ label: "Quit TenuVault", click: expect.any(Function) })
  })

  it("leaves the note out when the runner is not installed", () => {
    const menu = trayMenuTemplate(actions(), false)
    expect(menu.some(item => item.label === backupNote)).toBe(false)
    expect(menu.at(-1)?.label).toBe("Quit TenuVault")
    expect(menu).toContainEqual({ label: "No scheduled backups", enabled: false })
  })

  it("keeps the scheduled backup summary alongside the closed-app backup notice", () => {
    const menu = trayMenuTemplate({ ...actions(), nextBackup: () => "Mon 07:45" }, true)
    expect(menu).toContainEqual({ label: "Next backup: Mon 07:45", enabled: false })
  })

  it("refreshes the native menu after installation and removal", () => {
    const tray = new AppTray(actions())
    tray.create()
    expect(mocks.buildFromTemplate.mock.lastCall?.[0]).not.toContainEqual({ label: backupNote, enabled: false })
    tray.setClosedAppBackupsActive(true)
    expect(mocks.buildFromTemplate.mock.lastCall?.[0]).toContainEqual({ label: backupNote, enabled: false })
    tray.setClosedAppBackupsActive(false)
    expect(mocks.buildFromTemplate.mock.lastCall?.[0]).not.toContainEqual({ label: backupNote, enabled: false })
    expect(mocks.setContextMenu).toHaveBeenCalledTimes(3)
  })
})
