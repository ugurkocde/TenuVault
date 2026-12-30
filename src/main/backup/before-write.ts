import { withSafetyBackup } from "../managed-backup/safety"
import { record } from "../../shared/frameworks/policies"
import { backupGaps, describeMissing, describeStatus } from "./completeness"

interface BackupProgress { stage: string; percent?: number; backupJobId: string }
interface BackupOptions {
  tenant?: string
  workflow: "oib" | "change-set"
  post: (path: string, body: Record<string, unknown>) => Promise<{ ok: boolean; status: number; json: Record<string, unknown> }>
  startBody: Record<string, unknown>
  folders: string[]
  now: () => number
  polling: { intervalMs: number; timeoutMs: number; sleep: (milliseconds: number) => Promise<void> }
  error: (message: string, status: number) => Error
  report?: (update: BackupProgress) => void
}

/**
 * Starts, waits for and checks the backup before tenant writes. Callers keep their existing
 * credentials, scope and error wording. Backup routes still generate the folder and metadata;
 * the returned folder is kept verbatim so saved undo and rollback records keep resolving.
 */
export async function backupBeforeWrite(options: BackupOptions): Promise<string> {
  const { post, folders, polling, report } = options
  // The two workflows are written out in each sentence, so that every sentence can be translated as a whole.
  const oib = options.workflow === "oib"
  const fail: (message: string, status?: number) => never = (message, status = 502) => { throw options.error(message, status) }
  const start = () => post("/api/backup/start", options.startBody)
  const started = options.tenant ? await withSafetyBackup(options.tenant, folders, start) : await start()
  if (!started.ok || typeof started.json.jobId !== "string") {
    const failure = typeof started.json.error === "string" ? started.json.error.trim() : ""
    fail(`The ${oib ? "backup" : "pre-change backup"} could not start, so ${oib ? "nothing was changed" : "nothing was written"}.${failure ? ` ${failure}` : ""}`, started.status === 402 ? 402 : 502)
  }
  const jobId = started.json.jobId
  report?.({ stage: `Backing up ${folders.length} policy type${folders.length === 1 ? "" : "s"}`, percent: 0, backupJobId: jobId })
  // The timeout bounds the backup's own run; time spent queued behind another backup does not count.
  let deadline = options.now() + polling.timeoutMs
  for (;;) {
    const status = await post("/api/backup/status", { jobId })
    if (!status.ok) fail(`The ${oib ? "backup" : "pre-change backup"} status could not be read, so ${oib ? "nothing was changed" : "nothing was written"}.`)
    if (status.json.isComplete === true) {
      if (status.json.isSuccessful !== true || typeof status.json.backupFolder !== "string" || !status.json.backupFolder) {
        const failure = typeof status.json.exception === "string" ? status.json.exception.trim() : ""
        fail(`The ${oib ? "backup" : "pre-change backup"} failed, so ${oib ? "nothing was changed" : "nothing was written"}.${failure ? ` ${failure}` : ""}`)
      }
      const backupFolder = status.json.backupFolder
      report?.({ stage: "Checking the backup", percent: 100, backupJobId: jobId })
      const contents = await post("/api/list-backup-contents", { backupId: backupFolder })
      const gaps = contents.ok ? backupGaps(record(contents.json.content) ? contents.json.content.metadata : undefined, folders) : null
      if (!gaps) fail(`The result of the ${oib ? "backup" : "pre-change backup"} ${backupFolder} could not be read, so ${oib ? "nothing was changed" : "nothing was written"}.`)
      if (!gaps.succeeded) fail(`The ${oib ? "backup" : "pre-change backup"} ${backupFolder} is not complete (${describeStatus(gaps)}), so ${oib ? "nothing was changed" : "nothing was written"}. Check the backup log, fix the cause and ${oib ? "try again" : "apply again"}.`)
      if (gaps.missing.length) {
        const recovery = gaps.missing.some((entry) => entry.reason === "uncovered")
          ? oib ? "Turn the service on, grant the missing permissions and try again." : "Turn the service on, include those types in the backup scope, grant the missing permissions and apply again."
          : oib ? "Grant the missing permissions and try again." : "Include those types in the backup scope, grant the missing permissions and apply again."
        fail(`The ${oib ? "backup" : "pre-change backup"} ${backupFolder} did not collect every ${oib ? "policy type this run changes" : "type this change set writes"} (${describeMissing(gaps)}), so ${oib ? "nothing was changed" : "nothing was written"}. ${recovery}`)
      }
      return backupFolder
    }
    if (status.json.status === "Queued") deadline = options.now() + polling.timeoutMs
    if (options.now() > deadline) fail(`The ${oib ? "backup" : "pre-change backup"} did not finish within an hour, so ${oib ? "nothing was changed" : "nothing was written"}.`, 504)
    const percent = typeof status.json.progress === "number" && Number.isFinite(status.json.progress) ? Math.min(100, Math.max(0, Math.round(status.json.progress))) : undefined
    report?.({ stage: `Backing up ${folders.length} policy type${folders.length === 1 ? "" : "s"}: ${typeof status.json.progressMessage === "string" ? status.json.progressMessage : "in progress"}`, ...(percent !== undefined ? { percent } : {}), backupJobId: jobId })
    await polling.sleep(polling.intervalMs)
  }
}
