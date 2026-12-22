import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  writeOwnerOnly, mcpBackupPathForClientFile, mcpMergeJsonServerEntry, mcpMergeJsoncServerEntry,
  mcpReadJsonServerEntry, mcpReadJsoncServerEntry, mcpReadTomlServerEntry,
  mcpRemoveJsonServerEntry, mcpRemoveJsoncServerEntry, mcpRemoveTomlServerEntry,
  mcpUpsertTomlServerEntry, type McpClientServerEntry,
} from "../../src/main/mcp/client-safe-write"

const entry: McpClientServerEntry = { command: "/opt/TenuVault/tenuvault-mcp", args: ["--channel", "stable"] }

let dir = ""
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tv-mcp-write-")) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

function file(name: string, content?: string): string {
  const path = join(dir, name)
  if (content !== undefined) writeFileSync(path, content)
  return path
}

it("replaces a recovery export with a private file and leaves no previous key alongside it", () => {
  const path = file("recovery.txt", "old")
  writeOwnerOnly(path, Buffer.from("replacement"))
  expect(readFileSync(path, "utf8")).toBe("replacement")
  expect(existsSync(mcpBackupPathForClientFile(path))).toBe(false)
  if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600)
  else execFileSync("powershell.exe", ["-NoProfile", "-Command", `
    $acl = Get-Acl -LiteralPath $env:TEST_EXPORT
    $allowed = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18')
    if (!$acl.AreAccessRulesProtected) { throw 'Unexpected inheritance' }
    foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
      if ($rule.IdentityReference.Value -notin $allowed) { throw 'Unexpected file access' }
    }
  `], { env: { ...process.env, TEST_EXPORT: path } })
})

describe("strict JSON client files", () => {
  it("merges our server entry and keeps other servers", () => {
    const path = file("config.json", JSON.stringify({ mcpServers: { other: { command: "x", args: [] } }, keep: 1 }))
    const result = mcpMergeJsonServerEntry({ filePath: path, topLevelKey: "mcpServers", serverName: "tenuvault", entry })
    expect(result.ok).toBe(true)
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    expect(parsed.mcpServers.tenuvault).toEqual(entry)
    expect(parsed.mcpServers.other.command).toBe("x")
    expect(parsed.keep).toBe(1)
    expect(mcpReadJsonServerEntry(path, "mcpServers", "tenuvault").entry).toEqual(entry)
  })

  it("creates the file (and folders) when missing", () => {
    const path = join(dir, "deep", "config.json")
    expect(mcpMergeJsonServerEntry({ filePath: path, topLevelKey: "mcpServers", serverName: "tenuvault", entry }).ok).toBe(true)
    expect(mcpReadJsonServerEntry(path, "mcpServers", "tenuvault").entry).toEqual(entry)
  })

  it("removes only our entry", () => {
    const path = file("config.json", JSON.stringify({ mcpServers: { tenuvault: entry, other: { command: "x", args: [] } } }))
    expect(mcpRemoveJsonServerEntry({ filePath: path, topLevelKey: "mcpServers", serverName: "tenuvault" }).ok).toBe(true)
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    expect(parsed.mcpServers.tenuvault).toBeUndefined()
    expect(parsed.mcpServers.other.command).toBe("x")
  })

  it("never overwrites a file that fails to parse", () => {
    const broken = "{ not json"
    const path = file("config.json", broken)
    const result = mcpMergeJsonServerEntry({ filePath: path, topLevelKey: "mcpServers", serverName: "tenuvault", entry })
    expect(result).toMatchObject({ ok: false, reason: "unparseable", filePath: path })
    expect(readFileSync(path, "utf8")).toBe(broken)
    expect(existsSync(mcpBackupPathForClientFile(path))).toBe(false)
    expect(mcpRemoveJsonServerEntry({ filePath: path, topLevelKey: "mcpServers", serverName: "tenuvault" }))
      .toMatchObject({ ok: false, reason: "unparseable" })
    expect(readFileSync(path, "utf8")).toBe(broken)
    expect(mcpReadJsonServerEntry(path, "mcpServers", "tenuvault")).toEqual({ exists: true, parseOk: false, entry: null })
  })

  it("writes one rolling owner-only .tenuvault.bak before replacing", () => {
    const original = JSON.stringify({ mcpServers: { other: { command: "secret-bearer", args: [] } } })
    const path = file("config.json", original)
    const first = mcpMergeJsonServerEntry({ filePath: path, topLevelKey: "mcpServers", serverName: "tenuvault", entry })
    expect(first).toMatchObject({ ok: true, backupPath: mcpBackupPathForClientFile(path) })
    expect(readFileSync(mcpBackupPathForClientFile(path), "utf8")).toBe(original)
    if (process.platform !== "win32") {
      expect(statSync(mcpBackupPathForClientFile(path)).mode & 0o777).toBe(0o600)
    }
    const afterFirst = readFileSync(path, "utf8")
    mcpRemoveJsonServerEntry({ filePath: path, topLevelKey: "mcpServers", serverName: "tenuvault" })
    // Rolling: the single backup now holds the state before the second write.
    expect(readFileSync(mcpBackupPathForClientFile(path), "utf8")).toBe(afterFirst)
  })
})

