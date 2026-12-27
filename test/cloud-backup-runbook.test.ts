import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { AuditStorageService } from "../src/portal/lib/audit/storage"
import { auditExportJSON } from "../src/portal/lib/audit/export"
import { createHash } from "node:crypto"
import { fixture, scriptedGraph, type GraphRoute } from "./helpers/backup-fixture"
import listPages from "./fixtures/cloud-backup/list-pages.json"
import expandedAssignments from "./fixtures/cloud-backup/expanded-assignments.json"
import roleDetails from "./fixtures/cloud-backup/role-details.json"
import { compareObjects } from "../src/portal/app/api/detect-drifts/route"
import { moduleForFolder } from "../src/shared/services/modules"
import { INTUNE_TYPES, typeForFolder } from "../src/shared/intune/registry"
import { listSnapshot } from "../src/shared/intune/read"
import { compareBackups } from "../src/shared/intune/backup-changes"
import { comparisonCoverage } from "../src/shared/intune/backup-read-coverage"
import { comparableSnapshot } from "../src/shared/intune/compare"
import { snapshotHash } from "../src/portal/lib/policies/backup-manifest"
import { COMPLIANCE_SETTING_KEYS, COMPLIANCE_SETTINGS_ID } from "../src/shared/intune/compliance-settings"
import { manifestCoverage, skipReason, WINDOWS_365_CLOUD_PERMISSION } from "../src/shared/backup-outcomes"
import { PLAIN_CLOUD_RUNBOOK, cloudCopyStatusBlobName, cloudRunbookNeedsUpgrade, cloudStatusBlobName, parseCloudSetup, parseCloudStatus, parseSecondaryCopy } from "../src/shared/cloud-backup"
import { cloudOutcomeEvent, parseCloudOutcome } from "../src/shared/notifications/cloud-outcome"
import { resolveBackupOwnership } from "../src/shared/backup-ownership"
import { BACKUP_OWNER_FILE } from "../src/shared/constants"
import { OTHER_TENANT_BACKUP, readOwnedBackup } from "../src/portal/lib/policies/backup-owner"

const pwsh = ["/usr/local/bin/pwsh", "/opt/homebrew/bin/pwsh", "/usr/bin/pwsh", ...(process.env.HOME ? [`${process.env.HOME}/.local/bin/pwsh`] : [])].find((candidate) => existsSync(candidate))

const runbook = readFileSync(new URL("../resources/runbooks/Invoke-TenuVaultBackup.ps1", import.meta.url), "utf8")
const RUNBOOK_VERSION = /\$script:RunbookVersion = "([^"]+)"/.exec(runbook)?.[1]
const setup = readFileSync(new URL("../resources/New-TenuVaultCloudBackup.ps1", import.meta.url), "utf8")
const auditSetupTimeout = 60_000
function runAuditSetup(shell: (file: string, args: string[], options: { encoding: "utf8"; timeout?: number }) => string = execFileSync) {
  const script = fileURLToPath(new URL("./fixtures/cloud-backup/audit-setup.ps1", import.meta.url))
  return shell(pwsh!, ["-NoProfile", "-File", script], { encoding: "utf8", timeout: auditSetupTimeout })
}
type RunCall = { condition?: string; uri: string; method: string; contentType: string | null; ifNoneMatch: string | null; body: string | null }
type DriftRow = { field: string; oldValue?: { id?: string } | null; newValue?: { id?: string } | null }
type Run = { scenario?: string | null; calls: RunCall[]; error?: string | null; output?: string[]; compared?: { Drifts: Array<{ configId: string; changes?: DriftRow[] }>; UnknownTypes: string[] } }
let plainRuns: Run[] | undefined
/** The scenarios of the plain-run fixture, in the order printed by the PowerShell harness. */
function runPlainFixture(): Run[] {
  const script = fileURLToPath(new URL("./fixtures/cloud-backup/plain-run.ps1", import.meta.url))
  plainRuns ??= execFileSync(pwsh!, ["-NoProfile", "-File", script], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }).trim().split(/\r?\n/).filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Run)
  return plainRuns
}
const TENANT = "11111111-2222-3333-4444-555555555555"
const BACKUP_CONTAINER_URL = "https://stcontoso.blob.core.windows.net/intune-backups/"
/** The blobs a run wrote to the backup container, by blob name, as a reader of the container sees them. */
function writtenBlobs(run: Run): Map<string, string> {
  return new Map(run.calls.filter((call) => call.method === "Put" && call.uri.startsWith(BACKUP_CONTAINER_URL))
    .map((call) => [decodeURIComponent(call.uri.slice(BACKUP_CONTAINER_URL.length)), call.body!]))
}
const read = (blobs: Map<string, string>) => async (name: string) => blobs.has(name) ? new Response(blobs.get(name)!, { status: 200, headers: { "content-type": "application/json" } }) : new Response(null, { status: 404 })
const folderOf = (blobs: Map<string, string>) => [...blobs.keys()].find((name) => name.endsWith(`/${BACKUP_OWNER_FILE}`))!.split("/")[0]!

const template = JSON.parse(readFileSync(new URL("../resources/cloud-backup/azuredeploy.json", import.meta.url), "utf8")) as {
  parameters: Record<string, unknown>
  resources: Array<{ type: string; name: string }>
  variables: Record<string, unknown> & { variableValues: Array<{ name: string }> }
  outputs: Record<string, unknown>
}

describe("Runbook Automation variables", () => {
  it.runIf(Boolean(pwsh))("explains unreadable Linux worker assets and keeps Windows and sandbox lookups", () => {
    const script = fileURLToPath(new URL("./fixtures/cloud-backup/automation-variables.ps1", import.meta.url))
    const result = JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-File", script], { encoding: "utf8", timeout: 50_000 }))
    const message = "This runbook could not read its Automation variables on this Linux Hybrid Runbook Worker. Use a Windows Hybrid Runbook Worker for TenuVault cloud backups."
    expect(result).toEqual({
      missingCommand: message,
      failedLookup: `${message} Automation variable lookup failed: Automation asset service is unavailable.`,
      local: "local-tenant",
      windowsMissing: "Automation variable TenuVaultTenantId is not set. Run New-TenuVaultCloudBackup.ps1 again.",
      windows: "worker-tenant",
      sandbox: "sandbox-tenant",
    })
  }, 60_000)
})

describe("Runbook storage errors", () => {
  it.runIf(Boolean(pwsh))("distinguishes a blocked network from a missing data-plane role", () => {
    const script = fileURLToPath(new URL("./fixtures/cloud-backup/storage-errors.ps1", import.meta.url))
    const [header, xml, role, unknown] = execFileSync(pwsh!, ["-NoProfile", "-File", script], { encoding: "utf8" })
      .trim().split(/\r?\n/).map(line => JSON.parse(line) as { error: string; output: string })
    const network = "The storage account refused this job's network location. If the account uses a firewall or private endpoint, run the backup on a Windows Hybrid Runbook Worker with access (New-TenuVaultCloudBackup.ps1 -HybridWorkerGroup), or allow the network. (HTTP 403, AuthorizationFailure)"
    expect(header).toEqual({ error: network, output: `No backup alert is sent. ${network}` })
    expect(xml).toEqual(header)
    expect(role!.error).toContain("Run the cloud backup setup again to grant it. (HTTP 403, AuthorizationPermissionMismatch)")
    expect(role!.output).toContain("cannot write to tenuvault-backup-results")
    expect(role!.output).toContain("Run the cloud backup setup again to grant it. (HTTP 403, AuthorizationPermissionMismatch)")
    expect(unknown).toEqual({ error: "HTTP 403", output: "Could not leave the result for the notification watcher: HTTP 403" })
    expect(parseCloudStatus({
      TenantId: TENANT, Source: "TenuVault Cloud Backup", LastStatus: "Failed", LastMessage: xml!.error,
    }, TENANT)).toMatchObject({ lastStatus: "Failed", lastMessage: network })
  })
})

