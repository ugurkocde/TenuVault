import { afterEach, describe, expect, it, vi } from "vitest"

const SPOOFED_CORRELATION = "11111111-2222-4333-8444-555555555555"
const MCP_CORRELATION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"

vi.mock("next/headers", () => ({
  headers: async () => new Headers({
    "user-agent": "TenuVault Desktop (MCP)",
    "x-correlation-id": SPOOFED_CORRELATION,
    "x-real-ip": "local",
  }),
}))

import { executionMetadata } from "../../src/main/api/execution-metadata"
import { createAuditLogger } from "../../src/portal/lib/audit/logger"
import { setAuditOutboxStore } from "../../src/portal/lib/audit/outbox"
import { projectEntry } from "../../src/portal/lib/audit/projection"
import { AuditEventType, AuditResult, AuditSeverity, type AuditLogEntry } from "../../src/portal/lib/audit/types"
import { memoryStore } from "../helpers"

afterEach(() => { setAuditOutboxStore() })

function entryWithMcpAgent(): AuditLogEntry {
  return {
    id: "entry-1", timestamp: new Date().toISOString(),
    eventType: AuditEventType.BACKUP_DOWNLOADED, severity: AuditSeverity.INFO, result: AuditResult.SUCCESS,
    user: { id: "admin", email: "admin@example.test", name: "Admin" },
    action: "Download backup", resource: { type: "backup", id: "backup-2026-11-15-120000", name: "Download backup" },
    context: { ipAddress: "unknown", userAgent: "TenuVault Desktop (MCP)", correlationId: SPOOFED_CORRELATION },
  }
}

describe("MCP audit attribution gating", () => {
  it("downgrades a spoofed MCP userAgent outside an MCP execution in projection", async () => {
    expect(projectEntry(entryWithMcpAgent()).context.userAgent).toBe("TenuVault Desktop")
    const projected = await executionMetadata.run({ trigger: "mcp", correlationId: MCP_CORRELATION }, async () => projectEntry(entryWithMcpAgent()))
    expect(projected.context.userAgent).toBe("TenuVault Desktop (MCP)")
  })

  it("ignores spoofed MCP headers in the logger outside an MCP execution", async () => {
    setAuditOutboxStore(memoryStore())
    const logger = await createAuditLogger("audittest", "", { id: "admin", email: "admin@example.test", name: "Admin" })
    const input = {
      eventType: AuditEventType.BACKUP_DOWNLOADED, action: "Download backup",
      resource: { type: "backup" as const, id: "backup-2026-11-15-120000", name: "Download backup" },
    }
    const spoofed = await logger.queue(input)
    expect(spoofed.context.userAgent).toBe("TenuVault Desktop")
    expect(spoofed.context.correlationId).not.toBe(SPOOFED_CORRELATION)

    const genuine = await executionMetadata.run({ trigger: "mcp", correlationId: MCP_CORRELATION }, () => logger.queue(input))
    expect(genuine.context.userAgent).toBe("TenuVault Desktop (MCP)")
    expect(genuine.context.correlationId).toBe(MCP_CORRELATION)
  })
})