describe("JSONC client files (VS Code)", () => {
  const jsonc = `{
  // my servers
  "servers": {
    "other": { "command": "x", "args": [] } // keep me
  }
}
`
  it("merges under servers and preserves comments", () => {
    const path = file("mcp.json", jsonc)
    expect(mcpMergeJsoncServerEntry({ filePath: path, topLevelKey: "servers", serverName: "tenuvault", entry }).ok).toBe(true)
    const text = readFileSync(path, "utf8")
    expect(text).toContain("// my servers")
    expect(text).toContain("// keep me")
    expect(mcpReadJsoncServerEntry(path, "servers", "tenuvault").entry).toEqual(entry)
    expect(mcpReadJsoncServerEntry(path, "servers", "other").entry?.command).toBe("x")
  })

  it("removes our entry and preserves comments", () => {
    const path = file("mcp.json", jsonc)
    mcpMergeJsoncServerEntry({ filePath: path, topLevelKey: "servers", serverName: "tenuvault", entry })
    expect(mcpRemoveJsoncServerEntry({ filePath: path, topLevelKey: "servers", serverName: "tenuvault" }).ok).toBe(true)
    const text = readFileSync(path, "utf8")
    expect(text).toContain("// my servers")
    expect(mcpReadJsoncServerEntry(path, "servers", "tenuvault").entry).toBeNull()
  })

  it("never overwrites unparseable JSONC", () => {
    const broken = '{ "servers": { '
    const path = file("mcp.json", broken)
    expect(mcpMergeJsoncServerEntry({ filePath: path, topLevelKey: "servers", serverName: "tenuvault", entry }))
      .toMatchObject({ ok: false, reason: "unparseable" })
    expect(readFileSync(path, "utf8")).toBe(broken)
  })
})

describe("TOML client files (Codex)", () => {
  const toml = `# codex settings
model = "gpt-5"

[mcp_servers.other]
command = "other-bin" # keep this comment
args = []

[features]
# unrelated table
fast = true
`
  it("appends a new table and preserves comments and other tables", () => {
    const path = file("config.toml", toml)
    expect(mcpUpsertTomlServerEntry({ filePath: path, serverName: "tenuvault", entry }).ok).toBe(true)
    const text = readFileSync(path, "utf8")
    expect(text).toContain("# codex settings")
    expect(text).toContain("# keep this comment")
    expect(text).toContain("[features]")
    expect(text).toContain("[mcp_servers.tenuvault]")
    expect(mcpReadTomlServerEntry(path, "tenuvault").entry).toEqual(entry)
    expect(mcpReadTomlServerEntry(path, "other").entry?.command).toBe("other-bin")
  })

  it("updates command and args in place, keeping sibling keys and comments", () => {
    const withStale = `${toml}
[mcp_servers.tenuvault]
# hand-written note
command = "/old/place/tenuvault-mcp"
args = ["--channel", "stable"]
startup_timeout_sec = 20
`
    const path = file("config.toml", withStale)
    expect(mcpUpsertTomlServerEntry({ filePath: path, serverName: "tenuvault", entry }).ok).toBe(true)
    const text = readFileSync(path, "utf8")
    expect(text).toContain("# hand-written note")
    expect(text).toContain("startup_timeout_sec = 20")
    expect(text).not.toContain("/old/place")
    expect(mcpReadTomlServerEntry(path, "tenuvault").entry).toEqual(entry)
  })

  it("removes only our table", () => {
    const path = file("config.toml", toml)
    mcpUpsertTomlServerEntry({ filePath: path, serverName: "tenuvault", entry })
    expect(mcpRemoveTomlServerEntry({ filePath: path, serverName: "tenuvault" }).ok).toBe(true)
    const text = readFileSync(path, "utf8")
    expect(text).not.toContain("[mcp_servers.tenuvault]")
    expect(text).toContain("[mcp_servers.other]")
    expect(text).toContain("# codex settings")
    expect(mcpReadTomlServerEntry(path, "tenuvault").entry).toBeNull()
  })

  it("round-trips Windows paths with backslashes and spaces", () => {
    const winEntry: McpClientServerEntry = { command: "C:\\Program Files\\TenuVault\\tenuvault-mcp.exe", args: ["--channel", "lab"] }
    const path = file("config.toml", toml)
    expect(mcpUpsertTomlServerEntry({ filePath: path, serverName: "tenuvault-lab", entry: winEntry }).ok).toBe(true)
    expect(mcpReadTomlServerEntry(path, "tenuvault-lab").entry).toEqual(winEntry)
  })

  it("never overwrites TOML it cannot edit safely (duplicate table)", () => {
    const broken = `${toml}
[mcp_servers.tenuvault]
command = "a"

[mcp_servers.tenuvault]
command = "b"
`
    const path = file("config.toml", broken)
    expect(mcpUpsertTomlServerEntry({ filePath: path, serverName: "tenuvault", entry }))
      .toMatchObject({ ok: false, reason: "unparseable" })
    expect(readFileSync(path, "utf8")).toBe(broken)
    expect(mcpReadTomlServerEntry(path, "tenuvault").parseOk).toBe(false)
  })

  it("never overwrites TOML with a malformed table header", () => {
    const broken = `${toml}\n[mcp_servers.tenuvault\ncommand = "a"\n`
    const path = file("config.toml", broken)
    expect(mcpUpsertTomlServerEntry({ filePath: path, serverName: "tenuvault", entry }))
      .toMatchObject({ ok: false, reason: "unparseable" })
    expect(readFileSync(path, "utf8")).toBe(broken)
  })
})

