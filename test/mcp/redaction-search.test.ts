import { describe, expect, it, vi } from "vitest"
import { McpActivity } from "../../src/main/mcp/activity"
import type { BackupItem } from "../../src/main/mcp/backup-reader"
import { PolicySearchService } from "../../src/main/mcp/policy-search"
import { cappedRawJson, MAX_RAW_JSON_BYTES, redactMcpPayload, REDACTED } from "../../src/main/mcp/redactor"

describe("MCP payload redaction", () => {
  it("recursively redacts scripts, OMA-URI secrets, certificate blobs, credentials and bearer strings", () => {
    const secret = "sensitive-fixture"
    const redacted = redactMcpPayload({
      scriptContent: secret, detectionScriptContent: secret, remediationScriptContent: secret, customComplianceScript: secret,
      detectionScript: secret, remediationScript: secret, script: secret, scriptContentBase64: secret,
      shellCommand: secret, PowerShellPayload: secret,
      omaSettings: [
        { omaUri: "./Vendor/Example", isEncrypted: true, value: secret, base64Value: secret },
        { omaUri: "./Vendor/Password", value: secret },
        { omaUri: "./Vendor/PlainSetting", value: "kept" },
      ],
      omaUriSecretValue: secret,
      certificates: [
        { certFileName: "name.pfx", data: secret, certificate: secret, pfx: secret, privateKey: secret, trustedRootCertificate: secret },
        { info: "-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----" },
      ],
      wifi: { preSharedKey: secret, psk: secret, wifiPassword: secret },
      vpn: { password: secret, clientSecret: secret, sharedSecret: secret, secretValue: secret, backupKey: secret },
      settings: [
        { settingDefinitionId: "wifi_presharedkey", simpleSettingValue: { value: secret } },
        { value: secret, "@odata.type": "#microsoft.graph.deviceManagementConfigurationSecretSettingValue" },
      ],
      text: "Passed Bearer mock-token-value",
      jwt: "eyJhbGciOi.test.signature",
      passwordMinimumLength: 12,
    })
    expect(JSON.stringify(redacted)).not.toContain(secret)
    expect(redacted).toMatchObject({
      script: REDACTED, shellCommand: REDACTED, text: REDACTED, jwt: REDACTED,
      omaSettings: [{ isEncrypted: true, value: REDACTED, base64Value: REDACTED }, { value: REDACTED }, { value: "kept" }],
      certificates: [{ data: REDACTED, privateKey: REDACTED }, { info: REDACTED }],
      settings: [{ simpleSettingValue: REDACTED }, { value: REDACTED }], passwordMinimumLength: 12,
    })
  })

  it("uses the serialized UTF-8 byte limit and explicitly marks an omitted payload", () => {
    const small = cappedRawJson({ value: "✓".repeat(20_000), password: "discard" })
    expect(small.truncated).toBe(false)
    expect(Buffer.byteLength(JSON.stringify(small.rawJson))).toBeLessThanOrEqual(MAX_RAW_JSON_BYTES)
    expect(cappedRawJson({ value: "✓".repeat(22_000) })).toEqual({ truncated: true })
  })
})

it("scans inventory without payload reads and limits optional content scans to 200 blobs", async () => {
  const snapshot = vi.fn(async () => ({
    detectionScriptContent: "secret marker",
    visibleSetting: "ordinary setting",
    nested: { preSharedKey: "secret marker" },
  }))
  const backup = {
    backupId: "backup-2026-10-01-120000",
    snapshot,
    async *items() {
      for (let index = 0; index < 205; index++) yield {
        folder: "DeviceConfigurations", itemId: `test-${index}`, fingerprint: "hash",
        displayName: "Example policy", path: "fixture.json",
      } satisfies BackupItem
    },
  }
  const service = new PolicySearchService()
  const byId = await service.search(backup, { query: "test-204", limit: 25 })
  expect(byId.matches).toMatchObject([{ itemId: "test-204", matchSource: "itemId" }])
  expect(snapshot).not.toHaveBeenCalled()
  const secret = await service.search(backup, { query: "secret marker", searchSettingValues: true, limit: 25 })
  expect(secret).toEqual({ matches: [], scannedPayloads: 200, truncated: true, unreadablePayloads: 0 })
  expect(snapshot).toHaveBeenCalledTimes(200)
  const ordinary = await service.search(backup, { query: "ordinary", searchSettingValues: true, limit: 1 })
  expect(ordinary).toMatchObject({ matches: [{ matchSource: "settingValue", snippet: "ordinary setting" }], truncated: true })
})

it("retains the last 100 activity entries and returns tenant-scoped plain text", () => {
  const activity = new McpActivity()
  for (let index = 0; index < 101; index++) activity.record({
    id: String(index), tenantId: "tenant-a", clientName: "Test\u0000\u202e client" + "x".repeat(190),
    tool: "search_policies", status: "completed", summary: "Complete\n",
  })
  const recent = activity.recent("tenant-a", 100)
  expect(recent).toHaveLength(100)
  expect(recent[0]).toMatchObject({ id: "100", clientNameUnverified: true, summary: "Complete" })
  expect(recent[0]?.clientName).toMatch(/^Test clientx+$/)
  expect(recent[0]?.clientName).toHaveLength(100)
  expect(recent.at(-1)?.id).toBe("1")
  expect(activity.recent("tenant-b", 100)).toEqual([])
})