describe("Cloud audit contract", () => {
  it.runIf(Boolean(pwsh))("round trips runbook audit files through the TypeScript reader once, including early failure", async () => {
    for (const [index, status] of [[0, "completed"], [1, "failed"], [2, "failed"], [4, "warnings"]] as const) {
      const scenario = runPlainFixture()[index]!
      const writes = scenario.calls.filter(call => call.method === "Put" && call.uri.includes("/audit-logs/"))
      expect(writes).toHaveLength(1)
      const write = writes[0]!
      const file = JSON.parse(write.body!)
      const [entry] = file.entries
      expect(write.ifNoneMatch).toBe("*")
      expect(write.uri).toMatch(new RegExp(`-event-${TENANT}-${entry.job.runId}\\.json$`))
      expect(file).toMatchObject({ version: "2.0", metadata: { entryCount: 1, createdAt: entry.timestamp } })
      expect(entry).toMatchObject({ user: { tenantId: TENANT, name: "Cloud backup managed identity" },
        job: { status, producer: "cloud-runbook", producerVersion: RUNBOOK_VERSION, stage: "terminal" } })
      const note = JSON.parse(scenario.calls.find(call => call.method === "Put" && call.uri.includes("/cloud-backup-outcomes/"))!.body!)
      expect(entry.job.runId).toBe(note.runId)
      const name = new URL(write.uri).pathname.slice("/audit-logs/".length)
      const fixtureFetch: typeof fetch = async input => {
        const url = new URL(String(input))
        if (url.searchParams.get("comp") === "list") {
          return new Response(name.startsWith(url.searchParams.get("prefix") ?? "") ? `<Blob><Name>${name}</Name><Metadata><audit_timestamp>${entry.timestamp}</audit_timestamp><audit_entries>1</audit_entries></Metadata></Blob>` : "")
        }
        return url.pathname.endsWith(name) ? new Response(write.body) : new Response(null, { status: 404 })
      }
      vi.stubGlobal("fetch", fixtureFetch)
      try {
        const filter = { tenantId: TENANT, startDate: new Date(Date.parse(entry.timestamp) - 1000), endDate: new Date(Date.parse(entry.timestamp) + 1000) }
        const service = new AuditStorageService({ storageAccountName: "stcontoso", accessToken: "test" })
        const entries = await service.queryAllLogs(filter)
        expect(entries).toHaveLength(1)
        expect((await service.getStats(filter)).totalEvents).toBe(1)
        expect(JSON.parse(auditExportJSON(entries, { tenantId: TENANT, exportedAt: entry.timestamp, pendingCount: 0, filter })).logs[0].job.status).toBe(status)
      } finally { vi.unstubAllGlobals() }
    }
  // The first use of the shared fixture runs the whole runbook. CI runners have taken up to 58 seconds for it.
  }, 120_000)

  it.runIf(Boolean(pwsh))("replays a denied audit write and verifies a lost acknowledgement without overwriting", () => {
    const script = fileURLToPath(new URL("./fixtures/cloud-backup/audit-replay.ps1", import.meta.url))
    const result = JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-File", script], { encoding: "utf8", timeout: 50_000 }))
    expect(result.pending).toBe(1)
    expect(result.replay).toMatchObject({ Count: 0, More: false })
    const entries = Object.entries(result.blobs).filter(([url]) => url.includes("/audit-logs/"))
    expect(entries).toHaveLength(1)
    const entry = JSON.parse(String(entries[0]![1])).entries[0]
    expect(entry.user.id).toBe("22222222-2222-2222-2222-222222222222")
    expect(entry.job).toMatchObject({ runId: "33333333-3333-3333-3333-333333333333", status: "warnings", counts: { saved: 10, failures: 1 } })
    expect(result.calls.filter((call: RunCall) => call.uri.includes("/audit-logs/")).map((call: RunCall) => call.method)).toEqual(["Put", "Get", "Put", "Get"])
    expect(JSON.stringify(result)).not.toContain("secretCanaryAclMessage")
    expect(JSON.stringify(result)).not.toContain("tokenCanary")
  }, 60_000)

  it.runIf(Boolean(pwsh))("counts all recent receipt pages and checkpoints the scan", () => {
    const script = fileURLToPath(new URL("./fixtures/cloud-backup/audit-replay.ps1", import.meta.url))
    const result = JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-File", script, "-Paged"], { encoding: "utf8", timeout: 50_000 }))
    expect(result.replay).toMatchObject({ Count: 3, More: false, OlderUnchecked: true })
    expect(result.replayAgain).toMatchObject({ Count: 0, More: false, OlderUnchecked: true })
    const lists = (result.calls as RunCall[]).filter(call => call.uri.includes("comp=list"))
    expect(new Set(lists.map(call => new URL(call.uri).searchParams.get("prefix")!).filter(prefix => prefix.startsWith("audit-receipts/"))).size).toBe(14)
    expect(lists.some(call => new URL(call.uri).searchParams.get("marker"))).toBe(true)
    expect((result.calls as RunCall[]).some(call => call.uri.includes("/audit-cursors/"))).toBe(true)
    expect((result.calls as RunCall[]).some(call => call.uri.includes("55555555-5555-5555-5555-555555555555.json"))).toBe(false)
  }, 60_000)

  type RestartRun = Run & { blobs: Record<string, string>; jobErrors: string[] }
  type ParityProbe = "corruptCursor" | "manifest503" | "statusRestart" | "watcherRestart"
  type RestartScenarios = Record<ParityProbe, RestartRun[]> & {
    interrupted: RestartRun[]
    terminalReadDenied: RestartRun
    startDenied: RestartRun
    resultsDenied: RestartRun
    graph401: RestartRun
    page429: RestartRun
    page503: RestartRun
    pageCancelled: RestartRun
    privateList: RestartRun
    receiptDenied: RestartRun
    receiptAndWriteDenied: RestartRun
    auditWriteDenied: RestartRun
    identity: { token: string; calls: number }
    transport: { budgeted: number; unbudgeted: number }
    orphanReplay: { Count: number; More: boolean }
    orphanBlobs: Record<string, string>
    agedStart: { blobs: Record<string, string>; calls: RunCall[]; start: Record<string, string> }
  }
  let restartRuns: RestartScenarios | undefined
  let baselineRuns: Record<ParityProbe, RestartRun[]> | undefined
  const runRestartFixture = (reference?: string) => {
    const script = fileURLToPath(new URL("./fixtures/cloud-backup/audit-restart.ps1", import.meta.url))
    return JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-File", script, ...(reference ? ["-ParityOnly", "-RunbookPath", reference] : [])], {
      encoding: "utf8", timeout: 50_000,
    }))
  }
  const restartCases = () => restartRuns ??= runRestartFixture() as RestartScenarios
  const auditFiles = (run: RestartRun) => Object.entries(run.blobs).filter(([uri]) => uri.includes("/audit-logs/"))
  const manifestFiles = (run: RestartRun) => Object.entries(run.blobs).filter(([uri]) => uri.endsWith("/metadata.json"))
  const outcomeFiles = (run: RestartRun) => Object.entries(run.blobs).filter(([uri]) => uri.includes("/cloud-backup-outcomes/"))
  const statusUri = `${BACKUP_CONTAINER_URL}cloud-backup-status-11111111.json`
  const auditStatus = (run: RestartRun) => {
    const status = JSON.parse(run.blobs[statusUri]!)
    const body = run.blobs[`https://stcontoso.blob.core.windows.net/tenuvault-backup-results/audit-status/${TENANT}/${status.RunId}.json`]
    return body ? JSON.parse(body) : undefined
  }

  it.runIf(Boolean(pwsh))("publishes Schedule status and the watcher note before a stalled terminal audit request", () => {
    const script = fileURLToPath(new URL("./fixtures/cloud-backup/audit-restart.ps1", import.meta.url))
    const { capture, schedule } = JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-File", script, "-TimingOnly"], {
      encoding: "utf8", timeout: 20_000,
    })) as {
      capture: Run & { graphAtMs: number }
      schedule: Run & { notesAtOtherWrite: number; status: { LastStatus: string; BackupFolder: string } }
    }
    expect(schedule.error).toBeNull()
    expect(schedule.notesAtOtherWrite).toBe(1)
    expect(schedule.status).toEqual({ LastStatus: "Failed", BackupFolder: "backup-other-run" })
    const scheduleWrites = schedule.calls.filter(call => call.method === "Put" && call.uri === statusUri)
    expect(scheduleWrites).toHaveLength(1)
    expect(JSON.parse(scheduleWrites[0]!.body!).LastStatus).toBe("Success")
    const terminal = schedule.calls.findIndex(call => call.method === "Put" && call.uri.endsWith("/terminal.json"))
    const watcherNote = schedule.calls.findIndex(call => call.method === "Put" && call.uri.includes("/cloud-backup-outcomes/"))
    expect(watcherNote).toBeGreaterThanOrEqual(0)
    expect(terminal).toBeGreaterThan(watcherNote)
    expect(capture.error).toBeNull()
    expect(capture.calls.filter(call => call.uri.endsWith("/start.json") && call.method === "Put")).toHaveLength(1)
    expect(capture.graphAtMs).toBeGreaterThanOrEqual(1000)
    expect(capture.graphAtMs).toBeLessThan(5000)
  }, 25_000)

  function comparableRuns(runs: RestartRun[]) {
    const isBackupCall = (uri: string) => {
      const url = new URL(uri)
      return !url.pathname.includes("/audit-") && url.pathname !== "/tenuvault-backup-results"
    }
    const calls = runs.flatMap(run => run.calls.filter(call => isBackupCall(call.uri)))
    const folders = [...new Set(calls.flatMap(call => call.uri.match(/backup-\d{4}-\d{2}-\d{2}-\d{6}/g) ?? []))]
    const ids = [...new Set(calls.filter(call => call.uri.includes("/cloud-backup-outcomes/")).map(call => JSON.parse(call.body!).runId as string))]
    const normalize = (value: string) => {
      folders.forEach((folder, index) => { value = value.replaceAll(folder, `backup-${index + 1}`) })
      ids.forEach((id, index) => { value = value.replaceAll(id, `run-${index + 1}`) })
      return value
    }
    const expectedAuditFields = new Set(["RunId", "AuditCapability", "AuditStatusInResults"])
    const timestamps = new Set(["BackupDate", "StartTime", "EndTime", "Duration", "DurationSeconds", "LastRunAt", "finishedAt"])
    const parseBody = (uri: string, body: string) => JSON.parse(normalize(body), (key, value) => {
      if (key === "RunbookVersion" || (uri === statusUri && expectedAuditFields.has(key))) return undefined
      if (timestamps.has(key)) return typeof value
      return value
    })
    return runs.map(run => ({
      error: run.error && normalize(run.error),
      calls: run.calls.filter(call => isBackupCall(call.uri)).map(call => ({
        ...call, uri: normalize(call.uri), body: call.body && parseBody(call.uri, call.body),
      })),
      blobs: Object.fromEntries(Object.entries(run.blobs).filter(([uri]) => isBackupCall(uri))
        .map(([uri, body]) => [normalize(uri), parseBody(uri, body)])),
    }))
  }

  it.runIf(Boolean(pwsh)).each<ParityProbe>(["corruptCursor", "manifest503", "statusRestart", "watcherRestart"])(
    "matches origin/main backup writes and outcome for %s", probe => {
      const runs = restartCases()[probe]
      const reference = process.env.TENUVAULT_MAIN_RUNBOOK
      if (reference) {
        baselineRuns ??= runRestartFixture(reference) as Record<ParityProbe, RestartRun[]>
        expect(comparableRuns(runs)).toEqual(comparableRuns(baselineRuns[probe]))
      }
      const last = runs.at(-1)!
      const status = JSON.parse(last.blobs[statusUri]!)
      const statusCalls = last.calls.filter(call => call.uri === statusUri)
      expect(statusCalls).toMatchObject([{ method: "Put", condition: null, ifNoneMatch: null }])
      expect(last.calls.filter(call => call.uri.includes("/deviceManagement/deviceCategories")).map(call => call.method)).toEqual(["Get", "Get"])
      expect(last.error).toBe(probe === "manifest503" ? "HTTP 503" : null)
      expect(status.LastStatus).toBe(probe === "manifest503" ? "Failed" : "Success")

      if (probe === "corruptCursor") {
        expect(auditStatus(last).AuditScanIncomplete).toBe(true)
        expect(Object.values(last.blobs)).toContain('{"olderCount":"invalid","days":{}}')
      }
      if (probe === "manifest503") {
        const writes = last.calls.filter(call => call.uri.endsWith("/metadata.json"))
        expect(writes.map(call => [call.method, call.ifNoneMatch, JSON.parse(call.body!).Status])).toEqual([
          ["Put", null, "Success"], ["Put", null, "Success"], ["Put", null, "Success"], ["Put", "*", "Failed"],
        ])
      }
      const notes = outcomeFiles(last).map(([, body]) => JSON.parse(body))
      const manifests = manifestFiles(last).map(([, body]) => JSON.parse(body))
      expect(manifests).toHaveLength(runs.length)
      expect(notes).toHaveLength(runs.length)
      expect(notes).toContainEqual(expect.objectContaining({ runId: status.RunId, status: status.LastStatus }))
      expect(manifests).toContainEqual(expect.objectContaining({ RunId: status.RunId, Status: status.LastStatus }))
      expect(new Set(notes.map(note => note.runId)).size).toBe(runs.length)
      expect(auditFiles(last)).toHaveLength(runs.length)
      if (probe === "statusRestart") {
        expect(JSON.parse(runs[0]!.blobs[statusUri]!).LastStatus).toBe("Failed")
        expect(runs[0]!.calls.filter(call => call.uri === statusUri)).toHaveLength(3)
        expect(notes.map(note => note.status)).toEqual(["Success", "Success"])
      }
      if (probe === "watcherRestart") {
        const [[uri, original]] = outcomeFiles(runs[0]!) as [[string, string]]
        expect(JSON.parse(original).status).toBe("Failed")
        expect(last.blobs[uri]).toBe(original)
      }
    }, 60_000,
  )

  it.runIf(Boolean(pwsh))("records a prior interrupted attempt as uncertain after publishing the restarted job", () => {
    const [first, restarted] = restartCases().interrupted as [RestartRun, RestartRun]
    const prior = JSON.parse(manifestFiles(first)[0]![1])
    const start = first.calls.findIndex(call => call.method === "Put" && call.uri.endsWith("/start.json"))
    expect(start).toBeGreaterThanOrEqual(0)
    expect(start).toBeLessThan(first.calls.findIndex(call => call.uri.includes("graph.microsoft.com")))
    expect(JSON.parse(first.calls[start]!.body!)).toMatchObject({ runId: prior.RunId, folder: prior.BackupFolder })
    expect(restarted.error).toBeNull()
    expect(manifestFiles(restarted)).toHaveLength(2)
    expect(restarted.calls.some(call => call.method === "Get" && call.uri.startsWith(BACKUP_CONTAINER_URL))).toBe(false)
    const jobs = auditFiles(restarted).map(([, body]) => JSON.parse(body).entries[0].job)
    expect(jobs).toHaveLength(2)
    expect(jobs).toContainEqual(expect.objectContaining({ runId: prior.RunId, status: "uncertain" }))
    const newStatus = JSON.parse(restarted.blobs[statusUri]!)
    expect(newStatus.RunId).not.toBe(prior.RunId)
    expect(jobs).toContainEqual(expect.objectContaining({ runId: newStatus.RunId, status: "completed" }))
    const uncertain = restarted.calls.findIndex(call => call.method === "Put" && call.uri.includes("/audit-logs/") && call.uri.includes(prior.RunId))
    expect(uncertain).toBeGreaterThan(restarted.calls.findIndex(call => call.method === "Put" && call.uri.includes("/cloud-backup-outcomes/")))
  }, 60_000)

  it.runIf(Boolean(pwsh))("keeps capture and Schedule status intact when an audit checkpoint is unavailable", () => {
    for (const run of [restartCases().startDenied, restartCases().terminalReadDenied]) {
      expect(run.error).toBeNull()
      expect(run.calls.some(call => call.uri.includes("graph.microsoft.com"))).toBe(true)
      expect(JSON.parse(run.blobs[statusUri]!)).toMatchObject({ LastStatus: "Success" })
      expect(auditStatus(run)).toMatchObject({ AuditScanIncomplete: true })
      expect(auditFiles(run)).toHaveLength(1)
      expect(JSON.parse(auditFiles(run)[0]![1]).entries[0].job.status).toBe("completed")
    }
  }, 60_000)

  it.runIf(Boolean(pwsh))("records an aged orphan as uncertain using only audit storage", () => {
    const { blobs, calls, start } = restartCases().agedStart
    const published = Object.entries(blobs).filter(([uri]) => uri.includes("/audit-logs/"))
    expect(published).toHaveLength(1)
    expect(JSON.parse(published[0]![1]).entries[0]).toMatchObject({
      id: `${TENANT}-${start.runId}`,
      resource: { id: start.folder }, user: { id: "22222222-2222-2222-2222-222222222222" },
      job: { runId: start.runId, status: "uncertain", trigger: "manual" },
    })
    expect(calls.every(call => !call.uri.startsWith(BACKUP_CONTAINER_URL))).toBe(true)
  }, 60_000)

  it.runIf(Boolean(pwsh))("keeps main transport retries independent of the audit request budget", () => {
    expect(restartCases().identity).toEqual({ token: "token", calls: 3 })
    expect(restartCases().transport).toEqual({ budgeted: 1, unbudgeted: 3 })
  }, 60_000)

  it.runIf(Boolean(pwsh)).each([["receiptDenied", 0], ["receiptAndWriteDenied", 1]] as const)(
    "counts a missing receipt only when direct delivery failed (%s)", async (scenario, pending) => {
      const { parseCloudStatus } = await import("../src/shared/cloud-backup")
      const { auditFacts, saveCloudLink } = await import("../src/main/api/audit-coverage")
      const { memoryStore } = await import("./helpers")
      const run = restartCases()[scenario]
      const status = parseCloudStatus(JSON.parse(run.blobs[statusUri]!), TENANT, auditStatus(run))
      expect(status).toMatchObject({ auditReceiptFailed: true, auditPending: pending })
      expect(auditFiles(run)).toHaveLength(1 - pending)
      const store = memoryStore()
      const key = "renderer.tenuvault_cloud_backup_" + TENANT
      saveCloudLink(store, key, JSON.stringify({ tenantId: TENANT, linked: true, storageAccount: "stcontoso" }))
      const facts = auditFacts(store)
      await facts.cloud(TENANT, async () => status)
      const gaps = facts.gaps(TENANT)
      expect(gaps).toHaveLength(pending)
      saveCloudLink(store, key, null)
      // Denied receipt access also leaves older receipts unchecked on unlink.
      if (pending) expect(facts.gaps(TENANT)).toEqual(gaps)
      else expect(facts.gaps(TENANT)).toMatchObject([{ source: "cloud", count: null, range: null }])
    }, 60_000)

  it.runIf(Boolean(pwsh))("keeps the runbook pending lower bound when older receipts are unchecked", async () => {
    const { parseCloudStatus } = await import("../src/shared/cloud-backup")
    const { auditFacts } = await import("../src/main/api/audit-coverage")
    const { memoryStore } = await import("./helpers")
    const run = restartCases().auditWriteDenied
    const receipt = auditStatus(run)
    const status = parseCloudStatus(JSON.parse(run.blobs[statusUri]!), TENANT, receipt)
    const store = memoryStore()
    store.set("renderer.tenuvault_cloud_backup_" + TENANT, JSON.stringify({ tenantId: TENANT, linked: true, storageAccount: "stcontoso" }))
    const cloud = await auditFacts(store).cloud(TENANT, async () => status)
    expect(receipt.AuditPending).toBeGreaterThan(0)
    expect(cloud).toMatchObject({ waiting: receipt.AuditPending, readable: true, scanPartial: receipt.AuditScanIncomplete,
      olderUnchecked: receipt.AuditOlderUnchecked })
  }, 60_000)

  it.runIf(Boolean(pwsh))("reports audit write denial in the error stream and completes the backup", () => {
    const run = restartCases().auditWriteDenied
    expect(run.error).toBeNull()
    expect(run.jobErrors).toContain("Cloud backup audit delivery is pending. The backup result is recorded separately.")
    expect(JSON.parse(run.blobs[statusUri]!)).toMatchObject({ LastStatus: "Success" })
    expect(auditStatus(run)).toMatchObject({ AuditDeliveryPending: true })
    expect(auditFiles(run)).toHaveLength(0)
  }, 60_000)

  it.runIf(Boolean(pwsh))("bounds replay requests and resumes the saved receipt cursor", () => {
    const script = fileURLToPath(new URL("./fixtures/cloud-backup/audit-replay.ps1", import.meta.url))
    const result = JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-File", script, "-Budgeted"], { encoding: "utf8" }))
    expect(result.firstRequests).toBeLessThanOrEqual(128)
    expect(result.calls.length).toBeLessThanOrEqual(128)
    expect(result.replay).toMatchObject({ More: true, OlderUnchecked: true })
    const lists = (result.calls as RunCall[]).filter(call => call.uri.includes("comp=list"))
    const markers = lists.map(call => Number(new URL(call.uri).searchParams.get("marker")))
    expect(Math.max(...markers)).toBeGreaterThan(150)
    expect(new Set(lists.map(call => new URL(call.uri).searchParams.get("prefix")!).filter(prefix => prefix.startsWith("audit-receipts/"))).size).toBe(14)
  }, 60_000)

  it.runIf(Boolean(pwsh))("retains known undelivered counts outside the automatic UTC window until operator replay", async () => {
    const script = fileURLToPath(new URL("./fixtures/cloud-backup/audit-replay.ps1", import.meta.url))
    const result = JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-File", script, "-Aged"], { encoding: "utf8" }))
    expect(result.replay).toMatchObject({ Count: 1, Older: 0 })
    expect(result.replayAgain).toMatchObject({ Count: 1, Older: 1, OlderUnchecked: true })
    expect(result.operator).toMatchObject({ Count: 0, Older: 0, OlderUnchecked: false })
    const { parseCloudStatus } = await import("../src/shared/cloud-backup")
    const { auditFacts, saveCloudLink } = await import("../src/main/api/audit-coverage")
    const { memoryStore } = await import("./helpers")
    const store = memoryStore()
    const receipt = auditStatus(result)
    const status = parseCloudStatus(JSON.parse(result.blobs[statusUri]), TENANT, receipt)
    const key = "renderer.tenuvault_cloud_backup_" + TENANT
    saveCloudLink(store, key, JSON.stringify({ tenantId: TENANT, linked: true, storageAccount: "stcontoso" }))
    const facts = auditFacts(store)
    expect(receipt).toMatchObject({ AuditOlderPending: 1, AuditOlderUnchecked: true })
    expect(await facts.cloud(TENANT, async () => status)).toMatchObject({
      waiting: receipt.AuditPending, readable: true, olderUnchecked: true, scanPartial: receipt.AuditScanIncomplete,
    })
    saveCloudLink(store, key, null)
    expect(facts.gaps(TENANT)).toMatchObject([{ source: "cloud", count: receipt.AuditPending }])
  }, 60_000)

  it.runIf(Boolean(pwsh))("runs the configured change report and preserves the job result when the audit receipt is denied", () => {
    const run = runPlainFixture()[8]!
    expect(run.error).toBeNull()
    expect(run.output!.join("\n")).toContain("audit receipt could not be saved")
    const body = (fragment: string) => JSON.parse(run.calls.find(call => call.method === "Put" && call.uri.includes(fragment))!.body!)
    expect(body("/metadata.json").Status).toBe("Success")
    expect(body("/cloud-backup-outcomes/").status).toBe("Success")
    const report = run.calls.findIndex(call => call.uri.includes("/intune-backups?") && call.uri.includes("comp=list"))
    const terminal = run.calls.findIndex(call => call.method === "Put" && call.uri.endsWith("/terminal.json"))
    expect(report).toBeGreaterThanOrEqual(0)
    expect(terminal).toBeGreaterThan(report)
    expect(body("/audit-status/").AuditReceiptFailed).toBe(true)
    expect(run.output!.join("\n")).toContain("No earlier complete plain backup")
  }, 60_000)

  it.runIf(Boolean(pwsh))("completes a backup when the results container denies all requests", () => {
    const run = restartCases().resultsDenied
    expect(run.error).toBeNull()
    expect(run.output!.join("\n")).toContain("audit receipt could not be saved")
    expect(JSON.parse(manifestFiles(run)[0]![1]).Status).toBe("Success")
    const status = Object.entries(run.blobs).find(([uri]) => uri.includes("cloud-backup-status-"))![1]
    expect(JSON.parse(status)).toMatchObject({ LastStatus: "Success", AuditStatusInResults: true })
    expect(auditStatus(run)).toBeUndefined()
    expect(outcomeFiles(run)).toHaveLength(0)
  }, 60_000)

  it.runIf(Boolean(pwsh))("ordinary replay recreates the missing receipt from a terminal checkpoint", () => {
    const { orphanReplay, orphanBlobs } = restartCases()
    expect(orphanReplay).toMatchObject({ Count: 0, More: false })
    const rawReceipt = Object.entries(orphanBlobs).find(([uri]) => uri.includes("/audit-receipts/"))?.[1]
    expect(JSON.parse(rawReceipt!)).toMatchObject({ delivered: true, file: { entries: [{ job: { status: "completed" } }] } })
  }, 60_000)

  it.runIf(Boolean(pwsh))("keeps masked OMA values successful outside the audit log", () => {
    const run = runPlainFixture()[7]!
    expect(run.error).toBeNull()
    expect(run.calls.some(call => call.uri.includes("getOmaSettingPlainTextValue"))).toBe(true)
    const body = (fragment: string) => JSON.parse(run.calls.find(call => call.method === "Put" && call.uri.includes(fragment))!.body!)
    expect(body("/metadata.json")).toMatchObject({ Status: "Success", MaskedSecretItems: expect.any(Array), Failures: 0 })
    expect(body("/cloud-backup-status-")).toMatchObject({ LastStatus: "Success" })
    expect(body("/cloud-backup-outcomes/")).toMatchObject({ status: "Success" })
    expect(body("/audit-logs/").entries[0].job).toMatchObject({ status: "warnings", reason: "BACKUP_WARNINGS" })
    expect(run.calls.some(call => call.uri.includes("/intune-backups?") && call.uri.includes("comp=list"))).toBe(true)
  }, 60_000)

  it.runIf(Boolean(pwsh))("reports a Graph policy listing 401 at the correct stage", () => {
    const run = restartCases().graph401
    expect(run.error).toBe("HTTP 401")
    expect(JSON.parse(auditFiles(run)[0]![1]).entries[0].job).toMatchObject({ status: "failed", reason: "GRAPH_LIST_FAILED" })
    expect(run.calls.some(call => call.uri.includes(".tenuvault-owner.json"))).toBe(false)
  }, 60_000)

  it.runIf(Boolean(pwsh))("keeps personal identifiers out of cloud list failure output and outcomes", () => {
    const run = restartCases().privateList
    const manifest = JSON.parse(manifestFiles(run)[0]![1])
    const outcome = manifest.Outcomes.find((entry: { Folder: string }) => entry.Folder === "DeviceCategories")
    expect.soft(outcome).toMatchObject({ Outcome: "failed", Status: 400, Error: "HTTP 400" })
    expect.soft(run.output).toContain("Could not read device categories: HTTP 400")
    expect(JSON.stringify({ output: run.output, outcome })).not.toContain("Private Ada")
  }, 60_000)

  it.runIf(Boolean(pwsh)).each([["page429", 429], ["page503", 503], ["pageCancelled", 0]] as const)(
    "keeps coverage incomplete when the runbook exhausts retries for %s",
    (scenario, status) => {
      const run = restartCases()[scenario]
      expect(run.calls.filter(call => call.uri.endsWith("/deviceManagement/deviceCategories?page=2"))).toHaveLength(3)
      const manifest = JSON.parse(Object.entries(run.blobs).find(([url]) => url.endsWith("/metadata.json"))![1])
      expect(manifest).toMatchObject({
        Status: "Failed", Coverage: "Incomplete", FailedTypes: ["DeviceCategories"],
        Outcomes: [expect.objectContaining({ Folder: "DeviceCategories", Outcome: "failed", Saved: 0, Status: status })],
      })
    }, 60_000,
  )

  it("omits the Intune archive setting from the Deploy to Azure template", () => {
    expect(template.parameters).not.toHaveProperty("archiveIntuneAudit")
    expect(template.resources.some(resource => resource.name.includes("TenuVaultArchiveIntuneAudit-"))).toBe(false)
  })

  it("offers an ARM upgrade that leaves a PowerShell setup's backup writer, variables and schedule in place", () => {
    const resources = template.resources as Array<{ type: string; name: string; condition?: string; dependsOn?: string[] }>
    const audit = resources.filter(resource => resource.name.includes("audit"))
    expect(audit).toHaveLength(3)
    expect(audit.every(resource => resource.condition === "[parameters('enableAudit')]")).toBe(true)
    expect(template.parameters.enableAudit).toMatchObject({ type: "bool", defaultValue: true })
    for (const name of ["auditContainer", "auditCapability"]) {
      expect(template.outputs[name]).toMatchObject({ condition: "[parameters('enableAudit')]" })
    }
    const existingDependencies = resources.filter(resource => !audit.includes(resource)).flatMap(resource => resource.dependsOn ?? [])
    expect(existingDependencies.filter(dependency => /audit/i.test(dependency))).toEqual([])
    const requiredGrants = [
      "[extensionResourceId(resourceId('Microsoft.Storage/storageAccounts/blobServices/containers', parameters('storageAccountName'), 'default', variables('container')), 'Microsoft.Authorization/roleAssignments', guid(variables('containerScope'), parameters('automationAccountName'), variables('writerRoleName')))]",
      "[extensionResourceId(resourceId('Microsoft.Storage/storageAccounts/blobServices/containers', parameters('storageAccountName'), 'default', variables('outcomeContainer')), 'Microsoft.Authorization/roleAssignments', guid(variables('outcomeContainerScope'), parameters('automationAccountName'), variables('writerRoleName')))]",
    ]
    const jobSchedule = "[resourceId('Microsoft.Automation/automationAccounts/jobSchedules', parameters('automationAccountName'), variables('jobScheduleId'))]"
    for (const resource of audit) {
      expect(resource.dependsOn).toEqual(expect.arrayContaining([...requiredGrants, jobSchedule]))
      if (resource.type !== "Microsoft.Authorization/roleAssignments") expect(resource.dependsOn).toContain("automationVariables")
    }
    expect(resources.filter(resource => !audit.includes(resource)).every(resource => resource.condition?.includes("not(parameters('auditOnly'))"))).toBe(true)
    expect(template.outputs.pasteIntoTenuVault).toMatchObject({ condition: "[and(not(parameters('auditOnly')), parameters('linkSchedule'), empty(parameters('profileName')))]" })
    expect(template.parameters.auditOnly).toMatchObject({ type: "bool", defaultValue: false })
    expect(template.parameters.scheduleStartTime).not.toHaveProperty("defaultValue")
    expect(template.parameters.frequency).toMatchObject({ allowedValues: ["Hour", "Day", "Week", "Month"] })
    expect(template.parameters.intervalHours).toMatchObject({ defaultValue: 1 })
    expect(template.parameters.weekDays).toMatchObject({ defaultValue: [] })
    expect(template.parameters.monthDay).toMatchObject({
      type: "int", defaultValue: 1, allowedValues: [-1, ...Array.from({ length: 28 }, (_, i) => i + 1)],
    })
    expect(template.resources.find(resource => resource.type === "Microsoft.Automation/automationAccounts/schedules"))
      .toMatchObject({ properties: { advancedSchedule: expect.stringContaining("createObject('monthDays', createArray(parameters('monthDay')))") } })
    expect(template.outputs.pasteIntoTenuVault).toMatchObject({ value: expect.stringContaining("concat('\nmonthDay=', string(parameters('monthDay')))") })
    for (const field of ["intervalHours=", "monthDay="]) {
      expect(template.outputs.pasteIntoTenuVault).toMatchObject({ value: expect.stringContaining(field) })
    }
    expect(template.parameters).not.toHaveProperty("deploySchedule")
    expect(template.parameters).not.toHaveProperty("publishRunbook")
    const main = process.env.TENUVAULT_TEST_MAIN_WORKTREE
    if (main) {
      const base = JSON.parse(readFileSync(join(main, "resources/cloud-backup/azuredeploy.json"), "utf8")) as typeof template
      // Compare the non-audit resources, allowing the explicit changes to the schedule and its link.
      const strip = (list: typeof resources) => list
        .filter(resource => !resource.name.includes("audit"))
        .map(({ condition: _condition, dependsOn, ...definition }) => ({
          ...definition,
          ...(dependsOn ? { dependsOn: dependsOn.map(dependency => dependency.replace("guid(variables('scheduleName'), variables('runbookName'))", "variables('jobScheduleId')")) } : {}),
        }))
      const expected = strip(base.resources as typeof resources).map(resource => {
        if (resource.type === "Microsoft.Automation/automationAccounts/jobSchedules") {
          return { ...resource, name: "[concat(parameters('automationAccountName'), '/', variables('jobScheduleId'))]" }
        }
        if (resource.type === "Microsoft.Automation/automationAccounts/schedules") {
          const schedule = resource as unknown as { properties: Record<string, unknown> }
          return { ...resource, properties: { ...schedule.properties,
            startTime: "[variables('scheduleStart')]",
            interval: "[if(equals(parameters('frequency'), 'Hour'), parameters('intervalHours'), 1)]",
            advancedSchedule: "[if(equals(parameters('frequency'), 'Week'), createObject('weekDays', variables('selectedWeekDays')), if(equals(parameters('frequency'), 'Month'), createObject('monthDays', createArray(parameters('monthDay'))), json('null')))]",
          } }
        }
        return resource
      })
      expect(strip(resources)).toEqual(expected)
    }
  })

  it.runIf(Boolean(pwsh)).each(["Container", "ReaderContainer", "RoleDefinition", "RoleAssignment"])(
    "preserves standalone storage setup when audit provisioning is denied at %s", (denial) => {
      const script = fileURLToPath(new URL("./fixtures/cloud-backup/storage-audit-denial.ps1", import.meta.url))
      const run = (setupPath?: string) => {
        const output = execFileSync(pwsh!, ["-NoProfile", "-File", script, "-Denial", denial,
          ...(setupPath ? ["-SetupPath", setupPath] : [])], { encoding: "utf8", timeout: 15_000 })
        const { calls } = JSON.parse(output.trim().split(/\r?\n/).at(-1)!) as { calls: string[] }
        return { calls, output, setupCalls: calls.filter(call => !call.startsWith("audit:")) }
      }
      const { calls, output, setupCalls } = run()
      expect(output).toContain("Could not provision audit access")
      expect(output).toContain("create or verify the private 'audit-logs' container")
      expect(output).toContain("Done. In TenuVault")
      expect(setupCalls).toEqual([
        "blob soft delete", "container soft delete", "assign Reader", "assign Storage Blob Data Contributor",
        ...(denial === "Container" ? [] : ["create intune-backups", "create intune-backups-large", "assign backup writer", "assign backup writer", "versioning", "lifecycle"]),
        "final firewall read",
      ])
      if (denial !== "Container") expect(output).toContain("Assign it to the Backup Reader service principal")
      expect(calls.slice(setupCalls.length)).toEqual([
        "audit:container",
        ...(["RoleDefinition", "RoleAssignment"].includes(denial) ? ["audit:definition"] : []),
        ...(denial === "RoleAssignment" ? ["audit:assignment"] : []),
      ])
      const main = process.env.TENUVAULT_TEST_MAIN_WORKTREE
      if (main) expect(setupCalls).toEqual(run(join(main, "resources/New-TenuVaultStorage.ps1")).calls)
    }, 35_000,
  )

  it("bounds the audit setup PowerShell subprocess to one minute", () => {
    const shell = vi.fn(() => "")
    runAuditSetup(shell)
    expect(shell).toHaveBeenCalledWith(pwsh, expect.arrayContaining(["-NoProfile", "-File"]), { encoding: "utf8", timeout: 60_000 })
  })

  it.runIf(Boolean(pwsh))("creates the same audit role on both setup paths and reuses it on rerun", () => {
    const lines = runAuditSetup().trim().split(/\r?\n/)
    const groupScope = "/subscriptions/11111111-1111-1111-1111-111111111111/resourcegroups/rg-audit"
    const bytes = createHash("sha1").update(Buffer.from("11fb06fb712d4ddd98c7e71bbd588830", "hex")).update(groupScope + "-TenuVault Audit Writer").digest()
    bytes[6] = (bytes[6]! & 15) | 80
    bytes[8] = (bytes[8]! & 63) | 128
    const expected = [bytes.subarray(0, 4), bytes.subarray(4, 6), bytes.subarray(6, 8), bytes.subarray(8, 10), bytes.subarray(10, 16)].map(bytes => bytes.toString("hex")).join("-")
    expect(lines).toHaveLength(3)
    for (const line of lines.slice(0, 2)) {
      const run = JSON.parse(line)
      expect(run).toMatchObject({ created: expected, again: expected })
      expect(run.writes).toMatchObject([{ method: "Put", body: { properties: { roleName: `TenuVault Audit Writer ${expected}`, permissions: [{
        actions: [], dataActions: [
          "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read",
          "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/add/action",
        ],
      }] } } }])
      expect(run.writes[0].path).toContain(`/roleDefinitions/${expected}?`)
    }
    const assignment = JSON.parse(lines[2]!)
    expect(Object.keys(assignment.grants)).toHaveLength(3)
    expect(assignment.writes.map((write: { body: { properties: { principalId: string } } }) => write.body.properties.principalId)).toEqual([
      "22222222-2222-2222-2222-222222222222", "33333333-3333-3333-3333-333333333333", "44444444-4444-4444-4444-444444444444",
    ])
    const sameGroup = assignment.writes[2]
    const key = `microsoft.storage/storageaccounts/stcontoso/blobservices/default/containers/audit-logs-same-auto-account-name-TenuVault Audit Writer ${expected}`
    const id = createHash("sha1").update(Buffer.from("11fb06fb712d4ddd98c7e71bbd588830", "hex")).update(key).digest()
    id[6] = (id[6]! & 15) | 80
    id[8] = (id[8]! & 63) | 128
    const guid = id.toString("hex").slice(0, 32).replace(/^(........)(....)(....)(....)(............)$/, "$1-$2-$3-$4-$5")
    expect(sameGroup.path).toContain(`/roleAssignments/${guid}?`)
    expect(template.variables.auditAssignmentId).toBe("[guid(toLower(variables('auditContainerScope')), toLower(parameters('automationAccountName')), variables('auditRoleName'))]")
  }, auditSetupTimeout)

  it("describes cloud audit records by runbook version in the history and replay sections", () => {
    const guide = readFileSync(new URL("../docs-site/src/content/docs/backups/cloud.md", import.meta.url), "utf8")
    expect(guide).toMatch(/Audit trail.*starting with runbook 1\.5\.0/)
    expect(guide).not.toMatch(/audit (?:log|trail).*gets no entries/i)
    expect(guide).toContain("the latest run's audit delivery health")
  })

  it("provisions private audit storage with container-scoped read and add only in both setup paths", () => {
    const resources = template.resources as Array<{ type: string; name?: string; scope?: string; properties: Record<string, unknown> }>
    const role = resources.find(resource => resource.type.endsWith("/roleDefinitions") && resource.name?.includes("auditRoleId"))
    expect(role?.properties.permissions).toMatchObject([{ actions: [], dataActions: [
      "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read",
      "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/add/action",
    ] }])
    expect(resources.find(resource => resource.type.endsWith("/containers") && resource.name?.includes("auditContainer"))?.properties.publicAccess).toBe("None")
    expect(resources.find(resource => resource.type.endsWith("/roleAssignments") && resource.name?.includes("auditAssignmentId"))?.scope).toContain("variables('auditContainer')")
    const readerSetup = readFileSync(new URL("../resources/New-TenuVaultStorage.ps1", import.meta.url), "utf8")
    for (const script of [setup, readerSetup]) {
      expect(script).toContain('$auditContainer = "audit-logs"')
      const definition = script.slice(script.indexOf("function Get-TenuVaultAuditRole"), script.indexOf("return [pscustomobject]@{ Id = $definitionId; Name = $name }"))
      expect(definition).toContain("blobs/add/action")
      expect(definition).not.toMatch(/blobs\/(?:write|delete)/)
      expect(script).toContain("/blobServices/default/containers/$auditContainer")
    }
    expect(runbook).not.toMatch(/-Method\s+"Delete"/i)
  })
})