describe("client config edit boundaries", () => {
  it.each([
    '{"mcpServers":null}', '{"mcpServers":[]}', '{"mcpServers":{},"mcpServers":{}}',
    '{"mcpServers":{"tenuvault":{"url":"https://example.com"}}}',
    '{"mcpServers":{"tenuvault":{"command":"unrelated"}}}',
    '{"mcpServers":{"tenuvault":{"command":"tenuvault-mcp","args":"wrong"}}}',
    '{"mcpServers":{"tenuvault":{"command":"tenuvault-mcp"},"tenuvault":{"command":"other"}}}',
  ])("leaves ambiguous or conflicting JSON unchanged (%s)", text => {
    const filePath = file("config.json", text)
    const input = { filePath, serverName: "tenuvault", topLevelKey: "mcpServers" }
    expect(mcpMergeJsonServerEntry({ ...input, entry }).ok).toBe(false)
    expect(mcpRemoveJsonServerEntry(input).ok).toBe(false)
    expect(readFileSync(filePath, "utf8")).toBe(text)
    expect(existsSync(mcpBackupPathForClientFile(filePath))).toBe(false)
  })

  it.each([
    "bad = unquoted", 'bad = """unterminated', 'mcp_servers = { tenuvault = { command = "manual" } }',
    '[mcp_servers]\ntenuvault.command = "manual"', '[mcp_servers.tenuvault]\ncommand = "different"',
    '[mcp_servers.tenuvault]\ncommand = "tenuvault-mcp"\nargs = [1]',
    '[mcp_servers.tenuvault]\ncommand = "tenuvault-mcp"\nargs = []\nargs = []',
  ])("never rewrites malformed or unsupported TOML (%s)", text => {
    const filePath = file("config.toml", text)
    expect(mcpUpsertTomlServerEntry({ filePath, serverName: "tenuvault", entry }).ok).toBe(false)
    expect(mcpRemoveTomlServerEntry({ filePath, serverName: "tenuvault" }).ok).toBe(false)
    expect(readFileSync(filePath, "utf8")).toBe(text)
    expect(existsSync(mcpBackupPathForClientFile(filePath))).toBe(false)
  })

  it("preserves UTF-8 BOM, JSONC comments, exact integer literals and sibling secrets on uninstall", () => {
    const text = '\uFEFF{"servers": {\r\n  "other":{"secret":"keep","id":9007199254740993}, // keep me, too\r\n  "tenuvault":{"command":"tenuvault-mcp"}\r\n}}\r\n'
    const filePath = file("mcp.json", text)
    expect(mcpRemoveJsoncServerEntry({ filePath, topLevelKey: "servers", serverName: "tenuvault" }).ok).toBe(true)
    const next = readFileSync(filePath, "utf8")
    expect(next).toBe(text.replace('}, //', '} //').replace('"tenuvault":{"command":"tenuvault-mcp"}', ""))
    expect(readFileSync(mcpBackupPathForClientFile(filePath), "utf8")).toBe(text)
    if (process.platform !== "win32") expect(statSync(filePath).mode & 0o777).toBe(0o600)
  })

  it("preserves a multiline TOML string that looks like a table, comments and quoted table names", () => {
    const original = 'notes = """\n[mcp_servers.tenuvault]\nlooks like a table\n"""\n[mcp_servers."other"]\ncommand = "keep" # keep me\n'
    const filePath = file("config.toml", original)
    expect(mcpUpsertTomlServerEntry({ filePath, serverName: "tenuvault", entry }).ok).toBe(true)
    expect(readFileSync(filePath, "utf8").startsWith(original)).toBe(true)
    expect(mcpRemoveTomlServerEntry({ filePath, serverName: "tenuvault" }).ok).toBe(true)
    expect(readFileSync(filePath, "utf8").trim()).toBe(original.trim())
  })
})
