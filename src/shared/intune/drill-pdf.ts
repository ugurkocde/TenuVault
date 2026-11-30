import { redactText } from "../compliance/export"
import { formatReportDate } from "../compliance/presentation"
import { callout, drawCover, facts, kpiRow, tableSection, type StatusCell } from "../pdf/blocks"
import { PALETTE, TONES, ascii } from "../pdf/kit"
import { createLayout } from "../pdf/layout"
import { brandName, resolveBrandTheme, type PdfBranding } from "../pdf/theme"
import { planLabel, type Plan } from "../plans"
import { BACKUP_WARNINGS_NOTE, DELETE_LABELS, DRILL_LIMITS, RESTORE_LABELS, VERIFY_LABELS, drillSummary, formatAge, formatSeconds, formatStamp, type DrillItem, type DrillRecord, type DrillVerifyOutcome } from "./drill"

const GOOD = TONES.good.text
const WARN = TONES.warn.text
const BAD = TONES.bad.text

const VERIFY_STYLE: Record<DrillVerifyOutcome, StatusCell> = {
  match: { label: VERIFY_LABELS.match, tone: "good", marker: "filled" },
  differs: { label: VERIFY_LABELS.differs, tone: "warn", marker: "half" },
  missing: { label: VERIFY_LABELS.missing, tone: "bad", marker: "triangle" },
  unreadable: { label: VERIFY_LABELS.unreadable, tone: "neutral", marker: "outline" },
  notRestored: { label: VERIFY_LABELS.notRestored, tone: "bad", marker: "triangle" },
}

const at = formatStamp
const tenantLabel = (id: string, name?: string) => (name ? `${name} (${id})` : id)

/** The drill's file name, without extension: tenant-neutral and sortable. */
export function drillFileName(record: Pick<DrillRecord, "startedAt">): string {
  return `recovery-drill-${record.startedAt.slice(0, 19).replace(/[:T]/g, "-")}`
}

/**
 * The PDF log of a recovery drill, built from its stored record only: the tenant is never read
 * again for an export. Every drawn string is redacted for secrets, as in the other reports.
 */
