"use client"

import { useEffect, useId, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { AlertTriangle, ChevronDown, CircleStop, Check, Copy, FileText, LoaderCircle, RotateCw, XCircle } from "lucide-react"
import { Button } from "~/components/ui/button"
import { cn } from "~/lib/utils"
import { NoticeCard, noticeActionClass } from "@desktop/components/NoticeCard"
import { BackupTypeDetails } from "@desktop/components/BackupCoverage"
import { bridge } from "@desktop/lib/bridge"
import { backupDisplayTotals, formatBackupDuration, summarizeBackupResults, typeHeading, type BackupJobDisplay } from "~/lib/backup-job-display"
import type { BackupTypeResult } from "../../../shared/backup-results"
import { DAMAGED_BACKUP_FILES_URL } from "../../../shared/damaged-files"
import { BACKUP_SERVICES, backupServiceForFolder, compareBackupServices } from "../../../shared/services/presentation"

interface BackupResultsProps {
  job: Pick<BackupJobDisplay, "status" | "startTime" | "endTime" | "output" | "results" | "isComplete" | "canRetryFailed">
  /** The floating panel's narrow layout: totals, problems and the first few types only. */
  compact?: boolean
  hideStats?: boolean
  view?: "notices" | "details"
  /** Shown under the raw log, for support. */
  jobId?: string | null
  tenantId?: string
  onReviewFiles?: () => void
  onRetryFailed?: () => Promise<void>
}

const COMPACT_ROWS = 5
const EXCLUDED_SCOPE_PREFIX = "Left out by the backup scope: "
const cleanupPaused = (message: string) => message.startsWith("Retention cleanup is paused") || message.startsWith("Retention is paused")

export function excludedScopeTypes(message: string): string[] | null {
  if (!message.startsWith(EXCLUDED_SCOPE_PREFIX)) return null
  const labels = message.slice(EXCLUDED_SCOPE_PREFIX.length).replace(/\.$/, "")
  return labels ? labels.split(", ") : null
}

function compactRows(rows: BackupTypeResult[]): BackupTypeResult[] {
  const ordered = [...rows].sort((left, right) => compareBackupServices(left.folder, right.folder))
  // Reserve one row for each service before filling the remaining space.
  const firstByService = new Set(BACKUP_SERVICES.map(service => ordered.find(row => backupServiceForFolder(row.folder) === service.id)).filter(row => row !== undefined))
  const extra = ordered.filter(row => !firstByService.has(row)).slice(0, COMPACT_ROWS - firstByService.size)
  const selected = new Set([...firstByService, ...extra])
  return ordered.filter(row => selected.has(row))
}

/**
 * What a backup saved, per type, with problems first and the raw log folded away. Without per type
 * results (a job that has not started or failed before listing anything) only the raw log is offered.
 */
export function BackupResults({ job, compact = false, jobId, hideStats = false, view, tenantId, onReviewFiles, onRetryFailed }: BackupResultsProps) {
  const retryAction = job.isComplete && job.canRetryFailed && onRetryFailed
    ? <RetryFailedButton key={jobId} onRetry={onRetryFailed} />
    : undefined
  const results = job.results
  const retryNote = retryAction && <p className="text-xs">Saves the retried items in a new backup at the same destination.</p>
  if (!results) return <>
    {view !== "details" && retryAction && <NoticeCard summary="Failed items can be retried." action={retryAction}>{retryNote}</NoticeCard>}
    {view !== "notices" && job.output && <RawLog output={job.output} jobId={jobId} live={!job.isComplete} compact={compact} />}
  </>

  const summary = summarizeBackupResults(results, job.isComplete)
  const totals = backupDisplayTotals(summary)
  const paused = summary.warnings.some(cleanupPaused)
  const otherWarnings = summary.warnings.filter(message => !cleanupPaused(message)).length
  const review = paused && job.isComplete && tenantId ? (
    <Link to={`/portal/backup?tenant=${encodeURIComponent(tenantId)}&review=cleanup`} className={noticeActionClass} onClick={onReviewFiles}>
      Review files
    </Link>
  ) : undefined
  const duration = formatBackupDuration(job.startTime, job.endTime)
  const rows = compact ? compactRows(summary.rows) : summary.rows
  const hidden = summary.rows.length - rows.length
  const skipped = new Set(summary.skipped.map(type => type.folder))
  const unreadable = new Set(summary.unreadable.map(type => type.folder))
  const stopped = new Set([...summary.notReached, ...summary.stopped].map(type => type.folder))
  const partial = new Map(summary.partial.map(type => [type.folder, type.failed]))
  const failedItems = [...partial.values()].reduce((count, failed) => count + failed, 0)
  const failedRun = job.isComplete && job.status === "Failed"
  const problemSummary = [
    failedRun && "Backup failed.",
    skipped.size > 0 && `Needs access for ${skipped.size} ${skipped.size === 1 ? "type" : "types"}.`,
    unreadable.size > 0 && `${unreadable.size} ${unreadable.size === 1 ? "type" : "types"} could not be read.`,
    failedItems > 0 && `${failedItems} ${failedItems === 1 ? "item" : "items"} could not be saved.`,
    stopped.size > 0 && `Stopped before finishing ${stopped.size} ${stopped.size === 1 ? "type" : "types"}.`,
    otherWarnings > 0 && `${otherWarnings} backup ${otherWarnings === 1 ? "warning" : "warnings"}.`,
    paused && "Automatic cleanup is paused. New backups can continue.",
  ].filter(Boolean).join(" ")
  const problems = results.types.filter(type => skipped.has(type.folder) || unreadable.has(type.folder) || stopped.has(type.folder) || partial.has(type.folder)).map(type => ({
    folder: type.folder,
    label: type.label,
    detail: <>
      {type.reason && <p>{type.reason}</p>}
      {skipped.has(type.folder) && <p>{type.saved > 0 ? `Needs access. ${type.saved} saved before access was lost.` : "Needs access."}</p>}
      {unreadable.has(type.folder) && <p>Could not read this type.</p>}
      {stopped.has(type.folder) && <p>{type.found ? `${type.saved} of ${type.found} saved before the backup stopped.` : "The backup stopped before reading this type."}</p>}
      {partial.has(type.folder) && <p>{type.failed} of {type.found ?? type.saved + type.failed} could not be saved.</p>}
      {!!type.errors?.length && <ul aria-label="Failed items" className="divide-y divide-dashed divide-border">
        {type.errors.map((error, index) => <li key={index} className="py-1">{error}</li>)}
        {type.failed > type.errors.length && <li className="py-1">and {type.failed - type.errors.length} more</li>}
      </ul>}
    </>,
  }))
  const emptyTypes = [...summary.empty, ...summary.notConfigured]
  const extras = summary.inventory.map((entry) => `${entry.count} ${entry.label}`)

  const notice = problemSummary || retryAction ? <NoticeCard summary={problemSummary || "Failed items can be retried."}
    tone={failedRun || unreadable.size || failedItems ? "error" : summary.warnings.length ? "warning" : "neutral"}
    className={failedRun || unreadable.size || failedItems ? "dark:border-destructive/50 dark:bg-destructive/15 dark:text-foreground" : undefined}
    action={retryAction && review ? <span className="flex flex-wrap items-center gap-2">{retryAction}{review}</span> : retryAction ?? review}
    details={problems.length || summary.warnings.length ? <>
      <BackupTypeDetails entries={problems} />
      {[...new Set(summary.warnings)].map(message => (
        <p key={message}>
          {message}
          {cleanupPaused(message) && (
            <> <a href={DAMAGED_BACKUP_FILES_URL} className={noticeActionClass}
              onClick={(event) => { event.preventDefault(); void bridge.app.openExternal(DAMAGED_BACKUP_FILES_URL) }}>Learn more</a></>
          )}
        </p>
      ))}
    </> : undefined}
  >
    {retryNote}
  </NoticeCard> : null
  if (view === "notices") return notice

  return (
    <div className="space-y-3">
      {compact ? (
        <p className="text-xs text-foreground">
          <span className="font-semibold tabular-nums">{totals.saved}</span> {totals.unit} {job.isComplete ? "saved" : "saved so far"}
          <span className="text-muted-foreground"> across {totals.types} type{totals.types === 1 ? "" : "s"}{duration ? `, ${duration}` : ""}</span>
        </p>
      ) : !hideStats && (
        <dl className="grid grid-cols-3 gap-2">
          <Stat label={job.isComplete ? totals.label : "Saved so far"} value={String(totals.saved)} />
          <Stat label="Types backed up" value={String(totals.types)} />
          <Stat label={job.isComplete ? "Duration" : "Elapsed"} value={duration || "-"} />
        </dl>
      )}
      {extras.length > 0 && (!totals.inventoryOnly || extras.length > 1 || compact || !job.isComplete) && (
        <p className="text-xs text-muted-foreground">{!totals.inventoryOnly && "Also saved: "}{extras.join(", ")}.</p>
      )}

      {view !== "details" && notice}

      {rows.length > 0 && (
        <ul aria-label="Backed up types" className="divide-y divide-border overflow-hidden rounded-2xl border border-border">
          {rows.map((type) => <TypeRow key={type.folder} type={type} finished={job.isComplete} />)}
        </ul>
      )}
      {hidden > 0 && <p className="text-xs text-muted-foreground">and {hidden} more type{hidden === 1 ? "" : "s"}</p>}
      {!job.isComplete && summary.pending > 0 && (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          Reading {summary.pending} more type{summary.pending === 1 ? "" : "s"}...
        </p>
      )}

      {!compact && job.isComplete && emptyTypes.length > 0 && (
        <NoticeCard summary={`${emptyTypes.length} ${emptyTypes.length === 1 ? "type had" : "types had"} nothing to back up.`}
          details={<BackupTypeDetails entries={emptyTypes.map(type => ({
            folder: type.folder,
            label: type.label,
            detail: type.state === "notConfigured" ? "Not set up in this tenant." : "No items to save.",
          }))} />}
        />
      )}

      {!compact && summary.info.length > 0 && (
        <ul className="space-y-1 text-xs text-muted-foreground">
          {summary.info.map((message, index) => {
            const types = excludedScopeTypes(message)
            return <li key={index}>{types && types.length > 2 ? <ExcludedScope types={types} /> : message}</li>
          })}
        </ul>
      )}

      {job.output && <RawLog output={job.output} jobId={jobId} live={!job.isComplete} compact={compact} />}
    </div>
  )
}

function ExcludedScope({ types }: { types: string[] }) {
  const [open, setOpen] = useState(false)
  const id = useId()

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span>{types.length} types left out by the backup scope</span>
        <button
          type="button"
          onClick={() => setOpen(value => !value)}
          aria-expanded={open}
          aria-controls={id}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <ChevronDown className={cn("h-3.5 w-3.5", open && "rotate-180")} aria-hidden="true" />
          {open ? "Hide types" : "Show types"}
        </button>
      </div>
      <div id={id} hidden={!open} className="max-h-40 overflow-y-auto overscroll-contain rounded-xl border border-border bg-muted p-2">
        {open && (
          <ul aria-label="Types left out by the backup scope" className="flex flex-wrap gap-1.5">
            {types.map((label, index) => (
              <li key={index} className="rounded-md border border-border bg-card px-1.5 py-0.5 text-[11px] text-foreground">
                {typeHeading(label)}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

function RetryFailedButton({ onRetry }: { onRetry: () => Promise<void> }) {
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState("")
  const retry = async () => {
    setStarting(true)
    setError("")
    try {
      await onRetry()
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not start the retry. Try again.")
    } finally {
      setStarting(false)
    }
  }
  return <div className="space-y-1">
    <Button type="button" size="sm" variant="outline" disabled={starting} onClick={() => void retry()}>
      <RotateCw aria-hidden="true" />
      {starting ? "Starting retry..." : "Retry failed only"}
    </Button>
    {error && <p role="alert" className="break-words text-xs">{error}</p>}
  </div>
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-2xl bg-muted px-3 py-2">
      <dt className="text-[11px] font-medium text-muted-foreground">{label}</dt>
      <dd className="text-lg font-semibold tabular-nums tracking-tight text-foreground">{value}</dd>
    </div>
  )
}

/** A type the job is backing up, or, once it has ended, stopped part way through. */
function TypeRow({ type, finished }: { type: BackupTypeResult; finished: boolean }) {
  const unfinished = type.state === "reading"
  const active = unfinished && !finished
  const stopped = unfinished && finished
  const state = active ? "in progress" : stopped ? "stopped before it finished" : type.saved === 0 ? `none saved, ${type.failed} failed` : type.failed > 0 ? "saved with failures" : "saved"
  return (
    <li className="flex items-center gap-2.5 bg-card px-3 py-2 text-sm">
      {active ? (
        <LoaderCircle className="h-4 w-4 shrink-0 animate-spin text-coral-500" aria-hidden="true" />
      ) : stopped ? (
        <CircleStop className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      ) : type.saved === 0 ? (
        <XCircle className="h-4 w-4 shrink-0 text-red-600" aria-hidden="true" />
      ) : type.failed > 0 ? (
        <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
      ) : (
        <Check className="h-4 w-4 shrink-0 text-green-600" aria-hidden="true" />
      )}
      <span className="min-w-0 flex-1 truncate text-foreground" title={typeHeading(type.label)}>{typeHeading(type.label)}</span>
      {stopped && <span className="shrink-0 text-xs text-muted-foreground">Stopped</span>}
      {type.failed > 0 && <span className="shrink-0 text-xs text-amber-800">{type.failed} failed</span>}
      <span className="shrink-0 tabular-nums font-medium text-foreground">
        {unfinished ? <span className="text-muted-foreground">{type.saved} of {type.found}</span> : type.saved}
      </span>
      <span className="sr-only">{state}</span>
    </li>
  )
}

function RawLog({ output, jobId, live, compact }: { output: string; jobId?: string | null; live: boolean; compact: boolean }) {
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState<"" | "copied" | "failed">("")
  const id = useId()
  const log = useRef<HTMLPreElement>(null)

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(""), 2000)
    return () => clearTimeout(timer)
  }, [copied])

  // While the backup runs, an open log follows the newest line.
  useEffect(() => {
    if (open && live) log.current?.scrollTo({ top: log.current.scrollHeight })
  }, [open, live, output])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(output)
      setCopied("copied")
    } catch {
      setCopied("failed")
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <FileText className="h-3.5 w-3.5" aria-hidden="true" />
          {open ? "Hide raw log" : "Show raw log"}
        </button>
        {open && (
          <button
            type="button"
            onClick={() => void copy()}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            {copied === "copied" ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
            {copied === "copied" ? "Copied" : copied === "failed" ? "Could not copy" : "Copy log"}
          </button>
        )}
        <span className="sr-only" aria-live="polite">{copied === "copied" ? "Log copied" : copied === "failed" ? "Could not copy the log" : ""}</span>
      </div>
      {open && (
        <div id={id} className="space-y-1">
          <pre ref={log} className={cn("overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-muted p-3 font-mono text-[11px] leading-relaxed text-foreground", compact ? "max-h-40" : "max-h-60")}>
            {output}
          </pre>
          {jobId && <p className="text-[11px] text-muted-foreground">Job ID <span className="font-mono">{jobId}</span></p>}
        </div>
      )}
    </div>
  )
}
