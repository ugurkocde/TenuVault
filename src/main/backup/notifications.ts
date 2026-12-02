import { Notification, type BrowserWindow } from "electron"
import type { BackupRefusal } from "../../shared/ipc"
import { isGuid } from "../../shared/security"

export function backupTenantLabel(tenant: { name?: string; domain?: string }): string {
  return [tenant.name?.trim(), tenant.domain?.trim()].find((label) => label && !isGuid(label)) ?? "this tenant"
}

/** Failed unattended backups open the affected tenant's schedule, including after the window was closed. */
export function notifyBackupFailure(
  tenant: { tenantId: string; name?: string; domain?: string },
  message: string,
  trigger: BackupRefusal["trigger"],
  openWindow: () => BrowserWindow | null | Promise<BrowserWindow | null>,
  display: (notification: Notification) => void = notification => notification.show(),
): void {
  if (!Notification.isSupported()) return
  const notification = new Notification({
    title: `${trigger === "tray" ? "Tray" : "Scheduled"} backup of ${backupTenantLabel(tenant)} failed`,
    body: message,
  })
  const openSchedule = (window: BrowserWindow | null) => {
    if (!window || window.isDestroyed()) return
    const route = `/portal/backup?tab=schedule&tenant=${encodeURIComponent(tenant.tenantId)}`
    const navigate = () => {
      if (window.isDestroyed()) return
      void window.webContents.executeJavaScript(`location.hash = ${JSON.stringify(route)}`).catch((error: unknown) => console.warn(String(error)))
    }
    if (window.webContents.isLoadingMainFrame()) window.webContents.once("did-finish-load", navigate)
    else navigate()
  }
  notification.on("click", () => {
    const window = openWindow()
    if (window instanceof Promise) void window.then(openSchedule)
    else openSchedule(window)
  })
  display(notification)
}
