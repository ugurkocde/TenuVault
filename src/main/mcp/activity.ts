export interface McpActivityEntry {
  id: string
  timestamp: string
  clientName: string
  clientNameUnverified: true
  tool: string
  tenantId?: string
  status: "executing" | "completed" | "failed" | "denied" | "expired" | "cancelled" | "partial" | "awaiting_intune_approval" | "pending_approval"
  summary: string
}

export function plainText(value: string, limit: number): string {
  return value
    // oxlint-disable-next-line no-control-regex
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    // oxlint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
    .slice(0, limit)
}

export class McpActivity {
  private readonly entries: McpActivityEntry[] = []

  constructor(private readonly onEntry?: (entry: McpActivityEntry) => void) {}

  record(entry: Omit<McpActivityEntry, "clientNameUnverified" | "timestamp">): void {
    // A later approval may outlive the 45 second MCP reply. Move its row to
    // the front without duplicating it or retaining raw request arguments.
    const existing = this.entries.findIndex(item => item.id === entry.id)
    if (existing >= 0) this.entries.splice(existing, 1)
    const safe: McpActivityEntry = {
      ...entry,
      timestamp: new Date().toISOString(),
      clientName: plainText(entry.clientName, 100),
      clientNameUnverified: true,
      tool: plainText(entry.tool, 80),
      summary: plainText(entry.summary, 240),
    }
    this.entries.unshift(safe)
    if (this.entries.length > 100) this.entries.pop()
    try { this.onEntry?.(safe) } catch { /* The renderer can close during a call. */ }
  }

  recent(tenantId: string, limit: number, since?: string, action?: string): McpActivityEntry[] {
    return this.entries.filter(entry => entry.tenantId === tenantId &&
      (!since || entry.timestamp >= since) && (!action || entry.tool === action)).slice(0, limit)
  }

  /** Every tenant's recent entries, newest first, for the MCP screen feed. */
  recentAll(limit: number): McpActivityEntry[] {
    return this.entries.slice(0, Math.max(0, Math.min(limit, 100)))
  }
}
