export interface McpActivityEntry {
  id: string
  timestamp: string
  clientName: string
  clientNameUnverified: true
  tool: string
  tenantId?: string
  status: "completed" | "failed" | "denied" | "expired" | "cancelled" | "partial" | "awaiting_intune_approval" | "pending_approval"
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
  private cursor = 0
  private readonly entries: McpActivityEntry[] = []

  record(entry: Omit<McpActivityEntry, "clientNameUnverified" | "timestamp">): void {
    this.entries[this.cursor] = {
      ...entry,
      timestamp: new Date().toISOString(),
      clientName: plainText(entry.clientName, 100),
      clientNameUnverified: true,
      tool: plainText(entry.tool, 80),
      summary: plainText(entry.summary, 240),
    }
    this.cursor = (this.cursor + 1) % 100
  }

  recent(tenantId: string, limit: number, since?: string, action?: string): McpActivityEntry[] {
    const entries = [...this.entries.slice(this.cursor), ...this.entries.slice(0, this.cursor)].reverse()
    return entries.filter(entry => entry.tenantId === tenantId &&
      (!since || entry.timestamp >= since) && (!action || entry.tool === action)).slice(0, limit)
  }

  /** Every tenant's recent entries, newest first, for the MCP screen feed. */
  recentAll(limit: number): McpActivityEntry[] {
    const entries = [...this.entries.slice(this.cursor), ...this.entries.slice(0, this.cursor)].reverse()
    return entries.filter(entry => entry !== undefined).slice(0, Math.max(0, Math.min(limit, 100)))
  }
}