describe("Invoke-TenuVaultBackup.ps1 type table", () => {
  it("covers every desktop registry type with the same folder, path and read shape", () => {
    for (const type of INTUNE_TYPES.filter(type => ["intune", "conditionalAccess"].includes(moduleForFolder(type.folder)!.module.id))) {
      const row = runbook.split("\n").find((line) => line.includes(`Folder = '${type.folder}'`))
      expect(row, type.folder).toBeTruthy()
      expect(row).toContain(`Path = '${type.path}'`)
      expect(row).toContain(`NameKey = '${type.nameKey}'`)
      expect(row?.includes("DetailValueObject = $true"), type.folder).toBe(type.detailEnvelope?.beta === "valueObject")
      expect(row).toContain(type.expand ? `Expand = '${type.expand}'` : "Expand = $null")
      expect(row).toContain(type.select ? `Select = '${type.select}'` : "Select = $null")
      expect(row).toContain(type.listQuery ? `ListQuery = '${type.listQuery}'` : "ListQuery = $null")
      expect(row).toContain(`AssignmentsFormerlyExpanded = $${type.assignmentsFormerlyExpanded === true ? "true" : "false"}`)
      if (type.listOnly) expect(row).toContain("ListOnly = $true")
      else expect(row).not.toContain("ListOnly")
      if (type.inventory) expect(row).toContain("Inventory = $true")
      else expect(row).not.toContain("Inventory")
      if (type.keep) expect(row).toContain(`Keep = @(${type.keep.map((key) => `'${key}'`).join(",")})`)
      else expect(row).not.toContain("Keep =")
      for (const extra of type.extras ?? []) {
        expect(row, `${type.folder}/${extra.property}`).toContain(`Property = '${extra.property}'`)
        expect(row).toContain(`Template = '${extra.path("{id}")}'`)
        if (extra.each) expect(row).toContain(`Template = '${extra.each.path("{id}", "{entryId}")}'`)
      }
    }
    expect([...runbook.matchAll(/Folder = '/g)]).toHaveLength(INTUNE_TYPES.filter(type => ["intune", "conditionalAccess"].includes(moduleForFolder(type.folder)!.module.id)).length)
  })

  it("mirrors the singleton, the built-in skips and the masked OMA-URI rule", () => {
    const singleton = INTUNE_TYPES.find((type) => type.singleton)!
    expect(singleton.singleton?.id).toBe(COMPLIANCE_SETTINGS_ID)
    for (const key of COMPLIANCE_SETTING_KEYS) expect(runbook).toContain(`'${key}'`)
    for (const skipped of ["Remediations", "AppCategories", "ScopeTags", "RoleDefinitions"]) {
      expect(runbook).toContain(`"${skipped}"`)
      expect(INTUNE_TYPES.find((type) => type.folder === skipped)?.skip).toBeTypeOf("function")
    }
    expect(runbook).toContain("getOmaSettingPlainTextValue")
    expect(runbook).toContain('Set-TvProp $setting "value" "****"')
    expect(runbook).toContain("MaskedSecretItems")
  })
})

describe("Invoke-TenuVaultBackup.ps1 format", () => {
  it("writes plain JSON and never reads Key Vault or the recovery key", () => {
    // The legacy envelope is only recognised, so a sealed earlier backup is skipped, never opened.
    expect(runbook.match(/"TVAZ1`n"/g)).toHaveLength(1)
    expect(runbook).toMatch(/function Test-TvSealedBlob \{[^}]*"TVAZ1`n"/)
    for (const sealing of ["HKDF", "AesGcm", "Decrypt(", "tenuvault-azure-backup-v1", "tenuvault-recovery-key", "vault.azure.net", "application/octet-stream"]) {
      expect(runbook, sealing).not.toContain(sealing)
    }
    expect(runbook).not.toMatch(/Get-TvRequiredVariable "TenuVaultKeyVault"/)
    expect(runbook).not.toMatch(/Set-TvSealedBlob|Protect-TvAzureBlob|Get-TvRecoveryMasterKey/)
    // Every backup container write goes through one helper, as JSON.
    expect(runbook.match(/Invoke-TvHttp -Uri \$target\.Uri -Token \$Token -Method "Put"/g)).toHaveLength(1)
    expect(runbook).toContain('-BodyBytes ([Text.Encoding]::UTF8.GetBytes($Body)) -ContentType "application/json"')
    expect(runbook).toContain('headers["If-None-Match"] = "*"')
  })

  it("flags deployed runbooks that predate support for the latest Intune types", () => {
    const version = RUNBOOK_VERSION
    expect.soft(version).toBe("1.20.0")
    expect.soft(cloudRunbookNeedsUpgrade("1.6.1")).toBe(true)
    expect.soft(cloudRunbookNeedsUpgrade("1.5.0")).toBe(true)
    expect(PLAIN_CLOUD_RUNBOOK).toBe("1.2.0")
    expect(cloudRunbookNeedsUpgrade(version!)).toBe(false)
    expect(cloudRunbookNeedsUpgrade("1.1.0")).toBe(true)
    expect(cloudRunbookNeedsUpgrade("1.0.0")).toBe(true)
    expect(cloudRunbookNeedsUpgrade("0.9.9")).toBe(true)
    expect(cloudRunbookNeedsUpgrade("1.10.0")).toBe(true)
    expect(cloudRunbookNeedsUpgrade("1.11.0")).toBe(false)
    expect(cloudRunbookNeedsUpgrade("2.0.0")).toBe(false)
    expect(cloudRunbookNeedsUpgrade("")).toBe(false)
    expect(cloudRunbookNeedsUpgrade("desktop")).toBe(false)
  })

  it.runIf(Boolean(pwsh))("records a run as manual only with TRIGGER Manual, and every other run as scheduled", () => {
    const path = fileURLToPath(new URL("../resources/runbooks/Invoke-TenuVaultBackup.ps1", import.meta.url))
    // The value is passed as the runbook's own TRIGGER parameter, as the portal's Start pane does.
    const trigger = (value: string | null) => JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-Command", [
      `. '${path.replace(/'/g, "''")}' -LibraryOnly${value === null ? "" : ` -Trigger '${value}'`}`,
      "[Console]::Out.Write((ConvertTo-Json -Compress (Get-TvRunTrigger $Trigger)))",
    ].join("\n")], { encoding: "utf8", timeout: 60_000 })) as { Trigger: string; Warning: string | null }
    // Omitted or empty, as every schedule link starts it: scheduled, exactly as before.
    expect(trigger(null)).toEqual({ Trigger: "scheduled", Warning: null })
    expect(trigger("")).toEqual({ Trigger: "scheduled", Warning: null })
    expect(trigger("Manual")).toEqual({ Trigger: "manual", Warning: null })
    expect(trigger("manual")).toEqual({ Trigger: "manual", Warning: null })
    expect(trigger("Scheduled")).toEqual({ Trigger: "scheduled", Warning: null })
    expect(trigger("Nightly")).toEqual({ Trigger: "scheduled", Warning: "Warning: TRIGGER 'Nightly' is neither Manual nor Scheduled, so this run is recorded as scheduled. Set TRIGGER to Manual for a run started by hand, or leave it empty." })
    // The schedule link passes only TENANTKEY; TRIGGER is optional with an empty default.
    expect(runbook).toContain('    [string]$TenantKey = "",')
    expect(runbook).toContain('    [string]$Trigger = "",')
    expect(runbook).toContain("$runInfo = Get-TvRunTrigger $Trigger")
    expect(runbook.match(/Trigger += \$runTrigger|Trigger = \$runTrigger/g)).toHaveLength(3)
    expect(runbook).toContain("-RunTrigger $runTrigger")
    expect(runbook).not.toContain('Trigger        = "scheduled"')
    expect(runbook).not.toMatch(/startedBy"|TenuVaultAutomationAccountId|management\.azure\.com/)
  }, 60_000)

  it.runIf(Boolean(pwsh))("writes the trigger into the backup's metadata, with a warning line for an invalid value, and never fails the backup", () => {
    const runs = runPlainFixture()
    const trigger = (run: Run) => JSON.parse(run.calls.find((call) => call.method === "Put" && call.uri.endsWith("/metadata.json"))!.body!).Trigger
    expect(trigger(runs[0]!)).toBe("scheduled")
    const [manual, invalid] = [runs[5]!, runs[6]!]
    expect(manual.error).toBeNull()
    expect(trigger(manual)).toBe("manual")
    expect(manual.output!.some((line) => line.startsWith("Warning: TRIGGER"))).toBe(false)
    expect(invalid.error).toBeNull()
    expect(trigger(invalid)).toBe("scheduled")
    expect(invalid.output!.filter((line) => line.startsWith("Warning: TRIGGER 'Nightly'"))).toHaveLength(1)
    // The result note for the watcher carries the same trigger, so its alert names a run started by hand.
    const note = (run: Run) => JSON.parse(run.calls.find((call) => call.method === "Put" && call.uri.includes("/cloud-backup-outcomes/"))!.body!).trigger
    expect(note(runs[0]!)).toBe("scheduled")
    expect(note(manual)).toBe("manual")
    expect(note(invalid)).toBe("scheduled")
    // Early failures carry the trigger into the note as well.
    for (const earlyFailure of runs.slice(1, 3)) expect(note(earlyFailure)).toBe("scheduled")
  }, 60_000)

  it.runIf(Boolean(pwsh))("never lets the optional change report fail a backup, and says when a backup with warnings gets none", () => {
    const [, , , reportFails, warnings] = runPlainFixture()
    // The report step meets an unexpected error: the backup is still recorded as a success.
    expect(reportFails!.error).toBeNull()
    expect(reportFails!.output).toContain("No change report was made: storage listing is unavailable")
    const status = reportFails!.calls.filter((call) => call.method === "Put" && call.uri.endsWith("/cloud-backup-status-11111111.json")).map((call) => JSON.parse(call.body!).LastStatus)
    expect(status).toEqual(["Success"])
    // A backup with warnings gets no report, and the job output says so.
    expect(warnings!.error).toBeNull()
    expect(warnings!.output).toContain("No change report: the backup completed with warnings.")
    const archive = warnings!.calls.find((call) => call.uri.endsWith("/AuditEvents/auditEvents.json"))
    expect(archive?.method).toBe("Put")
    expect(warnings!.calls.filter((call) => call.uri.includes("/intune-backups?") && call.uri.includes("comp=list"))).toHaveLength(1)
  }, 60_000)

  it.runIf(Boolean(pwsh))("sends the result before the report once a run has taken long", () => {
    const run = runPlainFixture().at(-2)!
    const at = (part: string) => run.calls.findIndex((call) => call.method === "Put" && call.uri.includes(part))
    expect(at("/cloud-backup-outcomes/")).toBeGreaterThanOrEqual(0)
    expect(at("/cloud-change-reports/")).toBeGreaterThan(at("/cloud-backup-outcomes/"))
    expect(run.calls.filter((call) => call.method === "Put" && call.uri.includes("/cloud-backup-outcomes/"))).toHaveLength(1)
    expect(JSON.parse(run.calls[at("/cloud-backup-outcomes/")]!.body!)).not.toHaveProperty("comparison")
  })

  it.runIf(Boolean(pwsh))("ends a change report that takes too long and still sends the result", () => {
    const run = runPlainFixture().at(-1)!
    const puts = run.calls.filter((call) => call.method === "Put")
    expect(puts.some((call) => call.uri.includes("/cloud-change-reports/"))).toBe(false)
    expect(run.output!.join("\n")).toContain("so the change report was stopped")
    const note = JSON.parse(puts.find((call) => call.uri.includes("/cloud-backup-outcomes/"))!.body!)
    expect(note.status).toBe("Success")
    expect(note).not.toHaveProperty("comparison")
  })

  it.runIf(Boolean(pwsh))("preserves comparison counts in the bounded outcome note and sends them through the watcher", () => {
    const run = runPlainFixture().at(-3)!
    const report = run.calls.findIndex((call) => call.method === "Put" && call.uri.includes("/cloud-change-reports/"))
    const outcome = run.calls.findIndex((call) => call.method === "Put" && call.uri.includes("/cloud-backup-outcomes/"))
    expect(report).toBeGreaterThanOrEqual(0)
    expect(outcome).toBeGreaterThan(report)
    const body = run.calls[outcome]!.body!
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(4096)
    const note = JSON.parse(body)
    expect(note.status).toBe("Success")
    for (const type of ["deleted", "updated", "created"]) {
      expect(note.comparison[type].count).toBe(5)
      expect(note.comparison[type].items).toHaveLength(1)
    }

    const dir = mkdtempSync(join(tmpdir(), "tv-backup-comparison-"))
    try {
      const blobPath = join(dir, "alerts.json")
      const variablePath = join(dir, "variable.json")
      const outcomePath = join(dir, "outcome.json")
      writeFileSync(blobPath, JSON.stringify({ schema: "tenuvault.watcher-alerts/v1", alerts: [{
        id: "mass", title: "Mass change", eventTypes: ["intune.massChange"], minSeverity: "critical",
        destinations: ["webhook"], delivery: "digest", conditions: null,
        massChange: { deleted: 5, changed: 10, changeTypes: ["updated", "created"] },
      }] }))
      writeFileSync(variablePath, "")
      writeFileSync(outcomePath, body)
      const script = fileURLToPath(new URL("./fixtures/notifications/run-watcher.ps1", import.meta.url))
      const watcher = JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-File", script, "-AlertsBlobPath", blobPath, "-AlertsVariablePath", variablePath, "-BackupOutcomePath", outcomePath], { encoding: "utf8" }))
      expect(watcher.heartbeat.lastError).toBeNull()
      expect(watcher.outcomeConsumed).toBe(true)
      expect(watcher.posts).toHaveLength(1)
      expect(watcher.webhookEnvelopes.map((envelope: string) => JSON.parse(envelope))).toEqual([expect.objectContaining({
        type: "intune.massChange", severity: "critical", occurredAt: note.finishedAt, moreCount: 12,
        summary: "One backup comparison found 5 deleted and 10 changed policies.",
        items: ["deleted", "updated", "created"].map((type) => ({ title: note.comparison[type].items[0].title, detail: type })),
      })])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it.runIf(Boolean(pwsh))("keeps Tunnel references and records unavailable Remote Help without losing coverage", () => {
    const run = runPlainFixture().find(entry => entry.scenario === "tunnel")!
    const saved = (part: string) => JSON.parse(run.calls.find(call => call.method === "Put" && call.uri.includes(part))!.body!)
    expect(saved("/MicrosoftTunnelConfigurations/")).toEqual({ id: "cfg", displayName: "VPN", ipv6Network: null, routeIncludes: ["route"] })
    expect(saved("/MicrosoftTunnelSites/")).toEqual({ id: "site", displayName: "Office", microsoftTunnelConfiguration: { id: "cfg", displayName: "VPN" } })
    expect(saved("/metadata.json")).toMatchObject({
      Status: "Success", Coverage: "Complete", SkippedTypes: ["RemoteHelpSettings"],
      Outcomes: expect.arrayContaining([expect.objectContaining({ Folder: "RemoteHelpSettings", Outcome: "skipped", Cause: "license" })]),
    })
  }, 60_000)

  it.runIf(Boolean(pwsh))("reads Cloud PKI only with opt-in and consent and excludes signing material", () => {
    const runs = runPlainFixture()
    const requests = (run: Run) => run.calls.filter(call => call.uri.includes("/cloudCertificationAuthority"))
    expect(requests(runs[0]!)).toEqual([])
    const missing = runs.find(entry => entry.scenario === "pki-DeviceManagementConfiguration.Read.All")!
    expect(requests(missing)).toEqual([])
    expect(missing.output!.filter(message => message.includes("DeviceManagementCloudCA.Read.All"))).toHaveLength(1)
    const allowed = runs.find(entry => entry.scenario === "pki-DeviceManagementCloudCA.Read.All")!
    expect(requests(allowed)).toHaveLength(2)
    const saved = allowed.calls.find(call => call.method === "Put" && call.uri.includes("/CloudPkiAuthorities/"))!.body!
    expect(JSON.parse(saved)).toMatchObject({ id: "ca", displayName: "Root", certificationAuthorityStatus: "active", validityEndDateTime: "2027-01-01T00:00:00Z" })
    expect(saved).not.toContain("omit")
  }, 60_000)

  it.runIf(Boolean(pwsh))("only reads Windows 365 when opted in and keeps other coverage complete when it is unavailable", () => {
    const runs = runPlainFixture()
    const windows365Requests = (run: Run) => run.calls.filter(call => call.uri.includes("/virtualEndpoint/") || call.uri.includes("/monitoring/alertRules"))
    expect(windows365Requests(runs[0]!)).toEqual([])
    const run = runs.find(entry => entry.scenario === "windows365-unavailable")!
    expect(windows365Requests(run)).toHaveLength(3)
    expect(windows365Requests(run).some(call => call.uri.includes("/monitoring/alertRules"))).toBe(false)
    expect(run.output).toContain("Leaving out Windows 365 alert rules: only a signed-in admin can read this type. Manual backups include it.")
    expect(run.output!.filter(message => message.includes("Windows 365 is not available"))).toHaveLength(1)
    const metadata = JSON.parse(run.calls.find(call => call.method === "Put" && call.uri.endsWith("/metadata.json"))!.body!)
    const folders = ["CloudPcProvisioningPolicies", "CloudPcUserSettings", "CloudPcNetworkConnections"]
    expect(metadata).toMatchObject({ Status: "Success", Coverage: "Complete", Failures: 0, SkippedTypes: folders, AppOnlyExcludedTypes: expect.arrayContaining(["CloudPcAlertRules"]) })
    expect(metadata.Outcomes.filter((outcome: { Folder: string }) => folders.includes(outcome.Folder))).toEqual(folders.map(Folder => expect.objectContaining({ Folder, Outcome: "skipped", Cause: "license" })))
    expect(manifestCoverage(metadata)).toMatchObject({ coverage: "complete", signedInOnly: ["CloudPcAlertRules"], notReadReasons: { CloudPcAlertRules: skipReason("signedIn", { service: "", mode: "app-only", settingsPage: "" }) } })
    const withoutConsent = runs.find(entry => entry.scenario === "windows365-no-consent")!
    expect(windows365Requests(withoutConsent)).toEqual([])
    expect(withoutConsent.output).toContain(WINDOWS_365_CLOUD_PERMISSION)
    expect(withoutConsent.output!.filter(message => message.includes("CloudPC.Read.All"))).toHaveLength(1)
    const skipped = JSON.parse(withoutConsent.calls.find(call => call.method === "Put" && call.uri.endsWith("/metadata.json"))!.body!)
    expect(skipped).toMatchObject({ Status: "Success", Coverage: "Incomplete", Failures: 0, SkippedTypes: folders })
    expect(skipped.Outcomes.filter((outcome: { Folder: string }) => folders.includes(outcome.Folder))).toEqual(folders.map(Folder => expect.objectContaining({ Folder, Outcome: "skipped", Cause: "permission" })))
    const alone = runs.find(entry => entry.scenario === "windows365-only-no-consent")!
    expect(alone.error).toContain("saved no policies")
    expect(JSON.parse(alone.calls.find(call => call.method === "Put" && call.uri.endsWith("/metadata.json"))!.body!)).toMatchObject({ Status: "Failed", Error: WINDOWS_365_CLOUD_PERMISSION, Coverage: "Incomplete" })
    expect(JSON.parse(alone.calls.findLast(call => call.method === "Put" && call.uri.endsWith(cloudStatusBlobName(TENANT, "cloudpc")))!.body!)).toMatchObject({ LastStatus: "Failed" })
    const partial = runs.find(entry => entry.scenario === "windows365-partial")!
    expect(partial.output!.some(message => message.includes("Windows 365 is not available"))).toBe(false)
    const partialMetadata = JSON.parse(partial.calls.find(call => call.method === "Put" && call.uri.endsWith("/metadata.json"))!.body!)
    expect(partialMetadata).toMatchObject({ Status: "Success", Coverage: "Incomplete", Failures: 0, SkippedTypes: [folders[0]] })
    expect(partialMetadata.Outcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ Folder: folders[0], Outcome: "skipped", Cause: "permission" }),
      expect.objectContaining({ Folder: folders[1], Outcome: "saved", Saved: 0 }),
    ]))
  }, 60_000)

  it.runIf(Boolean(pwsh))("puts only plain JSON blobs during a run, records early failures and never calls Key Vault", () => {
    const [run, failed, claimed] = runPlainFixture()
    for (const scenario of [run!, failed!, claimed!]) {
      expect(scenario.calls.some((call) => call.uri.includes("vault.azure.net"))).toBe(false)
      const puts = scenario.calls.filter((call) => call.method === "Put")
      expect(puts.length).toBeGreaterThan(0)
      for (const put of puts) {
        expect(put.contentType, put.uri).toBe("application/json")
        expect(put.body!.startsWith("TVAZ1")).toBe(false)
        expect(() => JSON.parse(put.body!), put.uri).not.toThrow()
      }
    }
    const puts = run!.calls.filter((call) => call.method === "Put")
    const backup = "https://stcontoso.blob.core.windows.net/intune-backups/"
    const names = puts.map((call) => call.uri.replace(/backup-\d{4}-\d{2}-\d{2}-\d{6}/, "backup-<time>"))
    expect(names).toEqual(expect.arrayContaining([
      `${backup}backup-<time>/.tenuvault-owner.json`,
      `${backup}backup-<time>/DeviceConfigurations/Baseline%20Wi-Fi.json`,
      `${backup}backup-<time>/metadata.json`,
      `${backup}cloud-backup-status-11111111.json`,
    ]))
    // The claim comes first and is create-only; the policy file is the Graph object as read.
    expect(names.find((name) => name.startsWith(backup))).toBe(`${backup}backup-<time>/.tenuvault-owner.json`)
    expect(puts.find((call) => call.uri.startsWith(backup))!.ifNoneMatch).toBe("*")
    const policy = JSON.parse(puts.find((call) => call.uri.includes("/DeviceConfigurations/"))!.body!)
    expect(policy).toMatchObject({ id: "cfg-1", displayName: "Baseline Wi-Fi" })
    expect(policy["@odata.context"]).toBeUndefined()
    const metadata = JSON.parse(puts.find((call) => call.uri.endsWith("/metadata.json"))!.body!)
    expect(metadata).toMatchObject({ Status: "Success", RunbookVersion: RUNBOOK_VERSION, Source: "TenuVault Cloud Backup", TenantId: "11111111-2222-3333-4444-555555555555" })
    const archive = JSON.parse(puts.find((call) => call.uri.endsWith("/AuditEvents/auditEvents.json"))!.body!)
    const archiveBody = puts.find((call) => call.uri.endsWith("/AuditEvents/auditEvents.json"))!.body!
    expect(metadata.AuditArchive).toEqual({ ...archive.window, sha256: createHash("sha256").update(archiveBody).digest("hex") })
    expect(archive.value).toEqual([])
    const denied = runPlainFixture().find((entry) => entry.scenario === "archive-denied")!
    expect(denied.output!.join(" ")).toContain("The cloud backup identity needs DeviceManagementApps.Read.All.")
    expect(denied.output!.join(" ")).not.toContain("private Graph message")
    expect(JSON.parse(denied.calls.find((call) => call.method === "Put" && call.uri.includes("/cloud-backup-outcomes/"))!.body!)).toMatchObject({ status: "CompletedWithWarnings", auditArchiveOnlyWarning: true })
    expect(JSON.parse(denied.calls.find((call) => call.method === "Put" && call.uri.includes("/cloud-backup-status-"))!.body!)).toMatchObject({ LastStatus: "CompletedWithWarnings" })
    const recovered = runPlainFixture().find((entry) => entry.scenario === "archive-restored")!
    const recoveredMetadata = JSON.parse(recovered.calls.find((call) => call.method === "Put" && call.uri.endsWith("/metadata.json"))!.body!)
    expect(recoveredMetadata.AuditArchive).toMatchObject({ count: 0 })
    expect(recoveredMetadata).not.toHaveProperty("AuditArchiveWarning")
    const off = runPlainFixture()[5]!
    expect(off.calls.some((call) => call.uri.includes("/deviceManagement/auditEvents"))).toBe(false)
    expect(off.output!.join(" ")).not.toContain("Intune audit")
    expect(JSON.parse(off.calls.find((call) => call.method === "Put" && call.uri.endsWith("/metadata.json"))!.body!)).not.toHaveProperty("AuditArchiveWarning")
    expect(denied.calls.some((call) => call.method === "Put" && call.uri.endsWith("/AuditEvents/auditEvents.json"))).toBe(false)
    const auditFailed = denied.calls.find((call) => call.method === "Put" && call.uri.endsWith("/metadata.json"))
    expect(JSON.parse(auditFailed!.body!)).toMatchObject({ Status: "Success", AuditArchiveWarning: true })
    const status = JSON.parse(puts.find((call) => call.uri.endsWith("/cloud-backup-status-11111111.json"))!.body!)
    expect(parseCloudStatus(status, "11111111-2222-3333-4444-555555555555")).toMatchObject({ lastStatus: "Success", runbookVersion: RUNBOOK_VERSION })
    // A run that fails before any backup write still records why, in the status blob and the note.
    expect(failed!.error).toContain("managed identity token")
    const failedStatus = failed!.calls.find((call) => call.method === "Put" && call.uri.endsWith("/cloud-backup-status-11111111.json"))
    expect(parseCloudStatus(JSON.parse(failedStatus!.body!), "11111111-2222-3333-4444-555555555555")).toMatchObject({ lastStatus: "Failed" })
    expect(failed!.calls.some((call) => call.method === "Put" && call.uri.includes("/tenuvault-backup-results/cloud-backup-outcomes/run-"))).toBe(true)
    expect(failed!.calls.some((call) => call.uri.includes("/intune-backups/backup-"))).toBe(false)
  }, 60_000)

  it.runIf(Boolean(pwsh))("captures a timed out detail read and excludes that type from both comparators", () => {
    const runs = runPlainFixture()
    const baseline = runs[0]!
    const timedOut = runs[9]!
    const manifest = (run: Run) => JSON.parse(run.calls.find(call => call.method === "Put" && call.uri.endsWith("/metadata.json"))!.body!)
    const older = manifest(baseline)
    const newer = manifest(timedOut)
    expect(older.Items["DeviceConfigurations/cfg-1"]).toBeDefined()
    expect(timedOut.calls.filter(call => call.uri.includes("/deviceManagement/deviceConfigurations")).map(call => call.uri))
      .toEqual([expect.stringMatching(/deviceConfigurations$/), expect.stringMatching(/deviceConfigurations\/cfg-1/)])
    expect(timedOut.compared).toMatchObject({ Drifts: [], UnknownTypes: ["DeviceConfigurations"], LegacyReadFailure: false })
    expect(compareBackups(older, newer)).toEqual([])
    expect(comparisonCoverage(older, newer)).toMatchObject({ unknown: ["DeviceConfigurations"], legacyReadFailure: false })
    expect(newer).toMatchObject({ Status: "CompletedWithWarnings", Failures: 1, FailedTypes: ["DeviceConfigurations"], Coverage: "Incomplete" })
    expect(newer.Outcomes).toEqual(expect.arrayContaining([
      { Folder: "DeviceConfigurations", Outcome: "failed", Saved: 0, Error: "Detail call timed out for [redacted]" },
      { Folder: "AutopilotDevices", Outcome: "saved", Saved: 1 },
      { Folder: "CompliancePolicies", Outcome: "saved", Saved: 0 },
    ]))
  }, 60_000)

  it.runIf(Boolean(pwsh)).each([
    [10, "missing value", "Graph returned an invalid policy collection"],
    [11, "null value", "Graph returned an invalid policy collection"],
    [12, "object value", "Graph returned an invalid policy collection"],
    [13, "invalid continuation", "Graph returned an invalid continuation link"],
  ])("marks the type unread when a later page in scenario %i has %s", (index, _case, error) => {
    const run = runPlainFixture()[index]!
    const blobs = writtenBlobs(run)
    const manifest = JSON.parse(blobs.get(`${folderOf(blobs)}/metadata.json`)!)
    expect(run.calls.filter(call => call.uri.includes("/deviceManagement/deviceConfigurations")).map(call => call.uri))
      .toEqual([expect.stringMatching(/deviceConfigurations$/), expect.stringMatching(/deviceConfigurations\?page=2$/)])
    expect(manifest).toMatchObject({ Status: "CompletedWithWarnings", Coverage: "Incomplete", FailedTypes: ["DeviceConfigurations"] })
    expect(manifest.Outcomes).toEqual(expect.arrayContaining([
      { Folder: "DeviceConfigurations", Outcome: "failed", Saved: 0, Error: error },
      { Folder: "CompliancePolicies", Outcome: "saved", Saved: 0 },
    ]))
  }, 60_000)

  it.runIf(Boolean(pwsh))("omits deletions for an unread list but keeps deletions for a valid empty list", () => {
    const runs = runPlainFixture()
    const manifest = (run: Run) => {
      const blobs = writtenBlobs(run)
      return JSON.parse(blobs.get(`${folderOf(blobs)}/metadata.json`)!)
    }
    const baseline = manifest(runs[0]!)
    const malformed = runs[10]!
    const empty = runs[14]!
    const emptyManifest = manifest(empty)
    expect(emptyManifest).toMatchObject({ Status: "Success", Coverage: "Complete" })
    expect(emptyManifest.Outcomes).toContainEqual({ Folder: "DeviceConfigurations", Outcome: "saved", Saved: 0 })
    expect(compareBackups(baseline, emptyManifest)).toHaveLength(1)
    expect(empty.compared?.Drifts).toHaveLength(1)
    expect(compareBackups(baseline, manifest(malformed))).toEqual([])
    expect(malformed.compared).toMatchObject({ Drifts: [], UnknownTypes: ["DeviceConfigurations"], LegacyReadFailure: false })
  }, 60_000)

  it.each(listPages.map((scenario, index) => ({ ...scenario, index })))("validates $name before recording complete coverage on desktop and in PowerShell", async ({ responses, failed, changes, index }) => {
    const configs = "/beta/deviceManagement/deviceConfigurations"
    const autopilot = "/beta/deviceManagement/windowsAutopilotDeviceIdentities"
    const baseline = {
      [configs]: { value: [{ id: "cfg-1", displayName: "Baseline Wi-Fi" }] },
      [autopilot]: { value: [{ id: "ap-1", serialNumber: "SN-0001" }] },
      [`${configs}/cfg-1?$expand=assignments`]: { id: "cfg-1", displayName: "Baseline Wi-Fi", assignments: expandedAssignments.assignments },
      [`${configs}/cfg-2?$expand=assignments`]: { id: "cfg-2", displayName: "Second policy", assignments: [] },
    }
    const folders = ["DeviceConfigurations", "AutopilotDevices", "CompliancePolicySettings"]
    const scope = { excluded: INTUNE_TYPES.filter(type => !folders.includes(type.folder)).map(type => type.folder) }
    const capture = async (routes: Record<string, unknown>) => {
      const desktop = fixture(scriptedGraph(routes))
      const job = await desktop.run({ scope })
      return desktop.manifest(job)
    }
    const before = await capture(baseline)
    const desktop = await capture({ ...baseline, ...responses })
    const differences = compareBackups(before, desktop).map(({ change, id }) => ({ change, id }))
    expect(differences).toEqual(changes)
    expect(desktop.Coverage).toBe(failed ? "Incomplete" : "Complete")
    expect(comparisonCoverage(before, desktop).unknown).toEqual(failed ? [failed] : [])

    if (!pwsh) return
    const runs = runPlainFixture()
    const cloudRun = runs[15 + index]!
    const manifest = (run: Run) => JSON.parse(run.calls.find(call => call.method === "Put" && call.uri.endsWith("/metadata.json"))!.body!)
    const cloud = manifest(cloudRun)
    const cloudBefore = manifest(runs[0]!)
    expect(cloud.Coverage).toBe(desktop.Coverage)
    const unread = (outcomes: Array<{ Folder: string; Outcome: string }>) =>
      outcomes.filter(entry => entry.Outcome === "failed").map(entry => entry.Folder)
    expect(unread(desktop.Outcomes)).toEqual(failed ? [failed] : [])
    expect(unread(cloud.Outcomes)).toEqual(unread(desktop.Outcomes))
    expect(compareBackups(cloudBefore, cloud).map(({ change, id }) => ({ change, id }))).toEqual(differences)
    expect(cloudRun.compared).toMatchObject({ UnknownTypes: failed ? [failed] : [], LegacyReadFailure: false })
    expect(cloudRun.compared?.Drifts.map(drift => drift.configId)).toEqual(differences.map(({ id }) => id))
    if (changes.some(({ change }) => change === "added")) {
      for (const result of [desktop, cloud]) {
        expect(result.Outcomes).toContainEqual({ Folder: "DeviceConfigurations", Outcome: "saved", Saved: 2 })
        expect(Object.keys(result.Items)).toEqual(expect.arrayContaining(["DeviceConfigurations/cfg-1", "DeviceConfigurations/cfg-2"]))
      }
    }
  }, 60_000)

  it.each(["desktop", ...(pwsh ? ["runbook"] : [])])("keeps assignments out of drift when the %s backup cannot validate the policy", async engine => {
    const configs = "/beta/deviceManagement/deviceConfigurations"
    const detail = `${configs}/cfg-1?$expand=assignments`
    const relationship = `${configs}/cfg-1/assignments`
    const snapshot = { id: "cfg-1", displayName: "Baseline Wi-Fi", assignments: expandedAssignments.assignments }
    const file = "DeviceConfigurations/Baseline Wi-Fi.json"
    const folders = ["DeviceConfigurations", "CompliancePolicySettings"]
    const scope = { excluded: INTUNE_TYPES.filter(type => !folders.includes(type.folder)).map(type => type.folder) }
    const capture = async (scenario?: typeof expandedAssignments.cases[number]) => {
      const { list, detail: response, assignments, relationshipPages, relationshipStatus } = scenario ?? {}
      const omitted = relationshipPages || relationshipStatus
      const routes: Record<string, GraphRoute> = {
        [configs]: { value: list ?? [snapshot] },
        [detail]: response ?? (omitted ? { id: snapshot.id, displayName: snapshot.displayName } : { ...snapshot, assignments: assignments ?? snapshot.assignments }),
      }
      for (const [index, entries] of (relationshipPages ?? []).entries()) {
        const path = index === 0 ? relationship : `${relationship}?page=${index + 1}`
        routes[path] = {
          value: entries.map(entry => entry === null ? null : snapshot.assignments[entry]),
          ...(index + 1 < relationshipPages!.length && { "@odata.nextLink": `https://graph.microsoft.com${relationship}?page=${index + 2}` }),
        }
      }
      if (relationshipStatus) routes[relationship] = () => new Response(null, { status: relationshipStatus })
      const desktop = fixture(scriptedGraph(routes))
      const job = await desktop.run({ scope })
      return { manifest: await desktop.manifest(job), policy: await desktop.file(job, file), paths: desktop.requests.map(call => call.path) }
    }
    const cloud = (index: number) => {
      const run = runPlainFixture()[index]!
      const blobs = writtenBlobs(run)
      const folder = folderOf(blobs)
      const policy = blobs.get(`${folder}/${file}`)
      return { manifest: JSON.parse(blobs.get(`${folder}/metadata.json`)!), policy: policy ? JSON.parse(policy) : undefined, compared: run.compared,
        paths: run.calls.filter(call => call.method === "Get" && call.uri.startsWith("https://graph.microsoft.com")).map(call => new URL(call.uri).pathname + new URL(call.uri).search) }
    }
    const before = engine === "desktop" ? await capture() : cloud(0)
    for (const [index, scenario] of expandedAssignments.cases.entries()) {
      const after = engine === "desktop"
        ? await capture(scenario)
        : cloud(16 + listPages.length + index)
      const removed = scenario.removed ?? []
      const unknown = scenario.unread ? ["DeviceConfigurations"] : []
      const changes = compareBackups(before.manifest, after.manifest)
      expect.soft(after.manifest.Coverage, scenario.name).toBe(scenario.unread ? "Incomplete" : "Complete")
      expect.soft(comparisonCoverage(before.manifest, after.manifest).unknown, scenario.name).toEqual(unknown)
      expect.soft(changes.map(change => change.change), scenario.name).toEqual(removed.length ? ["modified"] : [])
      expect.soft(after.policy?.id, scenario.name).toBe(scenario.unread ? undefined : snapshot.id)
      expect.soft(after.policy?.assignments, scenario.name).toEqual(scenario.unread ? undefined : scenario.assignments ?? snapshot.assignments.filter(assignment => !removed.includes(assignment.id)))
      const pages = scenario.relationshipPages?.length ?? (scenario.relationshipStatus ? 1 : 0)
      expect.soft(after.paths.filter(path => path.startsWith(relationship)), scenario.name).toEqual(Array.from({ length: pages }, (_, index) => index === 0 ? relationship : `${relationship}?page=${index + 1}`))
      let rows: DriftRow[]
      if ("compared" in after) {
        expect.soft(after.compared, scenario.name).toMatchObject({ UnknownTypes: unknown })
        expect.soft(after.compared?.Drifts.map(drift => drift.configId), scenario.name).toEqual(removed.length ? ["cfg-1"] : [])
        rows = after.compared?.Drifts.flatMap(drift => drift.changes ?? []) ?? []
      } else {
        rows = changes.length && after.policy ? compareObjects(before.policy, after.policy) : []
      }
      expect.soft(rows.filter(row => row.field.startsWith("assignments[") && row.oldValue?.id && !row.newValue?.id).map(row => row.oldValue?.id), scenario.name).toEqual(removed)
    }
  }, 60_000)

  it.each(["desktop", ...(pwsh ? ["runbook"] : [])])("saves wrapped role assignments and bare role values in the %s backup", async engine => {
    const desktop = engine === "desktop" ? fixture(scriptedGraph(roleDetails)) : undefined
    const job = await desktop?.run({ scope: { excluded: INTUNE_TYPES.filter(type => type.folder !== "RoleDefinitions").map(type => type.folder) } })
    const run = engine === "runbook" ? runPlainFixture().find(result => result.scenario === "role-details") : undefined
    if (engine === "runbook" && !run) throw new Error("The plain runbook fixture did not emit the role details scenario")
    const blobs = run ? writtenBlobs(run) : undefined
    const root = blobs ? folderOf(blobs) : undefined
    const readFile = async (file: string) => {
      if (!blobs) return desktop!.file(job!, file)
      const body = blobs.get(`${root}/${file}`)
      return body ? JSON.parse(body) : undefined
    }
    expect.soft(await readFile("RoleDefinitions/Help desk.json")).toEqual({
      ...roleDetails["/beta/deviceManagement/roleDefinitions/role-1"],
      roleAssignments: [roleDetails["/beta/deviceManagement/roleAssignments/assignment-1"].value],
    })
    expect.soft(await readFile("RoleDefinitions/Object value.json")).toEqual({ ...roleDetails["/beta/deviceManagement/roleDefinitions/role-2"], roleAssignments: [] })
    expect(await readFile("RoleDefinitions/Array value.json")).toEqual({ ...roleDetails["/beta/deviceManagement/roleDefinitions/role-3"], roleAssignments: [] })

    const file = "Help desk.json"
    const key = "RoleDefinitions/role-1"
    const detail = roleDetails["/beta/deviceManagement/roleAssignments/assignment-1"].value
    const snapshot = { ...roleDetails["/beta/deviceManagement/roleDefinitions/role-1"], roleAssignments: [detail] }
    const historical = (member: string) => ({
      Scope: { Included: ["RoleDefinitions"], Excluded: [] },
      Items: { [key]: { file, hash: snapshotHash({ ...snapshot, roleAssignments: [
        { ...detail, members: member, resourceScopes: null, scopeMembers: "scope-member-1", roleScopeTagIds: null },
      ] }) } },
    })
    const manifest = await readFile("metadata.json")
    expect(manifest.Items[key].hash).toBe(snapshotHash(snapshot))
    expect(historical("member-1").Items[key].hash).toBe("nqJCtL/UMTIVAlR3MX8WAX")
    const current = { ...manifest, Items: { [key]: manifest.Items[key] } }
    expect.soft(compareBackups(historical("member-1"), current)).toEqual([])
    expect.soft(compareBackups(current, historical("member-1"))).toEqual([])
    expect(compareBackups(historical("different-member"), current)).toMatchObject([{ id: "role-1", change: "modified" }])
  }, 60_000)

  it.runIf(Boolean(pwsh))("keeps personal identifiers out of cloud detail failure output and outcomes", () => {
    const runs = runPlainFixture()
    const run = runs[15 + listPages.length]!
    const metadata = JSON.parse(run.calls.find(call => call.method === "Put" && call.uri.endsWith("/metadata.json"))!.body!)
    const outcome = metadata.Outcomes.find((entry: { Folder: string }) => entry.Folder === "DeviceConfigurations")
    expect(outcome).toMatchObject({ Outcome: "failed", Status: 400, Error: "HTTP 400" })
    expect(run.output).toContain("Could not back up device configuration profiles: HTTP 400")
    expect(runs[9]!.output).toContain("Could not back up device configuration profiles: Detail call timed out for [redacted]")
    expect(JSON.stringify({ output: run.output, outcome })).not.toMatch(/Private Ada|admin\+lab@|guest_example\.test#EXT#@/i)
  }, 60_000)

  it.runIf(Boolean(pwsh))("saves a list-only type from its list entry, with the desktop snapshot and fingerprint", () => {
    const [run] = runPlainFixture()
    // No detail GET for the device: the list entry is the snapshot.
    expect(run!.calls.some((call) => call.uri.includes("windowsAutopilotDeviceIdentities/"))).toBe(false)
    const type = typeForFolder("AutopilotDevices")!
    const listed = { id: "ap-1", serialNumber: "SN-0001", manufacturer: "Contoso", model: "Laptop 7", groupTag: "Sales", displayName: null, userPrincipalName: "", lastContactedDateTime: "2026-11-01T10:00:00Z", enrollmentState: "enrolled", deviceAccountPassword: "secret", productKey: "PK-1", managedDeviceId: "md-1" }
    const expected = listSnapshot(type, listed)
    const put = run!.calls.find((call) => call.method === "Put" && call.uri.includes("/AutopilotDevices/"))!
    expect(put.uri).toContain("/AutopilotDevices/SN-0001.json")
    const saved = JSON.parse(put.body!)
    expect(saved).toEqual(expected)
    for (const left of ["deviceAccountPassword", "productKey", "managedDeviceId", "lastContactedDateTime", "enrollmentState"]) expect(saved).not.toHaveProperty(left)
    const metadata = JSON.parse(run!.calls.find((call) => call.method === "Put" && call.uri.endsWith("/metadata.json"))!.body!)
    const desktopHash = createHash("sha256").update(JSON.stringify(comparableSnapshot(expected))).digest("base64").slice(0, 22)
    expect(metadata.Items["AutopilotDevices/ap-1"].hash).toBe(desktopHash)
    // Devices are counted under their own folder, not as policies.
    expect(metadata.ItemCounts).toMatchObject({ AutopilotDevices: 1, DeviceConfigurations: 1, CompliancePolicySettings: 1, RemoteHelpSettings: 1, WindowsDataProcessorSettings: 1, TotalPolicies: 4 })
  }, 60_000)

  it.runIf(Boolean(pwsh))("leaves the tenant evidence the app's ownership check needs, in complete, failed and in-flight backups", async () => {
    const [run, , claimed] = runPlainFixture()
    for (const scenario of [run!, claimed!]) {
      const blobs = writtenBlobs(scenario)
      const folder = folderOf(blobs)
      const manifest = JSON.parse(blobs.get(`${folder}/metadata.json`)!)
      const marker = JSON.parse(blobs.get(`${folder}/${BACKUP_OWNER_FILE}`)!)
      expect(typeof manifest.TenantId).toBe("string")
      expect(typeof marker.TenantId).toBe("string")
      expect(manifest.RunId).toBe(marker.RunId)
      // Restore, revert and recreate go through this check: owned by the manifest's tenant, refused for any other.
      const owned = await readOwnedBackup(read(blobs), folder, TENANT.toUpperCase(), "stcontoso")
      expect(owned).toMatchObject({ ok: true, owned: true, metadata: { TenantId: TENANT, Source: "TenuVault Cloud Backup" } })
      expect(await readOwnedBackup(read(blobs), folder, "99999999-2222-3333-4444-555555555555", "stcontoso")).toEqual({ ok: false, status: 403, error: OTHER_TENANT_BACKUP })
      const resolved = await resolveBackupOwnership(async (file) => {
        const body = blobs.get(`${folder}/${file}`)
        return body === undefined ? { kind: "missing" } : { kind: "found", value: JSON.parse(body) }
      }, TENANT)
      expect(resolved.owner).toMatchObject({ kind: "owned", source: "manifest", tenantId: TENANT, runId: manifest.RunId })
    }
    expect(JSON.parse(writtenBlobs(claimed!).get(`${folderOf(writtenBlobs(claimed!))}/metadata.json`)!)).toMatchObject({ Status: "Failed", Error: "HTTP 401" })
    // While a run is still writing, before metadata.json exists, the claim alone places the folder.
    const inFlight = writtenBlobs(run!)
    const folder = folderOf(inFlight)
    inFlight.delete(`${folder}/metadata.json`)
    const resolved = await resolveBackupOwnership(async (file) => {
      const body = inFlight.get(`${folder}/${file}`)
      return body === undefined ? { kind: "missing" } : { kind: "found", value: JSON.parse(body) }
    }, TENANT)
    expect(resolved.owner).toMatchObject({ kind: "owned", source: "marker", tenantId: TENANT })
    expect(await readOwnedBackup(read(inFlight), folder, TENANT, "stcontoso")).toMatchObject({ ok: true, owned: true, metadata: null })
  }, 60_000)

  it("writes the desktop manifest shape and the per tenant status blob", () => {
    for (const field of ["BackupDate", "BackupFolder", "StartTime", "EndTime", "Duration", "DurationSeconds", "ItemCounts", "Status", "RunbookVersion", "BackupFormat", "Source", "TenantId", "Trigger", "RunId", "Scope", "Failures", "SkippedTypes", "FailedTypes", "AuthMode", "Items"]) {
      expect(runbook, field).toContain(field)
    }
    expect(runbook).toContain('"TenuVault Cloud Backup"')
    expect(runbook).toContain(".tenuvault-owner.json")
    expect(cloudStatusBlobName("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")).toBe("cloud-backup-status-aaaaaaaa.json")
    expect(runbook).toContain('$script:StatusBlobPrefix = "cloud-backup-status-"')
  })

  it("hashes with the desktop parser and ordinal key order, not ConvertFrom-Json dates or culture sort", () => {
    expect(runbook).toContain("System.Text.Json.JsonDocument")
    expect(runbook).toContain("[StringComparer]::Ordinal")
  })

  it("reads with a managed identity and deletes nothing", () => {
    expect(runbook).toContain("IDENTITY_ENDPOINT")
    expect(runbook).toContain("https://graph.microsoft.com/beta")
    expect(runbook).not.toMatch(/Method\s+"(Delete|Post|Patch)"/)
    expect(runbook).not.toMatch(/Get-AutomationVariable -Name \$Name/)
  })
})

