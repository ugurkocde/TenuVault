import { createHash, randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import { INTUNE_TYPES } from "../src/shared/intune/registry"
import { classification, indexEntry, projectSnapshot } from "../src/main/managed-backup/projection"
import { historyBroker, manifestView } from "../src/main/managed-backup/broker"
import { effectiveRights, WORKLOADS } from "../src/shared/managed-access"
import { containsRedaction } from "../src/main/features/change-sets/model"
import { containsRedaction as mcp } from "../src/main/mcp/redactor"
import { SERVICE_REDACTED } from "../src/shared/redaction"
import { publicAddress } from "../src/main/managed-backup/webhook"
import { readIndexShard } from "../src/shared/large-backup"

const key = randomBytes(32)
const secret = "never-disclose-me"
const encoded = Buffer.from("<dict><key>secret</key><string>" + secret + "</string></dict>").toString("base64")
const payload = JSON.stringify({ nested: { password: secret } })
const credentials = {
  settings: [{ appConfigKeyValue: secret }], encodedSettingXml: encoded, payloadJson: payload,
  customSettings: [{ value: payload }], installCommandLine: secret, uninstallCommandLine: secret,
  proxyUrl: "https://admin:" + secret + "@example.org", opaque: secret, scriptContent: encoded,
  omaSettings: [{ value: secret }], certificate: secret, authorization: secret, token: secret,
  nested: { value: payload, proxy: secret, password: secret, url: secret, clientSecret: secret },
}
it.each(INTUNE_TYPES.map(type => type.folder))("classifies and protects %s", folder => {
  expect(classification.has(folder)).toBe(true)
  const result = projectSnapshot(folder, { id: "one", displayName: "Public name", ...credentials }, key)
  expect(result).toMatchObject({ id: "one", displayName: "Public name", installCommandLine: SERVICE_REDACTED })
  expect(JSON.stringify(result)).not.toContain(secret)
  expect(JSON.stringify(result)).not.toContain(encoded)
})

it("protects group snapshots, audit events, relationship shards and their references", () => {
  for (const [folder, data] of [
    ["assigned-groups.json", { groups: { one: { id: "one", membershipRule: secret, ...credentials } } }],
    ["AuditEvents", { window: { from: "2025", to: "2026", count: 1 }, value: [{ id: "one", modifiedProperties: [{ newValue: secret }], ...credentials }] }],
    ["Groups", [{ id: "one", ...credentials }]],
    ["Groups", { members: { format: "sorted-object-shards-v1", hash: secret, count: 1, complete: true, shards: 1 } }],
  ] as const) {
    const result = JSON.stringify(projectSnapshot(folder, data, key, true))
    expect(result).not.toContain(secret)
    expect(result).not.toContain(encoded)
    expect(result).not.toBe("{}")
  }
})

it("keeps comparable opaque fingerprints without exposing hashes or exact sizes", () => {
  const sha256 = "e".repeat(64), hash = "A".repeat(22), size = 123456
  const item = { file: "one.json", hash, hashWithMaskedSecrets: hash, sha256, size, payload }
  const record = { Items: { "Apps/one": item }, LargeIndexHashes: { "_index/Groups/000000.json": sha256 },
    LargeSizes: { Groups: size }, AssignedGroups: { file: "assigned-groups.json", count: 1, sha256 },
    AuditArchive: { from: "2025", to: "2026", count: 1, sha256 }, Outcomes: [{ Folder: "Apps", size, payload }] }
  const rights = effectiveRights([{ sid: "1", role: "viewer", workloads: WORKLOADS }, { sid: "1", role: "auditor", workloads: WORKLOADS }], ["1"])
  const projected = manifestView(record, rights, key)
  for (const value of [sha256, hash, String(size), secret]) expect(projected.toString()).not.toContain(value)
  expect(manifestView(record, rights, key)).toEqual(projected)
  expect(manifestView(record, rights, randomBytes(32))).not.toEqual(projected)
  const row = indexEntry({ ...item, id: "one" }, key)
  expect(readIndexShard([row], 1)[0]?.hash).toBe(JSON.parse(projected.toString()).Items["Apps/one"].hash)
  expect(row.sha256).not.toBe(sha256)
  expect(row.hashWithMaskedSecrets).toBe(row.hash)
})

it("hashes only the returned bytes and omits the original length from listings", async () => {
  const tenant = "tenant", folder = "backup-2026-01-01-010000", container = "intune-backups"
  const name = folder + "/Apps/one.json"
  const body = JSON.stringify({ id: "one", ...credentials })
  const sha256 = createHash("sha256").update(body).digest("hex")
  const broker = historyBroker(tenant, "example", async url => String(url).includes("?") ?
    new Response("<EnumerationResults><Blob><Name>" + name + "</Name><Content-Length>" + body.length + "</Content-Length></Blob></EnumerationResults>") :
    String(url).endsWith("metadata.json") ? Response.json({ TenantId: tenant, BackupFolder: folder, Items: { "Apps/one": { file: "one.json", sha256 } } }) :
      new Response(body), async () => "", key)
  const rights = effectiveRights([{ sid: "1", role: "viewer", workloads: WORKLOADS }], ["1"])
  const page = await broker({ operation: "get", container, name }, rights, "1")
  if (!("data" in page)) throw new Error("Missing file")
  expect(page.digest).toBe(createHash("sha256").update(Buffer.from(page.data, "base64")).digest("hex"))
  expect(page.digest).not.toBe(sha256)
  const list = await broker({ operation: "list", container }, rights, "1")
  expect(list).toMatchObject({ entries: [{ name }] })
  expect(JSON.stringify(list)).not.toContain('"size"')
})

it.each([SERVICE_REDACTED, "[redacted by MCP policy]", "[redacted]", "[redacted by TenuVault]"])("blocks writing or comparing %s", marker => {
  for (const check of [containsRedaction, mcp]) expect(check([{ value: marker }])).toBe(true)
})

it("only accepts public unicast addresses, including after resolving DNS", () => {
  for (const value of ["::", "::1", "::ffff:7f00:1", "fe80::1", "fc00::1", "ff02::1", "2001:db8::1", "2002:7f00:1::",
    "64:ff9b::a00:1", "127.1.1.1", "10.1.2.3", "172.20.1.1", "192.168.0.1", "169.254.169.254", "168.63.129.16",
    "100.100.100.200", "198.18.1.1", "203.0.113.1", "224.1.2.3", "255.255.255.255"]) expect(publicAddress(value), value).toBe(false)
  expect(publicAddress("1.1.1.1")).toBe(true)
  expect(publicAddress("2606:4700:4700::1111")).toBe(true)
})

it("preserves channel drafts on error and resets them only on a successful save", () => {
  const source = readFileSync("src/renderer/components/ServiceChannels.tsx", "utf8")
  expect(source.indexOf("setRows([])")).toBeGreaterThan(source.indexOf("await bridge.backups.saveChannels"))
  expect(source.indexOf("setRows([])")).toBeLessThan(source.indexOf("catch (e)"))
})

it("enables a saved roles database with a reset and limits client stalls independently of worker time", () => {
  const installer = readFileSync("native/managed-backup/Install-TenuVaultService.ps1", "utf8")
  expect(installer).toContain("$administrator '' ([bool]$savedRoles)")
  const host = readFileSync("native/managed-backup/Service.cs", "utf8")
  expect(host).toMatch(/timeout.Change\(Timeout.Infinite,[\s\S]*response = Read\(workerResponses[\s\S]*arm\(\);\s*pipe.Write\(bytes,[\s\S]*arm\(\);[\s\S]*input.ReadByte\(\)/)
})

it("retains only the format of recognized encoded settings and hides malformed values", () => {
  expect(projectSnapshot("AppConfigurationPolicies", { encodedSettingXml: encoded, payloadJson: payload, settings: [{ appConfigKeyValue: "???" }] }, key))
    .toEqual({ encodedSettingXml: { format: "xml", content: SERVICE_REDACTED }, payloadJson: { format: "json", content: SERVICE_REDACTED },
      settings: [{ appConfigKeyValue: SERVICE_REDACTED }] })
})

it("hides nested presentation names without hiding the policy name", () => {
  const snapshot = { name: "Policy", settings: [{ presentationValues: [{ values: [{ name: secret }] }] }] }
  expect(projectSnapshot("GroupPolicyConfigurations", snapshot, key)).toEqual({
    name: "Policy", settings: [{ presentationValues: [{ values: [{ name: SERVICE_REDACTED }] }] }],
  })
})

it("waits for the previous connection to release its timer and probes busy before idle eviction", () => {
  const host = readFileSync("native/managed-backup/Service.cs", "utf8")
  expect(host).not.toContain("WaitForPipeDrain")
  expect(host.match(/pipe\.Disconnect\(\)/g)).toHaveLength(1)
  expect(host).toMatch(/lock \(connectionLock\)\s*\{\s*if \(generation != connection \|\| !stall.IsRunning[\s\S]*CancelIoEx\(pipe.SafePipeHandle, IntPtr.Zero\)/)
  expect(host).toContain("timeout.Change(2500, 100)")
  expect(host).toMatch(/pipe.WaitForConnection\(\);\s*acceptFailures = 0;[\s\S]*listener accept failed repeatedly[\s\S]*Environment.Exit\(1\)[\s\S]*var request = Read/)
  expect(host).toMatch(/finally\s*\{\s*lock \(connectionLock\)\s*\{\s*\+\+generation;\s*try \{ pipe.Disconnect/)
  const smoke = readFileSync("scripts/managed-service-smoke.ps1", "utf8")
  expect(smoke).toMatch(/--no-wait[\s\S]*LASTEXITCODE -ne 5[\s\S]*half frame[\s\S]*close mid-reply[\s\S]*elapsedMs[\s\S]*Incomplete large activity reply/)
})
