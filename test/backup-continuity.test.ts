import { readFileSync } from "node:fs"
import JSZip from "jszip"
import { describe, expect, it } from "vitest"

const load = async () => (await import("../scripts/backup-continuity.mjs" as string)) as {
  verifyHistory: (app: { evaluate: (expression: string) => Promise<unknown> }, run: unknown) => Promise<void>
}

const tenantId = "11111111-1111-1111-1111-111111111111"
const id = "backup-2026-11-02-020000"
const jobId = "synthetic-run"
const metadata = { RunId: jobId, TenantId: tenantId, Status: "Success", Scope: { Included: [] }, FormatVersion: 1 }

function fixture() {
  const history = { backups: [{ id, status: "Success" }], warnings: [] as string[] }
  const run = { request: { tenantId }, backups: [{ id, jobId }] }
  const files = new JSZip()
  files.file("metadata.json", JSON.stringify(metadata))
  files.file("tenuvault-manifest.json", JSON.stringify({ version: 1, sourceTenantId: tenantId, backupId: id }))
  const app = {
    problem: null as string | null,
    async evaluate(expression: string) {
      if (expression.includes("inventoryProblem")) return this.problem
      if (expression.includes("/list-backups")) return [200, Buffer.from(JSON.stringify(history))]
      if (expression.includes("/download-backup")) return [200, await files.generateAsync({ type: "nodebuffer" })]
      throw new Error("Unexpected request")
    },
  }
  return { app, run, history, files }
}

describe("installed backup verification", () => {
  it("compares downloaded content across starts even when the ZIP is valid and the history looks healthy", async () => {
    const { verifyHistory } = await load()
    const { app, run, files } = fixture()
    await verifyHistory(app, run)
    await verifyHistory(app, run)
    files.file("metadata.json", JSON.stringify({ ...metadata, FormatVersion: 2 }))
    await expect(verifyHistory(app, run)).rejects.toThrow(/Downloaded metadata changed/)
  })

  it("fails for the Settings warning, a History warning or a silently missing backup", async () => {
    const { verifyHistory } = await load()
    const { app, run, history } = fixture()
    app.problem = "Different recovery key or damaged file"
    await expect(verifyHistory(app, run)).rejects.toThrow(/unreadable files/)
    app.problem = null
    history.warnings.push("Unreadable backup")
    await expect(verifyHistory(app, run)).rejects.toThrow(/reported damage/)
    history.warnings.length = 0
    history.backups.length = 0
    await expect(verifyHistory(app, run)).rejects.toThrow(/Backup History changed/)
  })

  it("requires both signed platforms before publishing, including when automatic nightlies skip checks", () => {
    const release = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8")
    const gate = release.slice(release.indexOf("\n  backup-continuity:\n"), release.indexOf("\n  publish:\n"))
    expect(gate).toContain("os: windows-latest")
    expect(gate).toContain("os: macos-latest")
    expect(gate).toContain("if: ${{ !cancelled() && needs.package.result == 'success' }}")
    expect(gate).toContain("run: node .github/scripts/backup-continuity.mjs")
    expect(gate).not.toContain("continue-on-error")
    const publish = release.slice(release.indexOf("\n  publish:\n"), release.indexOf("\n  store:\n"))
    expect(publish).toContain("needs: [meta, checks, package, backup-continuity]")
    expect(publish).toContain("&& needs.backup-continuity.result == 'success'")
  })
})