describe("Secondary cloud backup copies", () => {
  it.runIf(Boolean(pwsh))("copies one complete folder, verifies paged listings and reports copy failures as backup warnings", () => {
    const script = fileURLToPath(new URL("./fixtures/cloud-backup/plain-run.ps1", import.meta.url))
    const runs = execFileSync(pwsh!, ["-NoProfile", "-File", script, "-SecondaryCopyTests"], { encoding: "utf8", timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })
      .trim().split(/\r?\n/).map((line) => JSON.parse(line) as Run & { scenario: string; copyAttempts: number })
    expect(runs.map((run) => run.scenario)).toEqual(["verified", "denied", "wrong-size", "primary-warnings", "data-retry", "manifest-retry", "owner-retry", "manifest-denied", "malformed", "no-time", "slow-retry", "profile", "audit", "audit-changed", "audit-leftover", "audit-late", "audit-ca-only", "audit-manifest-lost", "audit-policy-lost", "audit-clock-ahead", "off"])
    // A lost answer for the claim or the manifest does not turn a complete copy into a failed one.
    for (const name of ["manifest-retry", "owner-retry"]) {
      const run = runs.find((entry) => entry.scenario === name)!
      expect(run).toMatchObject({ error: null, copyAttempts: 2 })
      expect(run.output!.join("\n")).toContain("Secondary backup copy verified.")
    }
    // Without a confirmed archive the policies are saved and copied, and a leftover file never reaches the copy.
    for (const [name, reads] of [["audit-leftover", true], ["audit-late", false], ["audit-ca-only", false]] as const) {
      const run = runs.find((entry) => entry.scenario === name)!
      expect(run.error, name).toBeNull()
      const manifest = JSON.parse(run.calls.find((call) => call.uri.startsWith(BACKUP_CONTAINER_URL) && call.uri.endsWith("/metadata.json"))!.body!)
      expect(manifest, name).toMatchObject({ Status: "Success" })
      expect(manifest, name).not.toHaveProperty("AuditArchive")
      expect("AuditArchiveWarning" in manifest, name).toBe(name !== "audit-ca-only")
      expect(run.output!.join("\n"), name).toContain("Secondary backup copy verified.")
      expect(run.calls.some((call) => call.uri.includes("/deviceManagement/auditEvents?")), name).toBe(reads)
      expect(run.calls.some((call) => call.uri.includes("stcontosorecovery") && call.uri.includes("auditEvents.json")), name).toBe(false)
    }
    // The archive is there, but the backup that should name it failed: retention still knows the file.
    const lost = runs.find((entry) => entry.scenario === "audit-manifest-lost")!.calls.filter((call) => call.method === "Put" && call.uri.startsWith(BACKUP_CONTAINER_URL) && call.uri.endsWith("/metadata.json"))
    const failed = JSON.parse(lost.at(-1)!.body!)
    expect(failed).toMatchObject({ Status: "Failed", AuditArchiveWarning: true })
    expect(failed).not.toHaveProperty("AuditArchive")
    // The archive ends at Microsoft's time when the clock of the worker is ahead.
    const ahead = runs.find((entry) => entry.scenario === "audit-clock-ahead")!
    const shifted = JSON.parse(ahead.calls.find((call) => call.method === "Put" && call.uri.startsWith(BACKUP_CONTAINER_URL) && call.uri.endsWith("/metadata.json"))!.body!)
    expect(shifted).toMatchObject({ Status: "Success", AuditArchiveClockAhead: true })
    expect(shifted).not.toHaveProperty("AuditArchivePartial")
    expect(Date.now() - Date.parse(shifted.AuditArchive.to)).toBeGreaterThan(3 * 60 * 60_000 - 1000)
    expect(ahead.output!.join("\n")).toContain("clock is ahead of Microsoft's time")
    // The archive never makes up for a missing policy.
    const short = runs.find((entry) => entry.scenario === "audit-policy-lost")!
    expect(short.output!.join("\n")).toContain("does not match the completed backup")
    expect(short.output!.join("\n")).not.toContain("Secondary backup copy verified.")
    for (const run of runs.filter((entry) => !["manifest-retry", "owner-retry", "audit-leftover", "audit-late", "audit-ca-only", "audit-manifest-lost", "audit-policy-lost", "audit-clock-ahead"].includes(entry.scenario))) {
      const profile = run.scenario === "profile"
      const verified = run.scenario === "verified" || run.scenario === "data-retry" || run.scenario === "audit" || profile
      const primaryWarnings = run.scenario === "primary-warnings"
      const malformed = run.scenario === "malformed"
      const off = run.scenario === "off"
      const noTime = run.scenario === "no-time"
      const skipped = primaryWarnings || malformed || noTime
      const copy = verified ? "Verified" : primaryWarnings ? "Skipped" : off ? undefined : "Failed"
      const statusName = primaryWarnings || copy === "Failed" ? "CompletedWithWarnings" : "Success"
      const slowRetry = run.scenario === "slow-retry"
      expect(run.copyAttempts).toBe(run.scenario === "data-retry" ? 2 : slowRetry ? 1 : 0)
      expect(run.error).toBeNull()
      const manifest = run.calls.find((call) => call.uri.startsWith(BACKUP_CONTAINER_URL) && call.uri.endsWith("/metadata.json"))!
      expect(JSON.parse(manifest.body!)).toMatchObject({ Status: primaryWarnings ? "CompletedWithWarnings" : "Success" })
      const status = run.calls.find((call) => call.uri.endsWith(cloudStatusBlobName(TENANT, profile ? "daily" : undefined)) && call.method === "Put")!
      const rawStatus = JSON.parse(status.body!)
      const parsedStatus = parseCloudStatus(rawStatus, TENANT)!
      expect(parsedStatus.lastStatus).toBe(statusName)
      // Regular and profile runs share one blob for the last copy, so neither hides the other's result.
      const copyWrites = run.calls.filter((call) => call.uri.endsWith(cloudCopyStatusBlobName(TENANT)) && call.method === "Put")
      expect(copyWrites).toHaveLength(off ? 0 : 1)
      const lastCopy = off ? null : parseSecondaryCopy(JSON.parse(copyWrites[0]!.body!), TENANT)
      if (off || malformed) {
        expect(lastCopy).toBeNull()
        expect(run.output!.join("\n").includes("must name a container in a separate storage account")).toBe(malformed)
      } else {
        expect(lastCopy).toMatchObject({ storageAccount: "stcontosorecovery", container: "backup-copies", result: copy, lastRunAt: rawStatus.LastRunAt })
      }
      const note = run.calls.find((call) => call.uri.includes("/cloud-backup-outcomes/"))!
      const outcome = parseCloudOutcome(JSON.parse(note.body!), TENANT)!
      expect(outcome.secondaryCopy).toBe(copy)
      const alert = cloudOutcomeEvent(outcome, TENANT, "Contoso")
      expect(alert.type).toBe(statusName === "Success" ? "backup.succeeded" : "backup.warning")
      if (copy === "Failed") {
        expect(outcome.failures).toBe(0)
        expect(alert.summary).toContain("secondary copy could not be verified")
        expect(run.output!.join("\n")).toContain(run.scenario === "wrong-size" ? "blob names or sizes differ" : run.scenario === "audit-changed" ? "the Intune audit archive differs" : malformed ? "separate storage account" : noTime || slowRetry ? "the second copy was stopped" : "HTTP 403")
      }
      const secondary = run.calls.filter((call) => call.uri.includes("stcontosorecovery.blob.core.windows.net"))
      const copies = secondary.filter((call) => call.method === "Put")
      if (skipped || off) expect(secondary).toHaveLength(0)
      else {
        expect(run.calls.indexOf(copies[0]!)).toBeGreaterThan(run.calls.indexOf(manifest))
        expect(copies[0]!.uri).toMatch(/\/\.tenuvault-owner\.json$/)
        expect(copies.every((call) => call.ifNoneMatch === "*")).toBe(true)
      }
      if (verified || run.scenario === "manifest-denied") {
        expect(secondary.filter((call) => call.uri.includes("&marker=page%2B2"))).toHaveLength(1)
        expect(secondary.at(-2)!.method).toBe("Get")
        expect(secondary.at(-1)!.uri).toMatch(/\/metadata\.json$/)
        expect(run.calls.indexOf(status)).toBeGreaterThan(run.calls.indexOf(secondary.at(-1)!))
      } else expect(copies.some((call) => call.uri.endsWith("/metadata.json"))).toBe(false)
    }
  }, 60_000)

  it.runIf(Boolean(pwsh))("validates the target and assigns the same managed identity to the secondary container across subscriptions", () => {
    const script = fileURLToPath(new URL("./fixtures/cloud-backup/setup-upgrade.ps1", import.meta.url))
    type Setup = { scenario: string; error: string | null; actions: string[]; assignment: object | null; subscriptionAfter: string; primary: string; saved: string; writes: string[]; output: string[]; assignmentAttempts: number; secondaryPrincipals: string[]; copyRole: { id: string; roleName: string; assignableScopes: string[]; permissions: Array<{ actions: string[]; dataActions: string[] }> } | null }
    const rows = execFileSync(pwsh!, ["-NoProfile", "-File", script, "-SecondaryCopyTests"], { encoding: "utf8", timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })
      .trim().split(/\r?\n/).map((line) => JSON.parse(line) as Setup)
    const run = (name: string) => rows.find((row) => row.scenario === name)!
    const copyRole = run("default").copyRole!
    // Create and read only: the backup identity can neither overwrite nor delete the copies.
    expect(copyRole.permissions).toEqual([{ actions: [], notActions: [], notDataActions: [], dataActions: [
      "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read",
      "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/add/action",
    ] }])
    expect(copyRole.assignableScopes).toEqual(["/subscriptions/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/resourceGroups/rg-copy"])
    for (const [name, container] of [["default", "intune-backups"], ["custom", "backup-copies"]] as const) {
      const row = run(name)
      expect(row.error).toBeNull()
      expect(row.assignment).toEqual({
        Subscription: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        ObjectId: "00000000-0000-0000-0000-00000000aaaa", ObjectType: "ServicePrincipal",
        Scope: `/subscriptions/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/resourceGroups/rg-copy/providers/Microsoft.Storage/storageAccounts/stcontosorecovery/blobServices/default/containers/${container}`,
        RoleDefinitionId: copyRole.id,
      })
      expect(row.actions).toContain(`create ${container} with access None`)
      expect(row.actions).toContain("create copy role")
      expect(row.saved).toBe((row.assignment as { Scope: string }).Scope)
      expect(parseCloudSetup(row.output.join("\n"))).toMatchObject({ secondaryStorageAccount: "stcontosorecovery", secondaryContainer: container })
    }
    expect(rows.every((row) => row.subscriptionAfter === "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee")).toBe(true)
    expect(run("rerun").actions).not.toContain("grant secondary")
    expect(run("omitted").saved).toBe(run("custom").saved)
    expect(run("omitted").writes).not.toContain("TenuVaultSecondaryStorage-11111111")
    expect(run("disable").saved).toBe("off")
    expect(parseCloudSetup(run("disable").output.join("\n"))).not.toHaveProperty("secondaryContainer")
    expect(run("denied")).toMatchObject({ error: expect.stringContaining("-AllowSecondaryDeleteRole"), assignment: null })
    expect(run("denied").writes).not.toContain("TenuVaultSecondaryStorage-11111111")
    expect(run("fallback").assignment).toMatchObject({ RoleDefinitionId: "ba92f5b4-2d11-453d-a403-e96b0029c9fe" })
    expect(run("fallback").output.join("\n")).toContain("This role can overwrite and delete blobs")
    for (const name of ["fallback-omitted", "fallback-rerun"]) {
      expect(run(name).error).toBeNull()
      expect(run(name).output.join("\n")).toContain("Remove-AzRoleAssignment -ObjectId '00000000-0000-0000-0000-00000000aaaa' -RoleDefinitionId 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'")
    }
    expect(run("fallback-rerun").assignment).toMatchObject({ RoleDefinitionId: copyRole.id })
    // A hybrid worker can supply the token of another identity, so both get access.
    expect(run("two-identities")).toMatchObject({ error: null, secondaryPrincipals: ["00000000-0000-0000-0000-00000000aaaa", "00000000-0000-0000-0000-00000000bbbb"] })
    expect(run("propagation")).toMatchObject({ error: null, assignmentAttempts: 3 })
    expect(run("propagation").actions.filter((action) => action.startsWith("retry"))).toEqual(["retry after 2s", "retry after 4s"])
    expect(run("missing-role-definition-write")).toMatchObject({ error: expect.stringContaining("Missing: Microsoft.Authorization/roleDefinitions/write"), assignment: null, actions: [] })
    expect(run("missing-role-definition-write").error).toContain("TenuVault Copy Writer role")
    expect(run("container-forbidden")).toMatchObject({ error: "Forbidden reading secondary container", assignment: null })
    expect(run("container-forbidden").actions).not.toContain("create intune-backups with access None")
    expect(run("unexpected")).toMatchObject({ error: "The TenuVault Copy Writer role could not be created (Azure status 500).", assignment: null })
    expect(run("public-container")).toMatchObject({ error: expect.stringContaining("allows anonymous access"), assignment: null })
    expect(run("public-container").writes).not.toContain("TenuVaultSecondaryStorage-11111111")
    // An account that was a primary target before keeps the overwriting role until an administrator removes it.
    expect(run("former-primary")).toMatchObject({ error: null, assignment: { RoleDefinitionId: copyRole.id } })
    expect(run("former-primary").output.join("\n")).toContain("Remove-AzRoleAssignment -ObjectId '00000000-0000-0000-0000-00000000aaaa' -RoleDefinitionId 'former-writer-role'")
    expect(run("former-primary").output.join("\n")).toContain("also has 'Storage Blob Data Contributor' at /subscriptions/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/resourceGroups/rg-copy")
    expect(run("default").output.join("\n")).not.toContain("Remove-AzRoleAssignment")
    expect(run("default").output.join("\n")).not.toContain("also has")
    expect(run("saved-is-primary")).toMatchObject({ error: expect.stringContaining("would now be the primary storage account"), actions: [] })
    // A rerun without the secondary parameters checks the saved container and gives a new identity access.
    expect(run("saved-public")).toMatchObject({ error: expect.stringContaining("allows anonymous access"), actions: [] })
    // The limits of the second copy apply to a saved target too, and turning it off is always possible.
    expect(run("saved-data-lake")).toMatchObject({ error: expect.stringContaining("primary storage account has a hierarchical namespace"), actions: [] })
    expect(run("data-lake").error).toContain("secondary storage account has a hierarchical namespace")
    expect(run("off-data-lake")).toMatchObject({ error: null, saved: "off" })
    expect(run("saved-copy-data-lake")).toMatchObject({ error: expect.stringContaining("storage account of the second copy has a hierarchical namespace"), actions: [] })
    // An unreadable account does not hide that the container is public.
    expect(run("saved-account-forbidden")).toMatchObject({ error: expect.stringContaining("allows anonymous access"), actions: [] })
    // A refused new second copy leaves the primary account as it is, or it would be its own second copy.
    expect(run("move")).toMatchObject({ error: null, primary: "stcontoso", saved: expect.stringContaining("/stcontosorecovery/") })
    expect(run("move").writes.indexOf("TenuVaultSecondaryStorage-11111111")).toBeLessThan(run("move").writes.indexOf("TenuVaultStorageAccount-11111111"))
    // Nor does the backup identity get the role that overwrites on what is still the second copy.
    expect(run("move-denied").actions.filter((action) => action.startsWith("grant") && action !== "grant audit-logs")).toEqual([])
    expect(run("move").actions.indexOf("grant secondary")).toBeLessThan(run("move").actions.indexOf("grant intune-backups"))
    expect(run("move-denied")).toMatchObject({ error: expect.any(String), primary: "stcontosoold", saved: expect.stringContaining("/stcontoso/") })
    // A declined change of the second copy is no different from a refused one.
    for (const [name, reason] of [["move-declined", "still goes to 'stcontoso'"], ["move-unread", "could not be read back"]] as const) {
      expect(run(name)).toMatchObject({ error: expect.stringContaining(reason), primary: "stcontosoold" })
      expect(run(name).actions, name).not.toContain("grant intune-backups")
    }
    expect(run("move-off")).toMatchObject({ error: null, primary: "stcontoso", saved: "off" })
    // A profile can be removed whatever became of the second copy.
    expect(run("remove-profile-public")).toMatchObject({ error: null })
    for (const name of ["profile-target", "profile-off"]) expect(run(name)).toMatchObject({ error: expect.stringContaining("without -Profile"), actions: [], writes: [] })
    expect(run("saved-new-identity")).toMatchObject({ error: null, secondaryPrincipals: ["00000000-0000-0000-0000-00000000bbbb"] })
    expect(run("saved-new-identity").writes).not.toContain("TenuVaultSecondaryStorage-11111111")
    // The first listing failed, so setup went on and says so at the end.
    expect(run("saved-is-primary-unread").error).toBeNull()
    expect(run("saved-is-primary-unread").output.join("\n")).toContain("so every second copy will fail")
    // Declining the grant for one identity cannot be answered here, so the rule is read from the script.
    expect(setup).toContain("$secondaryReady = $granted.Count -gt 0 -and $granted -notcontains $false")
    for (const name of ["bad-id", "bad-container", "container-only", "same-account", "different-tenant", "data-lake"]) {
      expect(run(name)).toMatchObject({ error: expect.any(String), assignment: null, actions: [] })
    }
  }, 60_000)
})

