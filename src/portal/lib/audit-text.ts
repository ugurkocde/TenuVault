import { type UiKey, uiKnown, uiLanguage, uiSource, uiText } from "@desktop/lib/i18n"
import type { AuditEventType, AuditLogEntry, AuditResult, AuditSeverity } from "~/lib/audit/types"

// Audit records are stored in English. These functions show them in the interface language.

const eventLabels: Partial<Record<AuditEventType, UiKey>> = {
  BACKUP_STARTED: uiSource("audit.eventBackupStarted"),
  BACKUP_COMPLETED: uiSource("audit.eventBackupCompleted"),
  BACKUP_FAILED: uiSource("audit.eventBackupFailed"),
  BACKUP_CANCELLED: uiSource("audit.eventBackupCancelled"),
  BACKUP_DOWNLOADED: uiSource("audit.eventBackupDownloaded"),
  RESTORE_COMPLETED: uiSource("audit.eventRestoreCompleted"),
  RESTORE_FAILED: uiSource("audit.eventRestoreFailed"),
  CONFIG_EXPORTED: uiSource("audit.exported"),
  SECURITY_PERMISSION_DENIED: uiSource("audit.denied"),
  CONFIG_UPDATED: uiSource("audit.eventConfigUpdated"),
  POLICY_CREATED: uiSource("audit.eventPolicyCreated"),
  POLICY_REVERTED: uiSource("audit.eventPolicyReverted"),
  POLICY_RESTORED: uiSource("audit.eventPolicyRestored"),
  POLICY_DRIFT_DETECTED: uiSource("audit.eventPolicyDriftDetected"),
  CHANGE_SET_APPLIED: uiSource("audit.eventChangeSetApplied"),
  CHANGE_SET_ROLLED_BACK: uiSource("audit.eventChangeSetRolledBack"),
  CHANGE_SET_APPROVED: uiSource("audit.eventChangeSetApproved"),
  CHANGE_SET_REJECTED: uiSource("audit.eventChangeSetRejected"),
  DRILL_COPIES_DELETED: uiSource("audit.eventDrillCopiesDeleted"),
  GOVERNANCE_FINDING_REVIEWED: uiSource("audit.eventGovernanceFindingReviewed"),
  GOVERNANCE_CUSTOMIZATION_RECORDED: uiSource("audit.eventGovernanceCustomizationRecorded"),
  GOVERNANCE_CUSTOMIZATION_RETIRED: uiSource("audit.eventGovernanceCustomizationRetired"),
  GOVERNANCE_STANDARD_ADOPTED: uiSource("audit.eventGovernanceStandardAdopted"),
  REPORT_SENT: uiSource("audit.eventReportSent"),
}
const severityLabels: Record<AuditSeverity, UiKey> = { INFO: uiSource("audit.info"), WARNING: uiSource("common.warning"), ERROR: uiSource("audit.error"), CRITICAL: uiSource("common.critical") }
const resultLabels: Record<AuditResult, UiKey> = { SUCCESS: uiSource("audit.success"), FAILURE: uiSource("audit.failure"), PARTIAL: uiSource("common.partial") }
const resourceLabels: Record<string, UiKey> = {
  tenant: uiSource("common.tenantInline"), backup: uiSource("dashboard.backup"), schedule: uiSource("dashboard.schedule"),
  policy: uiSource("common.policyInline"), configuration: uiSource("audit.configurationInline"), user: uiSource("audit.userInline"),
}
const reasonLabels: Record<string, UiKey> = {
  WRITE_FAILED: uiSource("audit.reasonWriteFailed"),
  WRITE_UNCONFIRMED: uiSource("audit.reasonWriteUnconfirmed"),
  WRITE_PARTIAL: uiSource("audit.reasonWritePartial"),
  RESTORE_SKIPPED: uiSource("audit.reasonRestoreSkipped"),
  RESTORE_PREPARATION_FAILED: uiSource("audit.reasonRestorePreparationFailed"),
  AWAITING_INTUNE_APPROVAL: uiSource("audit.reasonAwaitingIntuneApproval"),
  NOT_ATTEMPTED: uiSource("audit.reasonNotAttempted"),
  PROCESS_INTERRUPTED: uiSource("audit.reasonProcessInterrupted"),
  BACKUP_FAILED: uiSource("audit.reasonBackupFailed"),
  BACKUP_WARNINGS: uiSource("audit.reasonBackupWarnings"),
  BACKUP_UNREACHABLE: uiSource("audit.reasonBackupUnreachable"),
  BACKUP_CANCELLED: uiSource("audit.reasonBackupCancelled"),
  FOLDER_CLAIM_FAILED: uiSource("audit.reasonFolderClaimFailed"),
  GRAPH_START_FAILED: uiSource("audit.reasonGraphStartFailed"),
  GRAPH_LIST_FAILED: uiSource("audit.reasonGraphListFailed"),
  APP_RESTORE_FAILED: uiSource("audit.reasonAppRestoreFailed"),
  APPROVAL_COMPLETION_REFUSED: uiSource("audit.reasonApprovalCompletionRefused"),
  RECONCILE_REQUIRED: uiSource("audit.reasonReconcileRequired"),
  CHANGE_SET_APPLY_FAILED: uiSource("audit.reasonChangeSetApplyFailed"),
  BASELINE_CREATION_FAILED: uiSource("audit.reasonBaselineCreationFailed"),
  OIB_FAILED: uiSource("audit.reasonOibFailed"),
  RESTORE_FAILED: uiSource("audit.reasonRestoreFailed"),
}
/** Actors TenuVault names itself. The rest of the record tells them from an admin with the same name. */
// i18n-ignore: compared with the stored name, shown with uiKnown
const ownActors: Record<string, (entry: Pick<AuditLogEntry, "user" | "job">) => boolean> = {
  "Unknown user": /* i18n-ignore: stored name */ ({ user }) => user.id === "unknown",
  System: ({ user }) => user.id === "system",
  "Backup Reader service principal": /* i18n-ignore: stored name */ ({ job }) => job?.producer === "backup-reader",
}