export function generateDrillPdf(
  record: DrillRecord & { id: string },
  context: { exportedAt: string; sourceName?: string; targetName?: string },
  branding?: PdfBranding,
): Uint8Array<ArrayBuffer> {
  const theme = resolveBrandTheme(branding)
  const summary = drillSummary(record)
  const source = tenantLabel(record.sourceTenantId, context.sourceName)
  const target = tenantLabel(record.targetTenantId, context.targetName)
  const sameTenant = record.sourceTenantId === record.targetTenantId
  const layout = createLayout({
    shortName: "Recovery drill log",
    tenant: context.targetName ?? record.targetTenantId,
    footer: "Recovery drill log",
    sanitize: (value) => ascii(redactText(value)),
    properties: { title: "Intune recovery drill log", subject: "Timed restore of Intune configuration as unassigned copies", keywords: "Intune, recovery drill, restore, evidence" },
    exportedAt: context.exportedAt,
    identity: ["recovery-drill", record.id, record.startedAt, record.backupId, context.exportedAt],
    theme,
  })

  drawCover(layout, {
    eyebrow: "Recovery drill log",
    title: "Intune recovery drill",
    subtitle: formatReportDate(record.startedAt),
    lead: `Items from backup ${record.backupId} restored as unassigned copies named "${record.prefix} ...", timed and compared with the backup.`,
    tenant: context.targetName ?? record.targetTenantId,
    facts: [["Drill run", at(record.startedAt)], ["Exported", formatReportDate(context.exportedAt)]],
    ring: summary.items ? summary.matched / summary.items : 0,
    donuts: [{
      segments: [
        { value: summary.matched, color: GOOD },
        { value: summary.differs, color: WARN },
        { value: summary.items - summary.matched - summary.differs, color: BAD },
      ],
      total: Math.max(summary.items, 1),
      value: `${summary.matched}/${summary.items}`,
    }],
    donutCount: `${summary.matched} of ${summary.items} items`,
    donutCaption: "Copies that match the backup",
    donutSub: "Measured in this drill, not a guarantee",
    glance: [
      { label: "Copies created", value: String(summary.created), marker: "filled", color: GOOD },
      { label: "Differ from backup", value: String(summary.differs), marker: "half", color: WARN },
      { label: "Not restored or not found", value: String(summary.items - summary.matched - summary.differs), marker: "triangle", color: BAD },
      { label: "Restore time", value: formatSeconds(record.restoreSeconds), marker: "outline", color: PALETTE.muted },
      { label: "Total drill time", value: formatSeconds(record.totalSeconds), marker: "outline", color: PALETTE.muted },
    ],
    glanceNote: record.status === "completed" ? "Times are wall clock times measured by the app during this drill." : `The drill did not finish: ${record.error ?? "unknown error"}`,
    control: [
      { label: "Drill ID", value: record.id, span: 2 },
      { label: "Backup", value: record.backupId },
      { label: "Backup taken", value: at(record.backupTakenAt) },
      ...(record.backupHadWarnings ? [{ label: "Source backup", value: "Completed with warnings", span: 2 as const }] : []),
      { label: "Operator", value: record.operator ?? "Not recorded" },
      { label: "App version", value: record.appVersion ?? "Not recorded" },
      { label: "Plan", value: planLabel(record.plan as Plan) },
      { label: "Status", value: record.status },
    ],
    footerRight: "Drill evidence, not a recovery guarantee",
  })

  layout.pageTitle("Summary", "Drill result", { lead: "What was restored, how long it took and whether each copy reads back like its backup." })
  kpiRow(layout, [
    { label: "Restore time", value: formatSeconds(record.restoreSeconds), caption: summary.itemsPerMinute ? `${summary.itemsPerMinute} copies per minute` : "no copies created", marker: "filled", markerColor: theme.accentText, valueColor: theme.strong },
    { label: "Check time", value: formatSeconds(record.verifySeconds), caption: "reading every copy back", marker: "outline", markerColor: PALETTE.muted, valueColor: theme.strong },
    { label: "Total", value: formatSeconds(record.totalSeconds), caption: "start of restore to end of check", marker: "outline", markerColor: PALETTE.muted, valueColor: theme.strong },
    { label: "Backup age", value: formatAge(summary.backupAgeHours), caption: "at drill start: the recovery point used", marker: "outline", markerColor: PALETTE.muted, valueColor: theme.strong },
  ])
  kpiRow(layout, [
    { label: "Items", value: String(summary.items), caption: "selected for the drill", marker: "outline", markerColor: PALETTE.muted, valueColor: theme.strong },
    { label: "Copies created", value: String(summary.created), caption: `${summary.failed} not restored`, marker: "filled", markerColor: GOOD, valueColor: summary.created ? GOOD : PALETTE.faint },
    { label: "Match backup", value: String(summary.matched), caption: `${summary.differs} differ, ${summary.unverified} not checked`, marker: "filled", markerColor: GOOD, valueColor: summary.matched ? GOOD : PALETTE.faint },
    { label: "Copies removed", value: String(summary.deleted), caption: `${summary.pendingCopies} still in the tenant`, marker: "outline", markerColor: PALETTE.muted, valueColor: theme.strong },
  ])
  facts(layout, [
    { label: "Source tenant", value: source, technical: true, wide: true },
    { label: "Target tenant", value: sameTenant ? `${target}, the same tenant` : target, technical: true, wide: true },
    { label: "Backup", value: record.backupId, technical: true },
    { label: "Backup taken", value: at(record.backupTakenAt) },
    ...(record.backupHadWarnings ? [{ label: "Source backup", value: BACKUP_WARNINGS_NOTE, wide: true }] : []),
    { label: "Mode", value: `Unassigned copies, "${record.prefix}" name prefix`, wide: true },
    { label: "Restore started", value: at(record.restoreStartedAt) },
    { label: "Restore finished", value: at(record.restoreFinishedAt) },
    { label: "Check finished", value: at(record.verifyFinishedAt) },
    { label: "Restore time reported by the restore", value: formatSeconds(record.restoreReportedSeconds) },
  ], "Drill facts")
  callout(layout, { title: "What this drill does not prove", tone: "warn", body: DRILL_LIMITS.map((text) => ({ text, size: 7.6, color: PALETTE.body, lineHeight: 3.6 })) })

  layout.pageTitle("Items", "Restored items", { lead: "Every selected item with its backup ID, the ID of the copy and the result of the check." })
  tableSection(layout, {
    title: "Items",
    note: `${summary.items} items`,
    columns: [{ header: "Item", width: 52 }, { header: "Backup ID / copy ID" }, { header: "Restore", width: 30 }],
    rows: record.items.map((item) => [
      `${item.name}\n${item.typeLabel}`,
      `${item.sourceId ?? "No ID in backup"}\n${item.newId ?? "No copy"}`,
      `${RESTORE_LABELS[item.restoreOutcome]}\n${item.restoredAt ? formatStamp(item.restoredAt) : ""}`,
    ]),
    status: { header: "Check", width: 30, cell: (index) => VERIFY_STYLE[record.items[index]!.verifyOutcome] },
    caption: "Restored items",
  })

  const problems = record.items.filter((item) => item.restoreError || item.verifyError || item.differences.length)
  layout.pageTitle("Findings", "Errors and differences", { lead: "Restore errors and the settings that read back differently from the backup. Secret values are never shown." })
  tableSection(layout, {
    title: "Errors and differences",
    empty: "Every copy was created and reads back like its backup.",
    columns: [{ header: "Item", width: 52 }, { header: "Finding" }],
    rows: problems.map((item) => [`${item.name}\n${item.typeLabel}`, findingText(item)]),
    caption: "Errors and differences",
  })

  layout.pageTitle("Cleanup", "Drill copies", { lead: "Copies are deleted only through Delete drill copies, which removes only the IDs this drill recorded." })
  tableSection(layout, {
    title: "Copies",
    empty: "This drill created no copies.",
    columns: [{ header: "Copy", width: 70 }, { header: "Copy ID" }, { header: "Cleanup", width: 40 }],
    rows: record.items.filter((item) => item.newId).map((item) => [
      item.copyName ?? `${record.prefix} ${item.name}`,
      item.newId!,
      item.deleteOutcome ? `${DELETE_LABELS[item.deleteOutcome]}${item.deletedAt ? `\n${formatStamp(item.deletedAt)}` : ""}${item.deleteMessage ? `\n${item.deleteMessage}` : ""}` : "Still in the tenant",
    ]),
    caption: "Drill copies",
  })

  layout.paragraph([{ text: `Exported by ${brandName(theme)} on ${formatReportDate(context.exportedAt)} from the stored drill record.`, size: 7, color: PALETTE.muted, lineHeight: 3.4 }], { after: 2 })
  return layout.finish()
}

function findingText(item: DrillItem): string {
  const lines: string[] = []
  if (item.restoreError) lines.push(`Restore: ${item.restoreError}`)
  if (item.verifyError) lines.push(`Check: ${item.verifyError}`)
  for (const difference of item.differences) lines.push(`${difference.field}: backup ${difference.backup}, copy ${difference.copy}`)
  if (item.moreDifferences) lines.push(`${item.moreDifferences} more differences`)
  return lines.join("\n")
}