describe("New-TenuVaultCloudBackup.ps1", () => {
  const setupLookup = (scenario: string) => {
    const script = fileURLToPath(new URL("./fixtures/cloud-backup/setup-lookup.ps1", import.meta.url))
    const output = execFileSync(pwsh!, ["-NoProfile", "-File", script, "-Scenario", scenario], { encoding: "utf8" })
    return JSON.parse(output.split(/\r?\n/).find((line) => line.startsWith("{"))!) as {
      error: string | null; lookups: string[]; writes: string[]; warnings: string[]
    }
  }

  it.runIf(Boolean(pwsh))("reports Azure lookup errors before any setup writes", () => {
    for (const [scenario, lookup, detail] of [
      ["StorageAuth", "storage account 'stbackupfixture'", "Your Azure credentials have not been set up or have expired"],
      ["StorageListDenied", "storage accounts in the subscription", "AuthorizationFailed"],
      ["RoleAuth", "role definition", "SharedTokenCacheCredential authentication unavailable"],
      ["AutomationAuth", "Automation account", "SharedTokenCacheCredential authentication unavailable"],
      ["GroupAuth", "resource group", "AuthorizationFailed"],
      ["PolicyAuth", "the management policy", "Forbidden"],
      ["IdentityAuth", "the managed identity", "AuthorizationFailed"],
    ] as const) {
      const result = setupLookup(scenario)
      expect(result.error).toContain(`Could not read ${lookup}`)
      expect(result.error).toContain(detail)
      expect(result.error).toContain("Run Connect-AzAccount -Tenant 11111111-2222-3333-4444-555555555555")
      expect(result.error).toContain("Nothing was written.")
      expect(result.writes).toEqual([])
      if (scenario === "StorageAuth") expect(result.lookups).toEqual(["storage by name"])
    }
  }, 60_000)

  it.runIf(Boolean(pwsh))("preserves create-first guidance when storage is missing from the subscription", () => {
    expect(setupLookup("Missing")).toEqual({
      error: "Storage account 'stbackupfixture' was not found in this subscription. Create it first, for example with New-TenuVaultStorage.ps1. Nothing was written.",
      lookups: ["storage by name", "storage list"],
      writes: [],
      warnings: [],
    })
  })

  it.runIf(Boolean(pwsh))("checks storage role permissions in the group found by subscription-wide lookup", () => {
    expect(setupLookup("OtherGroup")).toEqual({
      error: null,
      lookups: [
        "storage by name", "storage list",
        "/subscriptions/demo/resourceGroups/rg-storage/providers/Microsoft.Authorization/permissions?api-version=2015-07-01",
      ],
      writes: [],
      warnings: [],
    })
  })

  it.runIf(Boolean(pwsh)).each(["GroupMissing", "PolicyMissing", "PolicyCodeOnly"])(
    "continues setup without warnings when a resource is absent (%s)",
    (scenario) => {
      expect(setupLookup(scenario)).toMatchObject({
        error: null,
        writes: ["create resource group", "create Automation account"],
        warnings: [],
      })
    },
  )

  it.runIf(Boolean(pwsh))("continues to identity assignment when the ARM resource lookup returns 404", () => {
    expect(setupLookup("IdentityMissing")).toMatchObject({
      error: "Stopped after identity assignment was requested",
      writes: ["assign system identity"],
    })
  })

  it("grants only the read roles, behind the same device inventory decision", () => {
    for (const role of ["DeviceManagementConfiguration.Read.All", "DeviceManagementApps.Read.All", "DeviceManagementServiceConfig.Read.All", "DeviceManagementScripts.Read.All", "DeviceManagementRBAC.Read.All"]) {
      expect(setup).toContain(`"${role}"`)
    }
    expect(setup).toContain('if ($IncludeDeviceCategories) { $graphRoleNames += "DeviceManagementManagedDevices.Read.All" }')
    // AppRoleAssignment.ReadWrite.All is the Global Administrator's own delegated scope for
    // granting; no DeviceManagement write role may ever be assigned to the identity.
    expect(setup).not.toMatch(/DeviceManagement\w*\.ReadWrite/)
    expect(setup).toContain("DeviceCategories,DeviceCleanupRules")
  })

  it.runIf(Boolean(pwsh))("links each weekly time and removes extra links on monthly and hourly reruns", () => {
    const script = fileURLToPath(new URL("./fixtures/cloud-backup/setup-upgrade.ps1", import.meta.url))
    type Setup = { schedules: Record<string, unknown>; links: Record<string, unknown>; output: string[] }
    const [weekly, monthly, hourly] = execFileSync(pwsh!, ["-NoProfile", "-File", script, "-FlexibleSchedules"], { encoding: "utf8" })
      .trim().split(/\r?\n/).map(line => JSON.parse(line) as Setup)
    const base = "TenuVaultBackup-11111111"
    const names = [base, `${base}-2`, `${base}-3`, `${base}-4`]
    expect(Object.keys(weekly!.links).sort()).toEqual(names)
    expect(names.map(name => weekly!.schedules[name])).toEqual(["02:00", "08:00", "14:00", "20:00"]
      .map(time => expect.objectContaining({ time, weekInterval: 1, weekdays: ["Monday", "Friday"] })))
    expect(parseCloudSetup(weekly!.output.join("\n"))).toMatchObject({ times: ["02:00", "08:00", "14:00", "20:00"], weekdays: [1, 5], linked: true })
    expect(weekly!.output).toContain(`  Schedule:            Weekly on Monday, Friday at 02:00, 08:00, 14:00, 20:00 UTC ('${base}')`)
    expect(Object.keys(monthly!.links)).toEqual([base])
    expect(Object.keys(monthly!.schedules)).toEqual([base])
    expect(monthly!.schedules[base]).toMatchObject({ time: "03:00", monthInterval: 1, monthDays: ["LastDay"] })
    expect(parseCloudSetup(monthly!.output.join("\n"))).toMatchObject({ frequency: "monthly", monthDay: -1 })
    expect(monthly!.output).toContain(`  Schedule:            Monthly on the last day at 03:00 UTC ('${base}')`)
    expect(Object.keys(hourly!.links)).toEqual([base])
    expect(hourly!.schedules[base]).toMatchObject({ hourInterval: 6, time: expect.stringMatching(/^(01|07|13|19):20$/) })
    expect(parseCloudSetup(hourly!.output.join("\n"))).toMatchObject({ frequency: "interval", intervalHours: 6, time: "07:20" })
    expect(hourly!.output).toContain(`  Schedule:            Every 6 hours from 07:20 UTC ('${base}')`)
  })

  it.runIf(Boolean(pwsh))("isolates profile links and removes all numbered schedules for the selected scope", () => {
    const script = fileURLToPath(new URL("./fixtures/cloud-backup/setup-upgrade.ps1", import.meta.url))
    type Setup = {
      schedules: Record<string, unknown>; links: Record<string, unknown>; variables: Record<string, string>
      statusDeletes: string[]; output: string[]
    }
    const [normal, hourly, weekly, monthly, returnedToSandbox, removed, tenantRemoved] = execFileSync(
      pwsh!, ["-NoProfile", "-File", script, "-ProfileSchedules"], { encoding: "utf8", timeout: 30_000 },
    ).trim().split(/\r?\n/).map(line => JSON.parse(line) as Setup)
    const base = "TenuVaultBackup-11111111"
    const profile = `${base}-scoped`
    const profileNames = [profile, `${profile}-2`, `${profile}-3`, `${profile}-4`]
    const profileGap = "TenuVaultProfileMaxGapHours-11111111-scoped"
    const profileFolders = "TenuVaultProfileFolders-11111111-scoped"
    const preservedLinks = { ...normal!.links, [`${base}-hourly`]: { TenantKey: "11111111", BackupProfile: "hourly", RunOn: "test-worker" } }
    expect(hourly!.links).toEqual(preservedLinks)
    expect(hourly!.variables["TenuVaultProfileMaxGapHours-11111111-hourly"]).toBe("6")
    expect(weekly!.links).toEqual({
      ...preservedLinks,
      ...Object.fromEntries(profileNames.map(name => [name, { TenantKey: "11111111", BackupProfile: "scoped" }])),
    })
    expect(weekly!.variables[profileGap]).toBe("78")
    expect(monthly!.links).toEqual({ ...preservedLinks, [profile]: { TenantKey: "11111111", BackupProfile: "scoped", RunOn: "test-worker" } })
    expect(returnedToSandbox!.links).toEqual(weekly!.links)
    expect(monthly!.schedules[profile]).toMatchObject({ monthInterval: 1, monthDays: ["LastDay"] })
    expect(monthly!.variables[profileGap]).toBe("744")
    for (const [result, name] of [[hourly!, "hourly"], [weekly!, "scoped"], [monthly!, "scoped"]] as const) {
      expect(result.output).toContain(`Backup profile '${name}' runs in Azure; nothing to paste into TenuVault.`)
      expect(parseCloudSetup(result.output.join("\n"))).toBeNull()
    }
    expect(removed!.links).toEqual(preservedLinks)
    expect(Object.keys(removed!.schedules).sort()).toEqual(Object.keys(preservedLinks).sort())
    expect(removed!.variables).not.toHaveProperty(profileGap)
    expect(removed!.variables).not.toHaveProperty(profileFolders)
    expect(removed!.statusDeletes).toEqual(["cloud-backup-status-11111111-scoped.json"])
    expect(Object.keys(tenantRemoved!.links)).toEqual(["TenuVaultBackup-22222222-other"])
    expect(Object.keys(tenantRemoved!.schedules)).toEqual(["TenuVaultBackup-22222222-other"])
    expect(tenantRemoved!.variables).toEqual({ "TenuVaultProfileFolders-22222222-other": "CompliancePolicies" })
    expect(tenantRemoved!.output).toContain("All backup profile schedules, links and variables for this tenant were also removed.")
  })

  it.runIf(Boolean(pwsh))("rounds up the longest profile schedule gap including the wraparound", () => {
    const script = fileURLToPath(new URL("./fixtures/cloud-backup/setup-upgrade.ps1", import.meta.url))
    const result = execFileSync(pwsh!, ["-NoProfile", "-File", script, "-ProfileGaps"], { encoding: "utf8" })
    expect(JSON.parse(result)).toEqual([6, 24, 17, 7, 168, 89, 744])
  })

  it("adds profile parameters only for profile links and grants no Automation account role", () => {
    expect(setup).toContain("$linkParameters = @{ TenantKey = $tenantKey }")
    expect(setup).toContain("-ScheduleName $name -Parameters $linkParameters | Out-Null")
    expect(setup).toContain("$linkParameters.BackupProfile = $BackupProfile")
    expect(setup.match(/Register-AzAutomationScheduledRunbook/g)).toHaveLength(1)
    expect(setup).not.toMatch(/Trigger\s*=|TenuVaultScheduleSetsTrigger|TenuVaultAutomationAccountId|acdd72a7-3385-48ef-bd42-f606fba81ae7|RoleName "Reader"|automationAccountId/)
    // The test run it prints is started by hand; the hint depends on the published runbook (tested below).
    expect(setup).toContain("Write-TenuVaultTestRunHint -Runbook $runbook")
    expect(setup).toContain('$plainRunbookVersion = "1.2.0"')
    expect(setup).toContain('$triggerRunbookVersion = "1.4.0"')
  })

  it("creates no Key Vault, asks for no recovery key and refuses to guess about alerting", () => {
    for (const keyVault of ["Read-Host", "-AsSecureString", "Az.KeyVault", "New-AzKeyVault", "Set-AzKeyVaultSecret", "Get-AzKeyVaultSecret", "Key Vault Secrets", "tenuvault-recovery-key", "$KeyVaultName", "keyVault="]) {
      expect(setup, keyVault).not.toContain(keyVault)
    }
    expect(setup).not.toMatch(/\[string\]\$RecoveryKey/)
    expect(setup).not.toContain('Set-TenuVaultAutomationVariable -Name "TenuVaultKeyVault')
    expect(setup).toContain("-NoFailureAlert")
    expect(setup).toContain("Decide how failed cloud backups will be noticed")
  })

  it("upgrades an older setup in place and names its Key Vault for deletion", () => {
    expect(setup).toContain('$legacyKeyVaultVariable = "TenuVaultKeyVault-$tenantKey"')
    // A rerun drops the variable the runbook no longer reads, after the current variables are written.
    const removal = setup.indexOf("Remove-TenuVaultLegacyKeyVaultVariable -Runbook $runbook")
    expect(removal).toBeGreaterThan(setup.indexOf('-Name "TenuVaultAppOnlyExcluded-$tenantKey"'))
    expect(removal).toBeGreaterThan(setup.indexOf("$runbook = Publish-TenuVaultRunbook"))
    expect(setup).toContain("Publish-AzAutomationRunbook")
    // -Remove deletes it too and, like a rerun, names the old vault before it is gone.
    expect(setup).toContain("foreach ($name in (Get-TenuVaultRemovalVariables $listed))")
    expect(setup).toContain("if ($removing) {\n    Remove-TenuVaultCloudBackupSetup\n    return\n}")
    const removeMode = setup.slice(setup.indexOf("function Remove-TenuVaultCloudBackupSetup"), setup.indexOf("function Assert-TenuVaultAuthorizationActions"))
    expect(removeMode.indexOf("$legacyKeyVaults = Get-TenuVaultLegacyKeyVaults")).toBeLessThan(removeMode.indexOf("Remove-AzAutomationVariable"))
    expect(removeMode).toContain("Write-TenuVaultLegacyKeyVaultNote $legacyKeyVaults")
    expect(setup).toContain('-ResourceType "Microsoft.KeyVault/vaults"')
    expect(setup).toContain('$_.Name -like "kv-tenuvault-*"')
    expect(setup).toContain("TenuVault setup in this or any other Automation account still has a TenuVaultKeyVault variable")
    expect(setup).toContain("open in TenuVault with it")
    // The variable goes only when the published runbook, read back from Azure, no longer reads it.
    expect(setup).toContain("-Slot Published -OutputFolder $folder")
    expect(setup).toContain('$plainRunbookVersion = "1.2.0"')
    expect(setup).toContain('-Force -Confirm:$false | Out-Null\n    Publish-AzAutomationRunbook')
  })

  type SetupScenario = {
    scenario: string; plain: boolean; reason: string | null; error: string | null; actions: string[]
    legacyVariableKept: boolean; changeReport?: string | null; changeReportActors?: string | null; tenantName?: string | null
    variables: string[]; variableWrites: string[]; scope: string; exclusions: string; appOnlyExcluded: string
    schedule: boolean; enabled: boolean; link: boolean; output: string[]
    scheduleSettings: { timeZone: string; frequency: string; time: string; days: string[] }
  }
  const readSetupScenarios = (setupPath?: string) => {
    const script = fileURLToPath(new URL("./fixtures/cloud-backup/setup-upgrade.ps1", import.meta.url))
    const args = ["-NoProfile", "-File", script, ...(setupPath ? ["-SetupPath", setupPath] : [])]
    const lines = execFileSync(pwsh!, args, { encoding: "utf8" }).split(/\r?\n/).filter((line) => line.startsWith("{"))
    return new Map(lines.map((line) => JSON.parse(line) as SetupScenario).map((run) => [run.scenario, run]))
  }
  let setupScenarios: Map<string, SetupScenario> | undefined
  const setupRun = (name: string) => (setupScenarios ??= readSetupScenarios()).get(name)!
  let mainSetupScenarios: Map<string, SetupScenario> | undefined
  const mainSetup = () => {
    const main = process.env.TENUVAULT_TEST_MAIN_WORKTREE
    if (main) return mainSetupScenarios ??= readSetupScenarios(join(main, "resources/New-TenuVaultCloudBackup.ps1"))
  }
  const DELETE_ADVICE = "Delete the vault once no"

  it.runIf(Boolean(pwsh))("keeps the change report level and actors on a rerun without their parameters, and sets them when passed", () => {
    // An upgrade with a command that does not carry the change report choice keeps it.
    expect(setupRun("rerun-keeps-report")).toMatchObject({ error: null, changeReport: "names", changeReportActors: "false", tenantName: "Contoso" })
    // An empty -TenantName clears the saved name to the tenant id, never to an empty value.
    expect(setupRun("rerun-sets-report")).toMatchObject({ error: null, changeReport: "full", changeReportActors: "true", tenantName: "11111111-2222-3333-4444-555555555555" })
    expect(setup).toContain('$changeReportPassed = $PSBoundParameters.ContainsKey("ChangeReport")')
    expect(setup).toContain('$changeReportActorsPassed = $PSBoundParameters.ContainsKey("ChangeReportWithoutActors")')
  }, 60_000)

  it.runIf(Boolean(pwsh))("turns off a saved Intune archive when the setup switch is explicitly false", () => {
    expect(setupRun("rerun-disables-audit-archive")).toMatchObject({
      error: null,
      archiveIntuneAudit: "false",
      variableWrites: expect.arrayContaining(["TenuVaultArchiveIntuneAudit-11111111"]),
    })
  }, 60_000)

  it.runIf(Boolean(pwsh))("turns the Intune archive on only with a runbook that has it", () => {
    const current = setupRun("enables-audit-archive")
    expect(current).toMatchObject({ error: null, archiveIntuneAudit: "true" })
    expect(current.output.join("\n")).not.toContain("was left as it was")
    const older = setupRun("enables-audit-archive-older")
    expect(older).toMatchObject({ error: null, archiveIntuneAudit: null })
    expect(older.output.join("\n")).toContain("could not be verified as version 1.14.0 or later, so the setting for archiving the Intune audit log was left as it was")
  }, 60_000)

  it.runIf(Boolean(pwsh))("follows main for disabled schedules, including stale markers and partial overrides", () => {
    expect(setup).not.toContain("TenuVaultAuditPausedSchedule")
    const baseline = mainSetup()
    const scheduleResult = ({ error, schedule, enabled, link, scheduleSettings, actions }: SetupScenario) => ({
      error, schedule, enabled, link, scheduleSettings,
      scheduleWrites: actions.filter((action) => /schedule|^(un)?link$/.test(action)),
    })
    for (const scenario of ["disabled-stale-marker", "disabled-time-override"]) {
      const actual = setupRun(scenario)
      const result = scheduleResult(actual)
      expect(result).toEqual({
        error: null, schedule: true, enabled: false, link: true, scheduleWrites: [],
        scheduleSettings: { timeZone: "Europe/Berlin", frequency: "Week", time: "09:00", days: ["Wednesday"] },
      })
      expect(actual.variables).toContain("TenuVaultAuditPausedSchedule-11111111")
      if (baseline) expect(result).toEqual(scheduleResult(baseline.get(scenario)!))
    }

    // Explicit Graph confirmation still requests the replacement that main performs.
    const scenario = "disabled-explicit-replacement"
    const result = scheduleResult(setupRun(scenario))
    expect(result).toMatchObject({
      error: null, schedule: true, enabled: true, link: true,
      scheduleWrites: ["unlink", "remove schedule", "create schedule", "link"],
      scheduleSettings: { timeZone: "UTC", frequency: "Day", time: "10:00" },
    })
    if (baseline) expect(result).toEqual(scheduleResult(baseline.get(scenario)!))
  }, 60_000)

  it.runIf(Boolean(pwsh))("writes main's scope variables on default and Everything reruns", () => {
    const variableResult = ({ scope, exclusions, appOnlyExcluded, variableWrites }: SetupScenario) => ({
      scope, exclusions, appOnlyExcluded, variableWrites,
    })
    const baseline = mainSetup()
    for (const [scenario, scope] of [["linked-upgrade", "policies"], ["linked-upgrade-everything", "everything"]] as const) {
      const result = variableResult(setupRun(scenario))
      expect(result).toEqual({
        scope, exclusions: "", appOnlyExcluded: "DeviceCategories,DeviceCleanupRules",
        variableWrites: ["TenantId", "StorageAccount", "Scope", "ExcludedFolders", "AppOnlyExcluded"].map(name => `TenuVault${name}-11111111`),
      })
      if (baseline) expect(result).toEqual(variableResult(baseline.get(scenario)!))
    }
  }, 60_000)

  it.runIf(Boolean(pwsh))("publishes, creates and links the schedule when audit provisioning is denied", () => {
    for (const failure of ["container", "role-definition", "role-assignment"]) {
      const run = setupRun(`audit-${failure}-denied`)
      expect(run).toMatchObject({ error: null, plain: true, schedule: true, enabled: true, link: true })
      expect(run.output).toContainEqual(expect.stringContaining("Could not provision cloud backup audit access"))
      expect(run.output).toContainEqual(expect.stringContaining("assign it to the Automation account"))
    }
  }, 60_000)

  it.runIf(Boolean(pwsh))("gives both required cloud backup grants priority when Azure RBAC quota is tight", () => {
    const script = fileURLToPath(new URL("./fixtures/cloud-backup/setup-upgrade.ps1", import.meta.url))
    const run = (...args: string[]) => JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-File", script, "-RbacQuota", ...args], {
      encoding: "utf8", timeout: auditSetupTimeout,
    })) as { actions: string[]; published: boolean; schedule: boolean; linked: boolean; output: string[] }
    const { actions, output, ...result } = run()
    expect(result).toEqual({ published: true, schedule: true, linked: true })
    expect(actions).toEqual([
      "grant intune-backups", "grant tenuvault-backup-results", "import confirm=False", "publish", "export Published",
      "create schedule", "link", "grant audit-logs",
    ])
    expect(output).toContainEqual(expect.stringContaining("RoleAssignmentLimitExceeded"))
    const main = process.env.TENUVAULT_TEST_MAIN_WORKTREE
    if (main) {
      const { output: _output, ...baseline } = run("-SetupPath", join(main, "resources/New-TenuVaultCloudBackup.ps1"))
      expect({ actions: actions.slice(0, -1), ...result }).toEqual(baseline)
    }
    expect(run("-AuditRoleOnly")).toMatchObject({ actions: ["grant audit-logs"], published: false, schedule: false, linked: false })
  }, 60_000)

  it("documents audit availability by producer version and the Backup Writer's overwrite rights", () => {
    const storage = readFileSync(new URL("../docs-site/src/content/docs/backups/storage.md", import.meta.url), "utf8")
    const schedules = readFileSync(new URL("../docs-site/src/content/docs/backups/schedules.mdx", import.meta.url), "utf8")
    expect(storage).toContain("Cloud runbook 1.5.0 and later record terminal events")
    expect(storage).toContain("Backup Writer** role can overwrite existing blobs")
    expect(storage).not.toContain("runs write nothing")
    expect(schedules).toContain("current Backup Reader and cloud runbook 1.5.0 and later")
  })

  it.runIf(Boolean(pwsh))("recommends TRIGGER Manual for the test run only when the published runbook has it", () => {
    const manual = "TRIGGER to Manual, and watch the job output. The backup then appears in TenuVault under"
    // Published and read back as this runbook (1.4.0 or later): start it with TRIGGER set to Manual.
    const approved = setupRun("approved").output
    expect(approved).toContain(manual)
    expect(approved).toContain("Automation account, Runbooks > Invoke-TenuVaultBackup > Start, set TENANTKEY to 11111111 and")
    // The publish left 1.1.0 published, was declined, or threw before a read back: no TRIGGER in its Start pane.
    const older = setupRun("published-older").output
    expect(older).not.toContain(manual)
    expect(older).toContain("Scheduled: the published runbook is version 1.1.0, older than 1.4.0, so it has no TRIGGER to record a run started by hand.")
    expect(older).toContain("Run this script again and let it publish the runbook; then a run started with TRIGGER set")
    const declined = setupRun("outer-declined").output
    expect(declined).not.toContain(manual)
    expect(declined).toContain("Scheduled: the published runbook could not be read back as 1.4.0 or later, so it has no TRIGGER to record a run started by hand.")
  }, 60_000)

  it.runIf(Boolean(pwsh))("removes the Key Vault variable only when the published runbook reads back as plain", () => {
    const approved = setupRun("approved")
    expect(approved).toMatchObject({ plain: true, legacyVariableKept: false, error: null })
    // The import is told not to prompt again after the one approval, and the result is read back from the Published slot.
    expect(approved.actions).toEqual(["import confirm=False", "publish", "export Published", "remove TenuVaultKeyVault-11111111"])
    expect(approved.output.join(" ")).toContain(DELETE_ADVICE)
    for (const [name, reason] of [
      ["outer-declined", "the runbook import and publish was not approved"],
      // The import's own prompt declined with an older draft present: that draft is what got published.
      ["import-declined", "the published runbook is still version 1.1.0, older than 1.2.0"],
      ["published-older", "the published runbook is still version 1.1.0, older than 1.2.0"],
    ] as const) {
      const run = setupRun(name)
      expect(run, name).toMatchObject({ plain: false, reason, legacyVariableKept: true })
      expect(run.output, name).toContain(`Kept 'TenuVaultKeyVault-11111111': ${reason}. Run this script again to finish the upgrade.`)
      expect(run.output.join(" "), name).toContain(`Keep Key Vault kv-tenuvault-abc123: ${reason}`)
      expect(run.output.join(" "), name).not.toContain(DELETE_ADVICE)
    }
    expect(setupRun("outer-declined").actions).toEqual([])
    // A publish that throws stops the run before any variable changes.
    expect(setupRun("publish-throws")).toMatchObject({ error: "Publishing the runbook failed.", legacyVariableKept: true })
    expect(setupRun("publish-throws").actions).toEqual(["import confirm=False", "publish"])
  }, 60_000)

  it.runIf(Boolean(pwsh))("advises deleting the vault after -Remove only when the tenant's setup is gone", () => {
    const complete = setupRun("remove-complete")
    expect(complete).toMatchObject({ schedule: false, link: false, legacyVariableKept: false, variables: [] })
    expect(complete.output).toContain("Cloud backup schedule and variables for tenant 11111111-2222-3333-4444-555555555555 removed.")
    expect(complete.output.join(" ")).toContain(DELETE_ADVICE)
    for (const name of ["remove-whatif", "remove-variable-declined"]) {
      const run = setupRun(name)
      expect(run.output.join(" "), name).toContain("were not fully removed. Still in place:")
      expect(run.output.join(" "), name).toContain("Keep Key Vault kv-tenuvault-abc123: this tenant's cloud backup setup was not fully removed")
      expect(run.output.join(" "), name).not.toContain(DELETE_ADVICE)
      expect(run.output, name).not.toContain("Cloud backup schedule and variables for tenant 11111111-2222-3333-4444-555555555555 removed.")
    }
    // -WhatIf changes nothing; a declined variable is named as left in place.
    expect(setupRun("remove-whatif")).toMatchObject({ actions: [], schedule: true, link: true, legacyVariableKept: true })
    expect(setupRun("remove-variable-declined").output.join(" ")).toContain("Still in place: variable 'TenuVaultScope-11111111'.")
  }, 60_000)

  it.runIf(Boolean(pwsh))("treats a failed -Remove lookup as unverified, not as removed", () => {
    // -WhatIf removes nothing, and every lookup fails with a transport error instead of "not found".
    const run = setupRun("remove-whatif-lookups-fail")
    expect(run).toMatchObject({ schedule: true, link: true, legacyVariableKept: true })
    const text = run.output.join(" ")
    expect(text).toContain("The removal could not be verified. Could not check: profile schedules (The SSL connection could not be established.); the link of 'Invoke-TenuVaultBackup' to 'TenuVaultBackup-11111111' (The SSL connection could not be established.); schedule 'TenuVaultBackup-11111111'")
    expect(text).toContain("variable 'TenuVaultKeyVault-11111111' (The SSL connection could not be established.)")
    expect(text).toContain("Keep Key Vault kv-tenuvault-abc123: the removal of this tenant's cloud backup setup could not be verified")
    expect(text).not.toContain("removed.")
    expect(text).not.toContain(DELETE_ADVICE)
    // A real "not found" still counts as gone.
    expect(setupRun("remove-complete").output.join(" ")).not.toContain("could not be verified")
  }, 60_000)

  it.runIf(Boolean(pwsh))("decides variable absence from one complete list, not from a by-name read the client reports as not found", () => {
    // Az.Automation turns a 403 or 500 on one variable into ResourceNotFoundException. The list still shows the variable.
    const declined = setupRun("remove-scope-read-403-declined")
    expect(declined.variables).toEqual(["TenuVaultScope-11111111"])
    expect(declined.output.join(" ")).toContain("were not fully removed. Still in place: variable 'TenuVaultScope-11111111'.")
    expect(declined.output.join(" ")).toContain("Keep Key Vault kv-tenuvault-abc123: this tenant's cloud backup setup was not fully removed")
    expect(declined.output.join(" ")).not.toContain(DELETE_ADVICE)
    expect(declined.output).not.toContain("Cloud backup schedule and variables for tenant 11111111-2222-3333-4444-555555555555 removed.")
    // The same misreport during removal does not skip the variable: the list says it exists, so it is removed and verified gone.
    const served = setupRun("remove-scope-read-500")
    expect(served.actions).toContain("remove TenuVaultScope-11111111")
    expect(served.variables).toEqual([])
    expect(served.output).toContain("Cloud backup schedule and variables for tenant 11111111-2222-3333-4444-555555555555 removed.")
    // The upgrade finds the vault variable through the list too, so it is removed rather than left behind unnoticed.
    const upgrade = setupRun("upgrade-vault-read-translated")
    expect(upgrade).toMatchObject({ plain: true, legacyVariableKept: false })
    expect(upgrade.actions).toContain("remove TenuVaultKeyVault-11111111")
    // A failing list leaves every variable unknown: never removed, never advice.
    const listFails = setupRun("remove-list-fails")
    const text = listFails.output.join(" ")
    expect(text).toContain("The removal could not be verified. Could not check: variable 'TenuVaultTenantId-11111111' (The SSL connection could not be established.)")
    expect(text).toContain("variable 'TenuVaultKeyVault-11111111' (The SSL connection could not be established.)")
    expect(text).toContain("Keep Key Vault kv-tenuvault-abc123: the removal of this tenant's cloud backup setup could not be verified")
    expect(text).not.toContain(DELETE_ADVICE)
    expect(listFails.output).not.toContain("Cloud backup schedule and variables for tenant 11111111-2222-3333-4444-555555555555 removed.")
  }, 60_000)

  it.runIf(Boolean(pwsh))("keeps the vault while another tenant in the Automation account still has its variable, or when that cannot be checked", () => {
    for (const name of ["upgrade-tenant-b-remains", "remove-tenant-b-remains"]) {
      const run = setupRun(name)
      const text = run.output.join(" ")
      expect(run.variables, name).toContain("TenuVaultKeyVault-22222222")
      expect(run.variables, name).not.toContain("TenuVaultKeyVault-11111111")
      expect(text, name).toContain("Keep Key Vault kv-tenuvault-abc123: tenant key(s) 22222222 in Automation account 'aa-tenuvault' still have a TenuVaultKeyVault variable; run this script for those tenants too")
      expect(text, name).not.toContain(DELETE_ADVICE)
    }
    expect(setupRun("upgrade-tenant-b-remains").plain).toBe(true)
    // A failing variable list: the upgrade keeps the vault variable, and the vault, because nothing can be called absent.
    const upgradeListFails = setupRun("upgrade-list-fails")
    expect(upgradeListFails.legacyVariableKept).toBe(true)
    expect(upgradeListFails.output.join(" ")).toContain("Kept 'TenuVaultKeyVault-11111111' if it exists: the Automation account's variables could not be listed (The SSL connection could not be established.)")
    expect(upgradeListFails.output.join(" ")).toContain("Keep Key Vault kv-tenuvault-abc123: the variables of Automation account 'aa-tenuvault' could not be read to check which setups still use it")
    expect(upgradeListFails.output.join(" ")).not.toContain(DELETE_ADVICE)
    // With no TenuVaultKeyVault variable left, the advice stays neutral: it never claims the vault is unused elsewhere.
    const advice = setupRun("approved").output.join(" ")
    expect(advice).toContain("no tenant in Automation account 'aa-tenuvault' still has a TenuVaultKeyVault variable")
    expect(advice).toContain("Delete the vault once no TenuVault setup in this or any other Automation account still has a TenuVaultKeyVault variable")
    expect(advice).not.toContain("is no longer read")
  }, 60_000)

  it("keeps the positions of the parameters that existed before the second copy", () => {
    const names = [...setup.slice(setup.indexOf("param("), setup.indexOf('$ErrorActionPreference = "Stop"')).matchAll(/\$([A-Z]\w+)(?: =.*)?,?$/gm)].map((match) => match[1])
    expect(names.slice(0, 6)).toEqual(["TenantId", "StorageAccountName", "SubscriptionId", "ResourceGroupName", "Location", "AutomationAccountName"])
    expect(names.slice(-3)).toEqual(["SecondaryStorageAccountId", "SecondaryContainerName", "AllowSecondaryDeleteRole"])
  })

  it("scopes the writer role to the container without delete and prints the paste block", () => {
    expect(setup).toContain('"TenuVault Backup Writer"')
    // Az.Resources 10 exposes Permissions instead of flattened role Actions/DataActions.
    expect(setup).toContain("PSObject.Properties.Name -contains 'Permissions'")
    expect(setup).toContain("$definition.Permissions.Add($permission)")
    expect(setup).toContain("foreach ($permission in $role.Permissions)")
    expect(setup).not.toMatch(/\$extra = @\(\$role\.DataActions/)
    expect(setup).toContain("New-AzRoleAssignment -ObjectId $ObjectId -RoleDefinitionId $RoleDefinitionId")
    expect(setup).toContain("-RoleDefinitionId ([string]$role.Id)")
    // Storage may live outside the Automation resource group; check role access there before writes.
    expect(setup).toContain("$storageGroupScope = ($storageAccount.Id -split '/providers/')[0]")
    expect(setup).toContain("Assert-TenuVaultAuthorizationActions -Scope $storageGroupScope")
    expect(setup.indexOf("Assert-TenuVaultAuthorizationActions -Scope $storageGroupScope")).toBeLessThan(setup.indexOf("New-AzResourceGroup"))
    expect(setup).toContain("Microsoft.Authorization/roleAssignments/write")
    expect(setup).toContain("Microsoft.Authorization/roleDefinitions/write")
    expect(setup).not.toContain("blobs/delete")
    expect(setup).toContain("containers/$backupContainer")
    // The runbook parses with System.Text.Json, which the default 5.1 runtime lacks.
    expect(setup).toContain("-Type PowerShell72")
    expect(setup).toContain("--- TenuVault cloud backup setup (paste into TenuVault) ---")
    expect(setup).toContain("tenantKey=$tenantKey")
  })
})

