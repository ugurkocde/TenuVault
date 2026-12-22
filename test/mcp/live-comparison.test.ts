import { expect, it, vi } from "vitest"
import { delegatedToken, McpBackupReader } from "../../src/main/mcp/backup-reader"
import { compareWithLive } from "../../src/main/mcp/live-comparison"

vi.mock(import("../../src/main/mcp/backup-reader"), async importOriginal => ({
  ...await importOriginal(),
  delegatedToken: vi.fn(),
}))

it("requests Graph read consent for a legacy compliance policy", async () => {
  const claims = Buffer.from(JSON.stringify({ scp: "User.Read" })).toString("base64url")
  vi.mocked(delegatedToken).mockResolvedValue(`header.${claims}.signature`)
  const context = {
    tenantId: "tenant", appId: "app", clientSecret: "secret", storageAccountName: "backupstorage",
    signal: new AbortController().signal,
  }
  const backupId = "backup-2026-10-02-120000"
  const folder = "DeviceCompliancePolicies"
  const itemId = "12345678-1234-1234-1234-123456789abc"
  const backup = McpBackupReader.fromOwnership(backupId, { ok: true, owned: true, metadata: {} }, vi.fn())
  const result = await compareWithLive(context, backup, [{
    folder, itemId, path: `${backupId}/${folder}/${itemId}.json`,
    displayName: "Compliance policy", fingerprint: "a".repeat(64),
  }])

  expect(result.items).toMatchObject([{
    folder, itemId, requiresUserAction: "consent_scopes",
    missingScopes: ["DeviceManagementConfiguration.Read.All"],
  }])
})
