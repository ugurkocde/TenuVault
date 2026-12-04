import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { backupArchiveRisk } from "../src/shared/backup-storage-tier"

const pwsh = ["/usr/local/bin/pwsh", "/opt/homebrew/bin/pwsh", "/usr/bin/pwsh", ...(process.env.HOME ? [join(process.env.HOME, ".local/bin/pwsh")] : [])].find(candidate => existsSync(candidate))
const lifecycle = (target: string, prefixMatch?: string[], enabled = true, blobTypes = ["blockBlob"]) => ({
  rules: [{
    enabled,
    definition: {
      actions: { [target]: { tierToArchive: { daysAfterCreationGreaterThan: 30 } } },
      filters: { prefixMatch, blobTypes },
    },
  }],
})

const cases = [
  { title: "Hot default", tier: "Hot", policy: null, risk: false },
  { title: "Cool default", tier: "Cool", policy: null, risk: false },
  { title: "Cold default", tier: "Cold", policy: null, risk: false },
  { title: "Archive default", tier: "Archive", policy: null, risk: true },
  { title: "archive everywhere", tier: "Hot", policy: lifecycle("baseBlob"), risk: true },
  { title: "archive snapshots under the ordinary container", tier: "Hot", policy: lifecycle("snapshot", ["intune-backups/backup-"]), risk: true },
  { title: "archive previous versions in the large container", tier: "Hot", policy: lifecycle("version", ["intune-backups-large/"]), risk: true },
  { title: "archive a prefix of both containers", tier: "Hot", policy: lifecycle("baseBlob", ["intune-backup"]), risk: true },
  { title: "unrelated container", tier: "Hot", policy: lifecycle("baseBlob", ["intune-backups-old/"]), risk: false },
  { title: "wrong case", tier: "Hot", policy: lifecycle("version", ["INTUNE-backups/"]), risk: false },
  { title: "disabled rule", tier: "Hot", policy: lifecycle("version", undefined, false), risk: false },
  { title: "append blobs only", tier: "Hot", policy: lifecycle("baseBlob", [], true, ["appendBlob"]), risk: false },
]

describe("backup archive tier checks", () => {
  it.each(cases)("$title", ({ tier, policy, risk }) => expect(backupArchiveRisk(tier, policy)).toBe(risk))

  it.runIf(Boolean(pwsh))("matches both standalone PowerShell setup scripts", () => {
    const directory = mkdtempSync(join(tmpdir(), "archive-policy-"))
    try {
      const fixture = join(directory, "cases.json")
      writeFileSync(fixture, JSON.stringify(cases))
      const script = fileURLToPath(new URL("./fixtures/cloud-backup/archive-policy.ps1", import.meta.url))
      const result = JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-File", script, "-CasesPath", fixture], { encoding: "utf8" }))
      const expected = cases.map(test => test.risk)
      expect(result).toEqual([...expected, ...expected])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
