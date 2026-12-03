import { isGuid } from "./security"

const SCHEDULE_PREFIX = "tenuvault:v1:open-schedule?tenant="

export function backupToastArgument(tenantId: string, toastId: string): string {
  return `${SCHEDULE_PREFIX}${tenantId}&id=${toastId}`
}

export function parseBackupToastArgument(argument: string): { tenantId: string; toastId: string } | undefined {
  if (!argument.startsWith(SCHEDULE_PREFIX)) return
  const [tenantId, toastId] = argument.slice(SCHEDULE_PREFIX.length).split("&id=")
  if (isGuid(tenantId) && isGuid(toastId) && argument === backupToastArgument(tenantId, toastId)) {
    return { tenantId: tenantId.toLowerCase(), toastId: toastId.toLowerCase() }
  }
}

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;").replaceAll("\r", "&#13;")
}

export function backupToastXml(title: string, body: string, argument: string): string {
  return `<toast launch="${escapeXml(argument)}"><visual><binding template="ToastGeneric"><text>${escapeXml(title)}</text><text>${escapeXml(body)}</text></binding></visual></toast>`
}
