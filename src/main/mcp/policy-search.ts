import { safeFileName } from "../backup/engine"
import { publicItem, type McpBackupReader } from "./backup-reader"
import { REDACTED, redactMcpPayload } from "./redactor"

const MAX_PAYLOADS = 200

function matchingValue(value: unknown, query: string): string | undefined {
  if (typeof value === "string" && value !== REDACTED) {
    const at = value.toLowerCase().indexOf(query)
    return at < 0 ? undefined : value.slice(Math.max(0, at - 60), at + 140)
  }
  if ((typeof value === "number" || typeof value === "boolean") && String(value).includes(query)) return String(value)
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) {
      const match = matchingValue(child, query)
      if (match !== undefined) return match
    }
  }
}

export class PolicySearchService {
  async search(backup: Pick<McpBackupReader, "backupId" | "items" | "snapshot">, options: {
    query: string; folder?: string; searchSettingValues?: boolean; limit: number; signal?: AbortSignal
  }) {
    const query = options.query.trim().toLowerCase()
    const filenameQuery = safeFileName(query)
    const matches = []
    let scannedPayloads = 0
    let unreadablePayloads = 0
    let truncated = false
    for await (const item of backup.items(options.folder)) {
      options.signal?.throwIfAborted()
      const name = redactMcpPayload(item.displayName) as string
      const foldedName = name.toLowerCase()
      let matchSource = name !== REDACTED && (foldedName.includes(query) || foldedName.includes(filenameQuery)) ? "displayName"
        : item.itemId.toLowerCase().includes(query) ? "itemId" : undefined
      let snippet: string | undefined = matchSource === "displayName" ? name.slice(0, 200) : undefined
      if (!matchSource && options.searchSettingValues) {
        if (scannedPayloads >= MAX_PAYLOADS) { truncated = true; continue }
        scannedPayloads++
        const snapshot = await backup.snapshot(item).catch(() => undefined)
        if (!snapshot) {
          options.signal?.throwIfAborted()
          unreadablePayloads++
          truncated = true
          continue
        }
        const { id: _id, assignments: _assignments, ...settings } = snapshot
        snippet = matchingValue(redactMcpPayload(settings), query)
        if (snippet !== undefined) matchSource = "settingValue"
      }
      if (!matchSource) continue
      if (matches.length >= options.limit) { truncated = true; break }
      matches.push({ backupId: backup.backupId, ...publicItem(item), matchSource, snippet })
    }
    return { matches, truncated, scannedPayloads, unreadablePayloads }
  }
}
