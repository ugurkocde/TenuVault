"use client"

import { uiKnown, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
import { useEffect, useState } from "react"
import { Link } from "react-router-dom"
import { BellPlus, ChevronDown, ChevronRight, Loader2, Minus, PencilLine, Plus } from "lucide-react"
import { NoticeCard } from "@desktop/components/NoticeCard"
import { alertForPolicyHref } from "@desktop/lib/alert-links"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { cn } from "~/lib/utils"
import { backupDate } from "~/lib/backup-job-display"
import { NO_CHANGES_IN_COMPARED_TYPES, UnknownComparisonTypes } from "./unknown-comparison-types"
import { type BackupSummary, type BackupTenant } from "./types"

interface ChangedItem {
  folder: string
  id: string
  change: "added" | "modified" | "removed"
  name: string
  typeLabel: string
  fields?: Array<{ field: string; oldValue: unknown; newValue: unknown }>
}

interface BackupChangesDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  tenant: BackupTenant
  backup: BackupSummary
  /** The backup it is compared with, for its date. */
  previous?: BackupSummary
}

const ICONS = { added: Plus, modified: PencilLine, removed: Minus }
const LABELS = { added: uiSource("common.added"), modified: uiSource("common.changed"), removed: uiSource("common.deleted") }
const TONES = { added: "text-green-700 bg-green-50", modified: "text-amber-800 bg-amber-50", removed: "text-red-700 bg-red-50" }

const show = (value: unknown) => {
  if (value === undefined) return uiText("backupChangesDialog.notSet")
  const text = typeof value === "string" ? value : JSON.stringify(value)
  return text.length > 160 ? `${text.slice(0, 157)}...` : text
}

/** Items added, changed and deleted in the tenant between the previous backup and this one. */
export function BackupChangesDialog({ open, onOpenChange, tenant, backup, previous }: BackupChangesDialogProps) {
  const ui = useUiText()
  const [items, setItems] = useState<ChangedItem[] | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const [unknownTypes, setUnknownTypes] = useState<string[]>()
  const [legacyReadFailure, setLegacyReadFailure] = useState(false)
  const [error, setError] = useState("")
  const [expanded, setExpanded] = useState<Set<string>>(new Set())

  useEffect(() => {
    if (!open) return
    setItems(null)
    setWarnings([])
    setUnknownTypes(undefined)
    setLegacyReadFailure(false)
    setError("")
    const controller = new AbortController()
    void fetch("/api/backup-changes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({ ...tenant.credentials, storageAccountName: tenant.storageAccountName, backupId: backup.id }),
    })
      .then(async (response) => {
        const data = await response.json()
        if (!response.ok) throw new Error(data.error ?? ui("backupChangesDialog.changesCouldNotBeListed"))
        if (controller.signal.aborted) return
        setItems(data.changes)
        setWarnings(data.warnings ?? [])
        setUnknownTypes(data.unknownTypes)
        setLegacyReadFailure(data.legacyReadFailure === true)
      })
      .catch((failure: unknown) => {
        if (failure instanceof DOMException && failure.name === "AbortError") return
        setError(failure instanceof Error ? failure.message : String(failure))
      })
    return () => controller.abort()
  }, [open, backup.id, tenant])

  const toggle = (key: string) =>
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  const multipleBaselines = new Set(Object.values(backup.baselineByFolder ?? {})).size > 1

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{ui("backupChangesDialog.changesInThisBackup")}</DialogTitle>
          <DialogDescription>
            {multipleBaselines ? ui("backupChangesDialog.dateComparedWithTheNewest", { date: backupDate(backup.timestamp) })
              : previous ? ui("backupChangesDialog.dateComparedWithPreviousDate", { date: backupDate(backup.timestamp), previousDate: backupDate(previous.timestamp) })
              : ui("backupChangesDialog.dateComparedWithThePrevious", { date: backupDate(backup.timestamp) })}
          </DialogDescription>
        </DialogHeader>

        {warnings.map(warning => <p role="status" key={warning}>{uiKnown(warning)}</p>)}
        {error && <NoticeCard summary={ui("backupChangesDialog.backupChangesCouldNotBe")} tone="error" details={uiKnown(error)} />}
        {!items && !error && (
          <div className="flex items-center gap-2 py-8 text-sm text-gray-500">
            <Loader2 className="h-4 w-4 animate-spin" /> {ui("backupChangesDialog.comparingBackups")}
          </div>
        )}
        <UnknownComparisonTypes folders={unknownTypes} legacyReadFailure={legacyReadFailure} />
        {items && items.length === 0 && <p className="py-6 text-sm text-gray-600">{(unknownTypes?.length || legacyReadFailure) ? ui(NO_CHANGES_IN_COMPARED_TYPES) : ui("backupChangesDialog.nothingChangedBetweenTheseBackups")}</p>}
        {items && items.length > 0 && (
          <ul className="divide-y divide-gray-100">
            {items.map((item) => {
              const key = `${item.folder}/${item.id}`
              const Icon = ICONS[item.change]
              const open = expanded.has(key)
              const expandable = item.change === "modified" && (item.fields?.length ?? 0) > 0
              return (
                <li key={key} className="py-3">
                  <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className={cn("flex min-w-0 flex-1 items-center gap-3 text-left", !expandable && "cursor-default")}
                    onClick={() => expandable && toggle(key)}
                    aria-expanded={expandable ? open : undefined}
                  >
                    <span className={cn("flex size-7 flex-shrink-0 items-center justify-center rounded-full", TONES[item.change])} title={ui(LABELS[item.change])}>
                      <Icon className="h-3.5 w-3.5" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-gray-900">{item.name}</span>
                      <span className="block text-xs text-gray-500">
                        {ui(LABELS[item.change])}, {uiKnown(item.typeLabel)}
                        {expandable && `, ${ui("common.countSettings", { count: item.fields!.length })}`}
                      </span>
                    </span>
                    {expandable && (open ? <ChevronDown className="h-4 w-4 text-gray-500" /> : <ChevronRight className="h-4 w-4 text-gray-500" />)}
                  </button>
                  {item.change !== "removed" && (
                    <Link
                      to={alertForPolicyHref(item.name, item.folder)}
                      className="flex size-8 flex-shrink-0 items-center justify-center rounded-full text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-900"
                      title={ui("backupChangesDialog.alertMeAboutChangesTo", { itemName: item.name })}
                      aria-label={ui("backupChangesDialog.alertMeAboutChangesTo", { itemName: item.name })}
                    >
                      <BellPlus className="h-4 w-4" aria-hidden="true" />
                    </Link>
                  )}
                  </div>
                  {expandable && open && (
                    <dl className="mt-2 space-y-2 rounded-2xl bg-gray-50 p-3 pl-4 text-xs">
                      {item.fields!.map((field) => (
                        <div key={field.field}>
                          <dt className="font-mono text-gray-700 break-all">{field.field}</dt>
                          <dd className="mt-0.5 break-all text-gray-600">
                            <span className="text-red-700">{show(field.oldValue)}</span> {"->"} <span className="text-green-700">{show(field.newValue)}</span>
                          </dd>
                        </div>
                      ))}
                    </dl>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  )
}
