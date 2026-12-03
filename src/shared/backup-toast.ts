import { isGuid } from "./security"

const SCHEDULE_PREFIX = "tenuvault:v1:open-schedule?tenant="
const SCHEDULE_ARGUMENT_LENGTH = SCHEDULE_PREFIX.length + 36 * 2 + "&id=".length

export function backupToastArgument(tenantId: string, toastId: string): string {
  return `${SCHEDULE_PREFIX}${tenantId}&id=${toastId}`
}

export function parseBackupToastArgument(argument: unknown): { tenantId: string; toastId: string } | undefined {
  // Allow one pair of double quotes and one layer of percent encoding.
  if (typeof argument !== "string" || argument.length > SCHEDULE_ARGUMENT_LENGTH * 3 + 2) return
  let value: string
  try {
    value = decodeURIComponent(argument)
  } catch {
    return
  }
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
  if (value.length !== SCHEDULE_ARGUMENT_LENGTH || !value.startsWith(SCHEDULE_PREFIX)) return
  const [tenantId, toastId] = value.slice(SCHEDULE_PREFIX.length).split("&id=")
  if (isGuid(tenantId) && isGuid(toastId) && value === backupToastArgument(tenantId, toastId)) {
    return { tenantId: tenantId.toLowerCase(), toastId: toastId.toLowerCase() }
  }
}

export function parseForwardedBackupToast(data: unknown): ReturnType<typeof parseBackupToastArgument> {
  if (!data || typeof data !== "object" || Array.isArray(data)) return
  const field = Object.getOwnPropertyDescriptor(data, "backupToastArgument")
  return parseBackupToastArgument(field?.value)
}

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;").replaceAll("\r", "&#13;")
}

export function backupToastXml(title: string, body: string, argument: string): string {
  return `<toast launch="${escapeXml(argument)}"><visual><binding template="ToastGeneric"><text>${escapeXml(title)}</text><text>${escapeXml(body)}</text></binding></visual></toast>`
}