describe("azuredeploy.json", () => {
  it("keeps only the tenant ID and storage account from tenant variables in profile deployments", () => {
    expect(template.variables.allVariableValues).toBe("[concat(if(empty(parameters('profileName')), variables('variableValues'), take(variables('variableValues'), 2)), if(empty(parameters('profileName')), json('[]'), variables('profileVariables')), if(empty(parameters('hybridWorkerGroup')), json('[]'), variables('workerVariables')))]")
    expect(template.variables.variableValues.slice(0, 2).map(({ name }) => name)).toEqual([
      "[concat('TenuVaultTenantId-', variables('tenantKey'))]",
      "[concat('TenuVaultStorageAccount-', variables('tenantKey'))]",
    ])
  })

  it("uses an optional deployment specific schedule link and a calculated start time", () => {
    expect(template.parameters.baseTime).toMatchObject({ type: "string", defaultValue: "[utcNow()]" })
    expect(template.parameters.linkSchedule).toMatchObject({ type: "bool", defaultValue: true })
    expect(template.parameters.scheduleStartTime).toMatchObject({ type: "string" })
    expect(template.variables.jobScheduleId).toBe("[guid(resourceId('Microsoft.Automation/automationAccounts', parameters('automationAccountName')), variables('scheduleName'), variables('runbookName'), parameters('baseTime'), parameters('profileName'), toLower(parameters('hybridWorkerGroup')))]")
    expect(template.resources.find(resource => resource.type === "Microsoft.Automation/automationAccounts/jobSchedules")).toMatchObject({
      name: "[concat(parameters('automationAccountName'), '/', variables('jobScheduleId'))]",
      condition: "[and(not(parameters('auditOnly')), parameters('linkSchedule'))]",
    })
    expect(template.outputs.pasteIntoTenuVault).toMatchObject({ condition: "[and(not(parameters('auditOnly')), parameters('linkSchedule'), empty(parameters('profileName')))]" })
    expect(template.resources.find(resource => resource.type === "Microsoft.Automation/automationAccounts/schedules")).toMatchObject({
      properties: { startTime: "[variables('scheduleStart')]" },
    })
    expect(template.variables.requestedStartEpoch).toBe("[dateTimeToEpoch(parameters('scheduleStartTime'))]")
    expect(template.variables.earliestStartEpoch).toBe("[dateTimeToEpoch(dateTimeAdd(parameters('baseTime'), 'PT15M'))]")
    expect(template.variables.rollDays).toBe("[max(0, div(add(sub(variables('earliestStartEpoch'), variables('requestedStartEpoch')), 86399), 86400))]")
    expect(template.variables.scheduleStart).toBe("[if(less(variables('requestedStartEpoch'), variables('earliestStartEpoch')), dateTimeFromEpoch(add(variables('requestedStartEpoch'), mul(variables('rollDays'), 86400))), parameters('scheduleStartTime'))]")
    // The tenant-only link id collided across deployments and accounts; it must not come back.
    expect(JSON.stringify(template)).not.toContain("guid(variables('scheduleName'), variables('runbookName'))")
  })

  it("moves a past first run forward by whole days and leaves a future one alone", () => {
    // Mirrors the scheduleStart, rollDays and earliestStartEpoch expressions with ARM integer math.
    const rollDays = (requested: number, base: number) => {
      const earliest = base + 15 * 60
      return requested < earliest ? Math.max(0, Math.floor((earliest - requested + 86399) / 86400)) : 0
    }
    const base = Date.parse("2026-11-23T10:00:00Z") / 1000
    const at = (iso: string) => Date.parse(iso) / 1000
    expect(rollDays(at("2026-11-23T10:00:01Z"), base)).toBe(1)
    expect(rollDays(at("2026-11-23T10:14:59Z"), base)).toBe(1)
    expect(rollDays(at("2026-11-23T10:15:00Z"), base)).toBe(0)
    expect(rollDays(at("2026-11-22T10:15:00Z"), base)).toBe(1)
    expect(rollDays(at("2026-11-20T02:00:00+01:00"), base)).toBe(4)
    expect(rollDays(at("2026-12-01T02:00:00+01:00"), base)).toBe(0)
  })

  it("creates the same pieces and hands the paste block back, without pretending to grant Graph roles", () => {
    const types = template.resources.map((resource) => resource.type)
    for (const type of [
      "Microsoft.Automation/automationAccounts",
      "Microsoft.Automation/automationAccounts/runbooks",
      "Microsoft.Automation/automationAccounts/schedules",
      "Microsoft.Automation/automationAccounts/jobSchedules",
      "Microsoft.Authorization/roleDefinitions",
    ]) expect(types, type).toContain(type)
    const runbookResource = template.resources.find((resource) => resource.type === "Microsoft.Automation/automationAccounts/runbooks") as unknown as { properties: { runbookType: string } }
    expect(runbookResource.properties.runbookType).toBe("PowerShell72")
    expect(Object.keys(template.outputs)).toContain("pasteIntoTenuVault")
    const paste = (template.outputs.pasteIntoTenuVault as { value: string }).value
    expect(paste).toContain("time=")
    expect(paste).toContain("substring(parameters('scheduleStartTime'), 11, 5)")
    expect(Object.keys(template.outputs)).toContain("graphRolesToAssign")
  })

  it("creates no Key Vault, secret or vault role and takes no recovery key", () => {
    expect(template.resources.filter((resource) => resource.type.startsWith("Microsoft.KeyVault/"))).toEqual([])
    expect(Object.keys(template.parameters)).not.toContain("recoveryKey")
    expect(Object.keys(template.parameters)).not.toContain("keyVaultName")
    expect(Object.values(template.parameters).map((parameter) => (parameter as { type: string }).type)).not.toContain("securestring")
    // The description may name the old vault for upgrades; nothing the template deploys or outputs does.
    const text = JSON.stringify({ ...template, metadata: undefined })
    for (const keyVault of ["keyVault", "TenuVaultKeyVault", "tenuvault-recovery-key", "keyVaultSecretsUserRoleId", "4633458b-17de-408a-b874-0445c86b69e6"]) {
      expect(text, keyVault).not.toContain(keyVault)
    }
    // The vault assignment is gone; the two writer assignments on the containers remain.
    expect(template.resources.filter((resource) => resource.type === "Microsoft.Authorization/roleAssignments")).toHaveLength(3)
  })

  it("links the schedule with TENANTKEY only, writes no account id and grants nothing on the Automation account", () => {
    const resources = template.resources as unknown as Array<{ type: string; scope?: string; properties: Record<string, unknown> }>
    const jobSchedule = resources.find((resource) => resource.type === "Microsoft.Automation/automationAccounts/jobSchedules")!
    expect(jobSchedule.properties.parameters).toBe("[if(empty(parameters('profileName')), createObject('TenantKey', variables('tenantKey')), createObject('TenantKey', variables('tenantKey'), 'BackupProfile', parameters('profileName')))]")
    expect(jobSchedule.properties.runOn).toContain("parameters('hybridWorkerGroup')")
    expect(template.parameters).toMatchObject({
      profileName: { defaultValue: "" }, profileFolders: { defaultValue: [] }, hybridWorkerGroup: { defaultValue: "" },
    })
    expect(template.variables.scheduleName).toContain("variables('profileSuffix')")
    expect(template.variables.profileVariables).toContainEqual({
      name: expect.stringContaining("TenuVaultProfileMaxGapHours-"),
      value: "[if(equals(parameters('frequency'), 'Hour'), string(parameters('intervalHours')), if(equals(parameters('frequency'), 'Week'), '168', if(equals(parameters('frequency'), 'Month'), '744', '24')))]",
    })
    expect(template.outputs.pasteIntoTenuVault).toMatchObject({ condition: expect.stringContaining("empty(parameters('profileName'))") })
    expect(resources.filter((resource) => resource.type === "Microsoft.Authorization/roleAssignments").every((resource) => resource.scope?.startsWith("[concat('Microsoft.Storage/storageAccounts/"))).toBe(true)
    const text = JSON.stringify(template)
    for (const absent of ["TenuVaultAutomationAccountId", "TenuVaultScheduleSetsTrigger", "acdd72a7-3385-48ef-bd42-f606fba81ae7", "readerRoleId", "Trigger"]) expect(text, absent).not.toContain(absent)
  })

  it("lets the identity leave result notes in the watcher's container with the same write-only role", () => {
    const resources = template.resources as unknown as Array<{ type: string; name: string; scope?: string; properties: Record<string, unknown> }>
    const container = resources.find((resource) => resource.type === "Microsoft.Storage/storageAccounts/blobServices/containers")!
    expect(container.name).toContain("variables('outcomeContainer')")
    expect(container.properties.publicAccess).toBe("None")
    expect((template as unknown as { variables: Record<string, string> }).variables.outcomeContainer).toBe("tenuvault-backup-results")
    const assignments = resources.filter((resource) => resource.type === "Microsoft.Authorization/roleAssignments" && resource.scope?.includes("variables('outcomeContainer')"))
    expect(assignments).toHaveLength(1)
    // The writer role it uses never allows delete.
    expect(String(assignments[0]!.properties.roleDefinitionId)).toContain("variables('writerRoleName')")
    const role = resources.find((resource) => resource.type === "Microsoft.Authorization/roleDefinitions")!
    expect(JSON.stringify((role.properties as { permissions: unknown }).permissions)).not.toContain("delete")
  })
})

