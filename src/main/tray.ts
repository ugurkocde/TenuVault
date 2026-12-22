import { app, Menu, nativeImage, Tray, type MenuItemConstructorOptions } from "electron"
import { nativeText } from "./language"
import trayIcon from "../../resources/tray.png?asset"
import trayTemplate from "../../resources/trayTemplate.png?asset"

export interface TrayActions {
  open: () => void
  backUpAll: () => void
  nextBackup: () => string | null
  quit: () => void
}

export function trayMenuTemplate(actions: TrayActions, closedAppBackupsActive: boolean): MenuItemConstructorOptions[] {
  const next = actions.nextBackup()
  return [
    { label: nativeText("Open TenuVault"), click: () => actions.open() },
    { label: nativeText("Back up all tenants now"), click: () => actions.backUpAll() },
    { type: "separator" },
    { label: nativeText(next ? `Next backup: ${next}` : "No scheduled backups"), enabled: false },
    { type: "separator" },
    ...(closedAppBackupsActive ? [{ label: nativeText("Backups also run when TenuVault is closed"), enabled: false }] : []),
    { label: nativeText(`Quit ${app.getName()}`), click: () => actions.quit() },
  ]
}

/** System tray (Windows) or menu bar (macOS) icon that keeps scheduled backups running. */
export class AppTray {
  private tray: Tray | null = null
  private closedAppBackupsActive = false
  /** False when the icon image could not be loaded (for example a packaging mistake). */
  iconLoaded = false

  constructor(private readonly actions: TrayActions) {}

  setClosedAppBackupsActive(active: boolean): void {
    this.closedAppBackupsActive = active
    this.refresh()
  }

  create(): void {
    if (this.tray) return
    const image = nativeImage.createFromPath(process.platform === "darwin" ? trayTemplate : trayIcon)
    this.iconLoaded = !image.isEmpty()
    if (process.platform === "darwin") image.setTemplateImage(true)
    this.tray = new Tray(image)
    this.tray.setToolTip("TenuVault")
    this.tray.on("click", () => this.actions.open())
    this.refresh()
  }

  /** Rebuilds the menu, for example when schedules change. */
  refresh(): void {
    if (!this.tray) return
    this.tray.setContextMenu(
      Menu.buildFromTemplate(trayMenuTemplate(this.actions, this.closedAppBackupsActive)),
    )
  }
}
