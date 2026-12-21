import { randomUUID } from "node:crypto"
import { Notification, type BrowserWindow } from "electron"
import { backupToastArgument, backupToastXml } from "../../shared/backup-toast"
import type { BackupRefusal } from "../../shared/ipc"
import { noticeText } from "../native-dialog"
import { isGuid } from "../../shared/security"

export function backupTenantLabel(tenant: { name?: string; domain?: string }): string {
  return [tenant.name?.trim(), tenant.domain?.trim()].find((label) => label && !isGuid(label)) ?? "this tenant"
}

export function navigateToBackupSchedule(window: BrowserWindow, route: string): void {
  if (window.isDestroyed()) return
  const navigate = () => {
    if (window.isDestroyed()) return
    void window.webContents.executeJavaScript(`location.hash = ${JSON.stringify(route)}`).catch((error: unknown) => console.warn(String(error)))
  }
  if (window.webContents.isLoadingMainFrame()) window.webContents.once("did-finish-load", navigate)
  else navigate()
}

/** Failed unattended backups open the affected tenant's schedule, including after the window was closed. */
export function notifyBackupFailure(
  tenant: { tenantId: string; name?: string; domain?: string },
  message: string,
  trigger: BackupRefusal["trigger"],
  openSchedule: (tenantId: string, toastId?: string) => void,
  display: (notification: Notification) => void = notification => notification.show(),
  useToastActivator = false,
  useProtocol = false,
): void {
  if (!Notification.isSupported()) return
  const { title, body } = noticeText({ title: `${trigger === "tray" ? "Tray" : "Scheduled"} backup of ${backupTenantLabel(tenant)} failed`, body: message })
  const toastId = useToastActivator ? randomUUID() : undefined
  const notification = new Notification({
    title,
    body,
    ...(toastId && { toastXml: backupToastXml(title, body, backupToastArgument(tenant.tenantId, toastId), useProtocol) }),
  })
  notification.on("click", () => openSchedule(tenant.tenantId, toastId))
  display(notification)
}