it.runIf(Boolean(pwsh))("documents added and deleted role assignments with the same rows for legacy and current snapshots", () => {
  const script = fileURLToPath(new URL("./fixtures/cloud-backup/documented-role-rows.ps1", import.meta.url))
  const results = JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-File", script], { encoding: "utf8" }))
  expect(results.map((result: { change: string }) => result.change)).toEqual(["added", "deleted"])
  for (const { legacy, current } of results) {
    expect(legacy.length).toBeGreaterThan(0)
    expect(legacy).toEqual(current)
  }
})

it.runIf(Boolean(pwsh))("fails closed when the profile scope is missing and records only the profile status", () => {
  const script = fileURLToPath(new URL("./fixtures/cloud-backup/profile.ps1", import.meta.url))
  const result = JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-File", script], { encoding: "utf8" }))
  expect(result.reason).toContain("requires a non-empty TenuVaultProfileFolders-11111111-daily variable")
  expect(result.blobs[cloudStatusBlobName(TENANT)]).toBeUndefined()
  expect(parseCloudStatus(result.blobs[cloudStatusBlobName(TENANT, "daily")], TENANT)).toMatchObject({
    profile: "daily", expectedEveryHours: 24, lastStatus: "Failed",
  })
})

it.runIf(Boolean(pwsh))("ignores TenuVaultExcludedFolders when running a backup profile", () => {
  const script = fileURLToPath(new URL("./fixtures/cloud-backup/profile.ps1", import.meta.url))
  const result = JSON.parse(execFileSync(pwsh!, ["-NoProfile", "-File", script, "-Scenario", "excluded-overlap"], { encoding: "utf8" }))
  expect(result.reason).not.toContain("The configured scope leaves nothing to back up.")
  expect(result.graphTokenResource).toBe("https://graph.microsoft.com/")
})

