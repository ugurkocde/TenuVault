import { redactText } from "../compliance/export"
import { formatReportDate } from "../compliance/presentation"
import { known, say, sayLocale } from "../localize"
import { callout, drawCover, facts, kpiRow, tableSection, type StatusCell } from "../pdf/blocks"
import { PALETTE, TONES, ascii } from "../pdf/kit"
import { createLayout } from "../pdf/layout"
import { brandName, resolveBrandTheme, type PdfBranding } from "../pdf/theme"
import { planLabel, type Plan } from "../plans"
import { BACKUP_WARNINGS_NOTE, DELETE_LABELS, DRILL_LIMITS, RESTORE_LABELS, VERIFY_LABELS, drillSummary, formatAge, formatSeconds, formatStamp, type DrillItem, type DrillRecord, type DrillVerifyOutcome } from "./drill"

const GOOD = TONES.good.text
const WARN = TONES.warn.text
const BAD = TONES.bad.text

const VERIFY_STYLE: Record<DrillVerifyOutcome, Omit<StatusCell, "label">> = {
  match: { tone: "good", marker: "filled" },
  differs: { tone: "warn", marker: "half" },
  missing: { tone: "bad", marker: "triangle" },
  unreadable: { tone: "neutral", marker: "outline" },
  notRestored: { tone: "bad", marker: "triangle" },
}

// The labels and texts of drill.ts are English data; they are translated where they are printed.
const at = (value: string | null) => known(formatStamp(value))
const duration = (seconds: number | null) => known(formatSeconds(seconds))
const decimal = (value: number) => new Intl.NumberFormat(sayLocale(), { useGrouping: false }).format(value)
const age = (hours: number | null) => hours !== null && hours >= 1 ? say("{{hours}} h", { hours: decimal(hours) }) : known(formatAge(hours))

