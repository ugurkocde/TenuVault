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
import { pendingEvents, setAuditOutboxStore } from "../../src/portal/lib/audit/outbox"
import { projectEntry } from "../../src/portal/lib/audit/projection"
import { AuditStorageService } from "../../src/portal/lib/audit/storage"
import { AuditEventType, AuditResult, AuditSeverity, type AuditLogEntry } from "../../src/portal/lib/audit/types"
import { memoryStore } from "../helpers"

afterEach(() => { vi.unstubAllGlobals(); setAuditOutboxStore() })

const auditService = () => new AuditStorageService({ storageAccountName: "audittest", accessToken: "test-token" })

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
  it("passes through the stored MCP userAgent enum in projection so retries keep attribution", async () => {
    expect(projectEntry(entryWithMcpAgent()).context.userAgent).toBe("TenuVault Desktop (MCP)")
    const projected = await executionMetadata.run({ trigger: "mcp", correlationId: MCP_CORRELATION }, async () => projectEntry(entryWithMcpAgent()))
    expect(projected.context.userAgent).toBe("TenuVault Desktop (MCP)")
  })

  it("keeps the MCP label when a queued MCP event is retried outside the MCP execution", async () => {
    setAuditOutboxStore(memoryStore())
    vi.stubGlobal("fetch", vi.fn(async (_input, init) => new Response(null, { status: init?.method === "HEAD" ? 200 : 503 })))
    await executionMetadata.run({ trigger: "mcp", correlationId: MCP_CORRELATION }, async () => {
      await expect(auditService().writeLog(entryWithMcpAgent())).rejects.toThrow()
    })
    expect(pendingEvents("audittest")[0]?.context.userAgent).toBe("TenuVault Desktop (MCP)")

    const uploaded: string[] = []
    vi.stubGlobal("fetch", vi.fn(async (_input, init) => {
      if (init?.method === "PUT" && typeof init.body === "string") uploaded.push(init.body)
      return new Response(null, { status: 201 })
    }))
    expect(await auditService().retryPending()).toBe(0)
    expect(JSON.parse(uploaded[0] ?? "{}").entries[0].context.userAgent).toBe("TenuVault Desktop (MCP)")
  })

  it("downgrades a spoofed MCP label on a non-MCP write before it is queued", async () => {
    setAuditOutboxStore(memoryStore())
    vi.stubGlobal("fetch", vi.fn(async (_input, init) => new Response(null, { status: init?.method === "HEAD" ? 200 : 503 })))
    await expect(auditService().writeLog(entryWithMcpAgent())).rejects.toThrow()
    expect(pendingEvents("audittest")[0]?.context.userAgent).toBe("TenuVault Desktop")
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