describe("cloud backup profile setup", () => {
  function run(scenario: string) {
    const script = fileURLToPath(new URL("./fixtures/cloud-backup/profile-setup.ps1", import.meta.url))
    const output = execFileSync(pwsh!, ["-NoProfile", "-File", script, "-Scenario", scenario], { encoding: "utf8", timeout: 15_000 })
    return JSON.parse(output.trim().split("\n").at(-1)!) as {
      error: string | null; contextReads: number; deletes: string[]; warnings: string[]
    }
  }

  it.runIf(Boolean(pwsh))("rejects unknown and incorrectly cased folders before contacting Azure", () => {
    const result = run("unknown")
    expect(result.contextReads).toBe(0)
    expect(result.error).toContain("Unknown -ProfileFolders value(s): compliancepolicies, UnknownFolder")
    expect(result.error).toMatch(/Valid folders: .*CompliancePolicies/)
  })

  it.runIf(Boolean(pwsh))("accepts valid folders and silently removes duplicates", () => {
    expect(run("duplicates")).toMatchObject({
      error: "Reached Azure context with folders: CompliancePolicies,DeviceConfigurations",
      contextReads: 1,
      warnings: [],
    })
  })

  it.runIf(Boolean(pwsh)).each([
    ["hourly-times", "Choose one starting time for an hourly schedule"],
    ["month-day", "MonthDay"],
    ["reserved-name", "These suffixes are used for additional schedule times"],
  ])("rejects invalid %s profile inputs before contacting Azure", (scenario, error) => {
    expect(run(scenario)).toMatchObject({ contextReads: 0, error: expect.stringContaining(error) })
  })

  it.runIf(Boolean(pwsh)).each(["remove", "whatif", "missing", "denied"])("handles profile status removal in the %s scenario", scenario => {
    const blob = "cloud-backup-status-11111111-daily.json"
    expect(run(scenario)).toMatchObject({
      error: null,
      deletes: scenario === "whatif" ? [] : [`teststorage/intune-backups/${blob}`],
      warnings: scenario === "denied" ? [expect.stringContaining(`Could not remove '${blob}'`)] : [],
    })
  })
})
