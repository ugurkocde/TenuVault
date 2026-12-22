import { type UiKey, uiKnown, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
import { useState } from "react"
import { INTUNE_TYPES } from "../../../shared/intune/registry"
import { compareBackupServices } from "../../../shared/services/presentation"
import { Chip } from "~/components/dashboard/tiles"
import { comparisonTypeText, LEGACY_COMPARISON_NOTICE } from "../../../shared/intune/backup-read-coverage"
import { auditNoteText, publicAuditNote, reportHasNoChanges, reportTime, type ChangeReport, type ReportActivity, type ReportInventory, type ReportItem } from "../../../shared/reports/change-report"
import { formatWhen } from "./api"

const CHANGE_TONE = { added: "success", modified: "warning", deleted: "danger" } as const
const SETTINGS_PREVIEW = 10
const FOLDER_BY_LABEL = new Map(INTUNE_TYPES.map(type => [type.label.toLowerCase(), type.folder]))

const CHANGE_LABELS = {
  added: { label: uiSource("common.added"), items: uiSource("reports.addedItems"), heading: uiSource("reports.addedCount") },
  modified: { label: uiSource("common.changed"), items: uiSource("reports.changedItems"), heading: uiSource("reports.changedCount") },
  deleted: { label: uiSource("common.deleted"), items: uiSource("reports.deletedItems"), heading: uiSource("reports.deletedCount") },
} as const
const ACTIVITY_LABELS: Record<ReportActivity["change"], { byActor: UiKey; label: UiKey }> = {
  created: { byActor: uiSource("reports.createdByWho"), label: uiSource("common.created") },
  updated: { byActor: uiSource("reports.updatedByWho"), label: uiSource("common.updated") },
  deleted: { byActor: uiSource("reports.deletedByWho"), label: uiSource("common.deleted") },
  assigned: { byActor: uiSource("reports.assignedByWho"), label: uiSource("common.assigned") },
  unassigned: { byActor: uiSource("reports.unassignedByWho"), label: uiSource("common.unassigned") },
  changed: { byActor: uiSource("reports.changedByWho"), label: uiSource("common.changed") },
}

/** The same lines as activityLine, summaryLine and inventoryLines of the exported report, in the interface language. */
function activityText(event: ReportActivity): string {
  const { byActor, label } = ACTIVITY_LABELS[event.change]
  return `${event.who ? uiText(byActor, { who: event.who }) : uiText(label)}, ${reportTime(event.at)} (${uiKnown(event.source)}: ${event.activity})`
}

function coverageTexts({ comparison }: ChangeReport): string[] {
  return [
    ...(comparison?.legacyReadFailure ? [uiKnown(LEGACY_COMPARISON_NOTICE)] : []),
    ...(comparison?.unknownTypes?.length ? [uiText("reports.typesNotComparedTypes", { types: comparison.unknownTypes.map(comparisonTypeText).join(", ") })] : []),
  ]
}

function summaryText(report: ChangeReport): string {
  const { added, modified, deleted, attributed } = report.summary
  const inventory = report.comparison?.inventory ?? []
  const inventoryChanges = inventory.reduce((sum, entry) => sum + entry.added + entry.modified + entry.deleted, 0)
  const notes = [
    ...(inventoryChanges ? [uiText("reports.countInventoryChanges", { count: inventoryChanges })] : []),
    ...(!report.comparison ? [uiText("reports.comparisonCoverageWasNotRecorded")] : report.comparison.ordinary !== "complete" ? [uiText("reports.theOrdinaryComparisonWasIncomplete")] : []),
    ...coverageTexts(report),
    ...inventory.filter((entry) => entry.status !== "complete").map((entry) => entry.status === "not-performed"
      ? uiText("reports.folderInventoryComparisonWasNotPerformed", { folder: entry.folder })
      : uiText("reports.folderInventoryComparisonWasIncomplete2", { folder: entry.folder })),
  ].join(" ")
  const total = added + modified + deleted
  if (total === 0) return reportHasNoChanges(report) ? uiText("reports.noChangesBetweenTheTwo") : notes || uiText("reports.noOrdinaryChangesFound")
  const changes = [
    ...(modified ? [uiText("reports.modifiedChanged", { modified })] : []),
    ...(added ? [uiText("common.addedAdded", { added })] : []),
    ...(deleted ? [uiText("reports.deletedDeleted", { deleted })] : []),
  ].join(", ")
  const attribution = report.audit.status !== "included"
    ? uiText("reports.changesWhoMadeThemIs", { changes })
    : uiText("reports.changesAttributedOfTotalWith", { changes, attributed, total })
  return notes ? `${attribution} ${notes}` : attribution
}

function inventoryText(entry: ReportInventory): string {
  const values = { folder: entry.folder, added: entry.added, changed: entry.modified, deleted: entry.deleted, unchanged: entry.unchanged, examined: entry.examined }
  if (entry.status === "not-performed") return uiText("reports.folderInventoryComparisonWasNot", values)
  if (entry.status === "incomplete") return uiText("reports.folderInventoryComparisonWasIncomplete", values)
  return uiText("reports.folderInventoryComparisonCompleteAdded", values)
}

function inventoryTexts(report: ChangeReport): string[] {
  const { comparison } = report
  if (!comparison) return [uiText("reports.comparisonCoverageWasNotRecorded")]
  return [
    ...(comparison.unknownTypes?.length && comparison.ordinary === "complete" ? [] : [comparison.ordinary === "complete" ? uiText("reports.ordinaryComparisonComplete") : uiText("reports.ordinaryComparisonIncomplete")]),
    ...coverageTexts(report),
    ...comparison.inventory.map(inventoryText),
  ]
}

/** A stored change report as the app shows it: the same sections and wording as the PDF, with local times like the rest of the app. */
export function ReportView({ report }: { report: ChangeReport }) {
  const ui = useUiText()
  const auditNote = publicAuditNote(report.audit.note)
  return (
    <div className="space-y-5">
      <div className="space-y-1 text-sm text-gray-700">
        <p>{summaryText(report)}</p>
        <p className="text-xs text-gray-500" title={ui("reports.fromBackupFromIdTo", { fromId: report.from.id, toId: report.to.id })}>
          {ui("reports.fromFromToTo", { from: formatWhen(report.from.timestamp), to: formatWhen(report.to.timestamp) })}{" "}
          {report.trigger === "scheduled"
            ? ui("reports.generatedGeneratedAtAfterA", { generatedAt: formatWhen(report.generatedAt) })
            : ui("reports.generatedGeneratedAt", { generatedAt: formatWhen(report.generatedAt) })}
        </p>
      </div>
      {auditNote && (
        <p role="status" className="break-words rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-950 [overflow-wrap:anywhere]">
          {report.audit.status === "included" ? ui("reports.partOfTheAuditLog") : ui("reports.whoMadeTheChangesIs")}{" "}
          {auditNoteText(auditNote)}
        </p>
      )}
      {!report.values && <p className="rounded-2xl bg-gray-50 px-4 py-3 text-sm text-gray-700">{ui("reports.settingValuesAreLeftOut")}</p>}
      <section className="space-y-2"><h3 className="font-medium">{ui("reports.comparisonCoverage")}</h3>{inventoryTexts(report).map(line => <p key={line} className="text-sm text-gray-600">{line}</p>)}</section>
      {(["deleted", "modified", "added"] as const).map((change) => {
        const items = report.items.filter((item) => item.change === change)
          .sort((a, b) => compareBackupServices(FOLDER_BY_LABEL.get(a.type.toLowerCase()) ?? "", FOLDER_BY_LABEL.get(b.type.toLowerCase()) ?? ""))
        if (!items.length) return null
        return (
          <section key={change} aria-label={ui(CHANGE_LABELS[change].items)} className="space-y-3">
            <h4 className="text-base font-medium text-gray-900">
              {ui(CHANGE_LABELS[change].heading, { count: items.length })}
            </h4>
            {items.map((item, index) => (
              <Item key={`${item.id}:${index}`} item={item} report={report} />
            ))}
          </section>
        )
      })}
      {report.otherActivity.length > 0 && (
        <section aria-label={ui("reports.otherActivity")} className="space-y-2">
          <h4 className="text-base font-medium text-gray-900">{ui("reports.otherActivityOtherActivityCount", { otherActivityCount: report.otherActivity.length + report.moreActivity })}</h4>
          <p className="text-xs text-gray-500">{ui("reports.auditEventsInThisWindow")}</p>
          <ul className="space-y-1 text-sm text-gray-700">
            {report.otherActivity.map((event, index) => (
              <li key={`${event.at}:${index}`}>
                {event.target ? <span className="font-medium">{event.target}: </span> : null}
                {activityText(event)}
              </li>
            ))}
          </ul>
        </section>
      )}
      {report.warnings.length > 0 && (
        <section aria-label={ui("common.notCompared")} className="space-y-1">
          <h4 className="text-base font-medium text-gray-900">{ui("common.notCompared")}</h4>
          <ul className="list-disc space-y-1 pl-5 text-sm text-gray-700">
            {report.warnings.map((warning) => <li key={warning}>{uiKnown(warning)}</li>)}
          </ul>
        </section>
      )}
    </div>
  )
}

function Item({ item, report }: { item: ReportItem; report: ChangeReport }) {
  const ui = useUiText()
  const [showAll, setShowAll] = useState(false)
  const settings = showAll ? item.settings : item.settings.slice(0, SETTINGS_PREVIEW)
  const value = (text: string | null) => (text === null || text === "Not set" ? <span className="italic text-gray-400">{ui("reports.notSet")}</span> : text)
  return (
    <div className="rounded-2xl border border-gray-100 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 break-words font-medium text-gray-900">{item.name}</p>
        <Chip tone={CHANGE_TONE[item.change]}>{ui(CHANGE_LABELS[item.change].label)}</Chip>
        <Chip>{uiKnown(item.type)}</Chip>
        {item.severity !== "info" && <Chip tone={item.severity === "critical" ? "danger" : "warning"}>{item.severity === "critical" ? ui("common.critical") : ui("common.warning")}</Chip>}
      </div>
      {item.previousName && <p className="mt-1 text-xs text-gray-500">{ui("reports.previouslyNamedPreviousName", { previousName: item.previousName })}</p>}
      {item.activity.length > 0 ? (
        <ul className="mt-2 space-y-0.5 text-sm text-gray-700">
          {item.activity.map((event, index) => <li key={`${event.at}:${index}`}>{activityText(event)}</li>)}
        </ul>
      ) : report.audit.status === "included" ? (
        <p className="mt-2 text-sm italic text-gray-500">{report.audit.incomplete ? ui("reports.noMatchingAuditEventIn") : ui("reports.noMatchingAuditEventInThis")}</p>
      ) : null}
      {item.moreActivity ? <p className="mt-2 text-sm text-gray-500">{ui("reports.countOlderEventsAreNot", { count: item.moreActivity })}</p> : null}
      {item.settings.length > 0 && (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full table-fixed text-left text-sm">
            <thead className="text-xs uppercase tracking-wide text-gray-500">
              <tr>
                <th className="w-2/5 pb-1 pr-3 font-medium">{ui("common.setting")}</th>
                {report.values && item.change === "modified" && <><th className="pb-1 pr-3 font-medium">{ui("common.before")}</th><th className="pb-1 font-medium">{ui("common.after")}</th></>}
                {report.values && item.change !== "modified" && <th className="pb-1 font-medium">{ui("common.value")}</th>}
              </tr>
            </thead>
            <tbody>
              {settings.map((setting, index) => (
                <tr key={`${setting.path}:${index}`} className="border-t border-gray-100 align-top">
                  <td className="break-words py-1.5 pr-3 text-gray-900" title={setting.path}>{setting.name}</td>
                  {report.values && item.change === "modified" && (
                    <>
                      <td className="break-words py-1.5 pr-3 text-red-700">{value(setting.before)}</td>
                      <td className="break-words py-1.5 text-green-700">{value(setting.after)}</td>
                    </>
                  )}
                  {report.values && item.change !== "modified" && <td className="break-words py-1.5 text-gray-700">{value(item.change === "added" ? setting.after : setting.before)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
          {item.settings.length > SETTINGS_PREVIEW && (
            <button type="button" onClick={() => setShowAll(!showAll)} aria-expanded={showAll} className="mt-2 text-sm font-medium text-gray-700 underline underline-offset-2">
              {showAll ? ui("reports.showFewerSettings") : ui("reports.showAllSettingsCountSettings", { settingsCount: item.settings.length })}
            </button>
          )}
          {item.moreSettings > 0 && <p className="mt-1 text-xs text-gray-500">{ui("reports.moreSettingsMoreSettingsAre", { moreSettings: item.moreSettings })}</p>}
        </div>
      )}
      {item.restoreFrom && <p className="mt-2 text-xs text-gray-500">{ui("reports.thePreviousVersionIsIn", { restoreFrom: item.restoreFrom })}</p>}
    </div>
  )
}