const show = (labels: Record<string, UiKey>, value: string, fallback: string) => Object.hasOwn(labels, value) ? uiText(labels[value]!) : fallback
const sentence = (text: string) => text.charAt(0).toLocaleUpperCase(uiLanguage()) + text.slice(1)

export const auditEventText = (type: AuditEventType) => sentence(show(eventLabels, type, type.toLowerCase().replace(/_/g, " ")))
export const auditSeverityText = (severity: AuditSeverity) => sentence(show(severityLabels, severity, severity))
export const auditResultText = (result: AuditResult) => sentence(show(resultLabels, result, result))
export const auditResourceText = (type: string) => show(resourceLabels, type, type)
export const auditReasonText = (reason: string) => show(reasonLabels, reason, reason.toLowerCase().replaceAll("_", " "))
export const auditActorText = (entry: Pick<AuditLogEntry, "user" | "job">) =>
  entry.user.name === "Desktop Backup Reader" /* i18n-ignore: stored name */ && entry.user.id === "desktop" && entry.job?.producer === "desktop"
    ? uiText("audit.desktopBackupReader") :
  Object.hasOwn(ownActors, entry.user.name) && ownActors[entry.user.name]!(entry) ? uiKnown(entry.user.name) : entry.user.name

/** The stored name repeats the action, unless the entry names a policy, a change set or another object. */
export function auditResourceName({ action, resource }: Pick<AuditLogEntry, "action" | "resource">): string {
  return resource.name === action ? uiKnown(action) : resource.name
}

/** The rate as the statistics report it, "98.50%", in the interface language. */
export function auditRateText(rate: string): string {
  const match = /^(\d+(?:\.(\d+))?)%$/.exec(rate)
  if (!match) return rate
  const digits = match[2]?.length ?? 0
  return new Intl.NumberFormat(uiLanguage(), { style: "percent", minimumFractionDigits: digits, maximumFractionDigits: digits }).format(Number(match[1]) / 100)
}