function statusLabel(status: DrillRecord["status"]): string {
  switch (status) {
    case "running": return say("running")
    case "completed": return say("completed")
    case "failed": return say("failed")
    default: return status
  }
}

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
    shortName: say("Recovery drill log"),
    tenant: context.targetName ?? record.targetTenantId,
    footer: say("Recovery drill log"),
    sanitize: (value) => ascii(redactText(value)),
    properties: { title: say("Intune recovery drill log"), subject: say("Timed restore of Intune configuration as unassigned copies"), keywords: "Intune, recovery drill, restore, evidence" },
    exportedAt: context.exportedAt,
    identity: ["recovery-drill", record.id, record.startedAt, record.backupId, context.exportedAt],
    theme,
  })

  drawCover(layout, {
    eyebrow: say("Recovery drill log"),
    title: say("Intune recovery drill"),
    subtitle: formatReportDate(record.startedAt),
    lead: say("Items from backup {{backup}} restored as unassigned copies named \"{{prefix}} ...\", timed and compared with the backup.", { backup: record.backupId, prefix: record.prefix }),
    tenant: context.targetName ?? record.targetTenantId,
    facts: [[say("Drill run"), at(record.startedAt)], [say("Exported"), formatReportDate(context.exportedAt)]],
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
    donutCount: say("{{matched}} of {{total}} items", { matched: summary.matched, total: summary.items }),
    donutCaption: say("Copies that match the backup"),
    donutSub: say("Measured in this drill, not a guarantee"),
    glance: [
      { label: say("Copies created"), value: String(summary.created), marker: "filled", color: GOOD },
      { label: say("Differ from backup"), value: String(summary.differs), marker: "half", color: WARN },
      { label: say("Not restored or not found"), value: String(summary.items - summary.matched - summary.differs), marker: "triangle", color: BAD },
      { label: say("Restore time"), value: duration(record.restoreSeconds), marker: "outline", color: PALETTE.muted },
      { label: say("Total drill time"), value: duration(record.totalSeconds), marker: "outline", color: PALETTE.muted },
    ],
    glanceNote: record.status === "completed" ? say("Times are wall clock times measured by the app during this drill.") : say("The drill did not finish: {{error}}", { error: record.error == null ? say("unknown error") : known(record.error) }),
    control: [
      { label: say("Drill ID"), value: record.id, span: 2 },
      { label: say("Backup"), value: record.backupId },
      { label: say("Backup taken"), value: at(record.backupTakenAt) },
      ...(record.backupHadWarnings ? [{ label: say("Source backup"), value: say("Completed with warnings"), span: 2 as const }] : []),
      { label: say("Operator"), value: record.operator ?? say("Not recorded") },
      { label: say("App version"), value: record.appVersion ?? say("Not recorded") },
      { label: say("Plan"), value: planLabel(record.plan as Plan) },
      { label: say("Status"), value: statusLabel(record.status) },
    ],
    footerRight: say("Drill evidence, not a recovery guarantee"),
  })

  layout.pageTitle(say("Summary"), say("Drill result"), { lead: say("What was restored, how long it took and whether each copy reads back like its backup.") })
  kpiRow(layout, [
    { label: say("Restore time"), value: duration(record.restoreSeconds), caption: summary.itemsPerMinute ? say("{{rate}} copies per minute", { rate: decimal(summary.itemsPerMinute) }) : say("no copies created"), marker: "filled", markerColor: theme.accentText, valueColor: theme.strong },
    { label: say("Check time"), value: duration(record.verifySeconds), caption: say("reading every copy back"), marker: "outline", markerColor: PALETTE.muted, valueColor: theme.strong },
    { label: say("Total"), value: duration(record.totalSeconds), caption: say("start of restore to end of check"), marker: "outline", markerColor: PALETTE.muted, valueColor: theme.strong },
    { label: say("Backup age"), value: age(summary.backupAgeHours), caption: say("at drill start: the recovery point used"), marker: "outline", markerColor: PALETTE.muted, valueColor: theme.strong },
  ])
  kpiRow(layout, [
    { label: say("Items"), value: String(summary.items), caption: say("selected for the drill"), marker: "outline", markerColor: PALETTE.muted, valueColor: theme.strong },
    { label: say("Copies created"), value: String(summary.created), caption: say("{{count}} not restored", { count: summary.failed }), marker: "filled", markerColor: GOOD, valueColor: summary.created ? GOOD : PALETTE.faint },
    { label: say("Match backup"), value: String(summary.matched), caption: say("{{differ}} differ, {{unchecked}} not checked", { differ: summary.differs, unchecked: summary.unverified }), marker: "filled", markerColor: GOOD, valueColor: summary.matched ? GOOD : PALETTE.faint },
    { label: say("Copies removed"), value: String(summary.deleted), caption: say("{{count}} still in the tenant", { count: summary.pendingCopies }), marker: "outline", markerColor: PALETTE.muted, valueColor: theme.strong },
  ])
  facts(layout, [
    { label: say("Source tenant"), value: source, technical: true, wide: true },
    { label: say("Target tenant"), value: sameTenant ? say("{{tenant}}, the same tenant", { tenant: target }) : target, technical: true, wide: true },
    { label: say("Backup"), value: record.backupId, technical: true },
    { label: say("Backup taken"), value: at(record.backupTakenAt) },
    ...(record.backupHadWarnings ? [{ label: say("Source backup"), value: known(BACKUP_WARNINGS_NOTE), wide: true }] : []),
    { label: say("Mode"), value: say("Unassigned copies, \"{{prefix}}\" name prefix", { prefix: record.prefix }), wide: true },
    { label: say("Restore started"), value: at(record.restoreStartedAt) },
    { label: say("Restore finished"), value: at(record.restoreFinishedAt) },
    { label: say("Check finished"), value: at(record.verifyFinishedAt) },
    { label: say("Restore time reported by the restore"), value: duration(record.restoreReportedSeconds) },
  ], say("Drill facts"))
  callout(layout, { title: say("What this drill does not prove"), tone: "warn", body: DRILL_LIMITS.map((text) => ({ text: known(text), size: 7.6, color: PALETTE.body, lineHeight: 3.6 })) })

  layout.pageTitle(say("Items"), say("Restored items"), { lead: say("Every selected item with its backup ID, the ID of the copy and the result of the check.") })
  tableSection(layout, {
    title: say("Items"),
    note: say("{{count}} items", { count: summary.items }),
    columns: [{ header: say("Item"), width: 52 }, { header: say("Backup ID / copy ID") }, { header: say("Restore"), width: 30 }],
    rows: record.items.map((item) => [
      `${item.name}\n${known(item.typeLabel)}`,
      `${item.sourceId ?? say("No ID in backup")}\n${item.newId ?? say("No copy")}`,
      `${known(RESTORE_LABELS[item.restoreOutcome])}\n${item.restoredAt ? formatStamp(item.restoredAt) : ""}`,
    ]),
    status: { header: say("Check"), width: 30, cell: (index) => {
      const outcome = record.items[index]!.verifyOutcome
      return { ...VERIFY_STYLE[outcome], label: known(VERIFY_LABELS[outcome]) }
    } },
    caption: say("Restored items"),
  })

  const problems = record.items.filter((item) => item.restoreError || item.verifyError || item.differences.length)
  layout.pageTitle(say("Findings"), say("Errors and differences"), { lead: say("Restore errors and the settings that read back differently from the backup. Secret values are never shown.") })
  tableSection(layout, {
    title: say("Errors and differences"),
    empty: say("Every copy was created and reads back like its backup."),
    columns: [{ header: say("Item"), width: 52 }, { header: say("Finding") }],
    rows: problems.map((item) => [`${item.name}\n${known(item.typeLabel)}`, findingText(item)]),
    caption: say("Errors and differences"),
  })

  layout.pageTitle(say("Cleanup"), say("Drill copies"), { lead: say("Copies are deleted only through Delete drill copies, which removes only the IDs this drill recorded.") })
  tableSection(layout, {
    title: say("Copies"),
    empty: say("This drill created no copies."),
    columns: [{ header: say("Copy"), width: 70 }, { header: say("Copy ID") }, { header: say("Cleanup"), width: 40 }],
    rows: record.items.filter((item) => item.newId).map((item) => [
      item.copyName ?? `${record.prefix} ${item.name}`,
      item.newId!,
      item.deleteOutcome ? `${known(DELETE_LABELS[item.deleteOutcome])}${item.deletedAt ? `\n${formatStamp(item.deletedAt)}` : ""}${item.deleteMessage ? `\n${known(item.deleteMessage)}` : ""}` : say("Still in the tenant"),
    ]),
    caption: say("Drill copies"),
  })

  layout.paragraph([{ text: say("Exported by {{product}} on {{date}} from the stored drill record.", { product: brandName(theme), date: formatReportDate(context.exportedAt) }), size: 7, color: PALETTE.muted, lineHeight: 3.4 }], { after: 2 })
  return layout.finish()
}

function findingText(item: DrillItem): string {
  const lines: string[] = []
  if (item.restoreError) lines.push(say("Restore: {{error}}", { error: known(item.restoreError) }))
  if (item.verifyError) lines.push(say("Check: {{error}}", { error: known(item.verifyError) }))
  for (const difference of item.differences) lines.push(say("{{field}}: backup {{backup}}, copy {{copy}}", { field: difference.field, backup: difference.backup, copy: difference.copy }))
  if (item.moreDifferences) lines.push(say("{{count}} more differences", { count: item.moreDifferences }))
  return lines.join("\n")
}
