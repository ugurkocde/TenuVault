"use client"

import { type UiKey, UiText, uiKnown, uiLocale, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { bridge } from "../../../renderer/lib/bridge"
import { AppMetadataRemovalNotice } from "~/components/tenants/app-metadata-removal-notice"
import type { AppMetadataRemoval } from "../../../shared/app-metadata-removal"
import type { PermissionPack } from "../../../shared/services/permission-packs"
import { Button } from "~/components/ui/button"
import { NoticeCard, noticeActionClass } from "@desktop/components/NoticeCard"
import { canUse, GatedButton } from "@desktop/components/PlanGate"
import type { Plan } from "../../../shared/plans"
import type { BackupTenant } from "./types"
import type { ReplacedReference } from "../../../shared/intune/restore-references"
import type { DirectoryOptions } from "../../../main/restore/directory-service"
import type { DirectoryReview } from "../../../main/restore/directory-9a"
import { APPLICATION_REVIEW_FOLDERS, DEVICE_REVIEW_FOLDER, PRIVILEGED_REVIEW_FOLDERS, PRIVILEGED_RESTORE_BLOCKER } from "../../../shared/intune/directory-review-folders"
import { groupOwnerRemovalAdmitted } from "../../../shared/intune/restore-matrix"
import { NEVER_RESTORED } from "../../../shared/intune/never-restored"
import { directoryPageUnresolved } from "../../../shared/intune/directory-page-state"
import { entraUserLink, inTenant } from "../../../shared/intune/admin-links"

type SavedDirectoryPage = { runId: string; path: string }
type DirectoryOutcome = { key: string; state: string; reason?: string; targetId?: string; retryAt?: number; deferralCause?: "throttle" | "proxy" | "role" | "authentication" | "replication" }
type SavedAction = "reconcile" | "discard"

interface Review { temporaryAccess?: { pack: PermissionPack; cleanup: { label: string; checked: boolean } }; options?: DirectoryOptions; runId: string; fingerprint: string; more: boolean; discarded?: boolean; unresolved?: boolean; selection?: string[]; rows: Array<{ key: string; review: DirectoryReview }> }
const approvalLabel: Record<string, string | UiKey> = {
  "directory-item": uiSource("directoryRestore.approveThisIndividualChange"), "security-response": uiSource("directoryRestore.approveUndoingTheApparentSecurity"),
  "recycle-relationships": uiSource("directoryRestore.approveRecoveredRelationshipsAndAccount"), "exact-group": uiSource("directoryRestore.approveThisRemovalForThis"),
  "ca-referenced-group": uiSource("directoryRestore.approveAddingThisMemberTo"),
  "privileged-relationship": "Approve this privileged relationship", "exact-unit": "Approve this removal for this administrative unit", // i18n-ignore: lab builds only
  "restored-directory-role": "Approve restoring a user who held a directory role", // i18n-ignore: lab builds only
  "device-match": "Confirm this is the same device", "device-name-only": "I checked this device myself; it matched by name only", // i18n-ignore: lab builds only
}
const deviceDay = (value: string | null) => value?.slice(0, 10) ?? "unknown date"
const legacyPrivilegeBlocker = "This relationship is available for review. A live restore and cleanup round trip is required before execution." // i18n-ignore: lab builds only

function formatScheduleDate(value: unknown) {
  if (typeof value !== "string") return null
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return null
  const offset = -date.getTimezoneOffset(), minutes = Math.abs(offset)
  const hoursText = String(Math.floor(minutes / 60)).padStart(2, "0")
  const minutesText = String(minutes % 60).padStart(2, "0")
  return `${date.toLocaleString(uiLocale(), { dateStyle: "medium", timeStyle: "short" })} (UTC${offset < 0 ? "-" : "+"}${hoursText}:${minutesText})`
}

function formatDirectorySchedule(value: unknown, eligibility: boolean, fallback: string): string {
  if (Array.isArray(value)) return value.map(schedule => formatDirectorySchedule(schedule, eligibility, fallback)).join(". ")
  if (value && typeof value === "object") {
    const schedule = value as { start?: unknown; end?: unknown }
    const status = eligibility ? "Eligible" : "Assigned"
    const start = formatScheduleDate(schedule.start), end = formatScheduleDate(schedule.end)
    if (start && end) return `${status} from ${start} to ${end}`
    if (end) return `${status} until ${end}`
    if (schedule.end === "No expiration") return start ? `${status} from ${start}. No end date` : "No end date" // i18n-ignore: lab builds only
    if (start) return `${status} from ${start}`
  }
  return typeof value === "string" ? value : fallback
}

function formatDirectoryValue(property: string, value: unknown, eligibility: boolean, side: "before" | "after") {
  if (value == null) return uiText("common.none")
  if (property === "Relationship" || property === "present") {
    const present = value === true || value === "Present"
    if (present || value === false || value === "Absent") {
      if (eligibility) return `${present ? "Eligible" : "Not eligible"} ${side === "before" ? "now" : "after restore"}` // i18n-ignore: lab builds only
      if (side === "before") return present ? uiText("directoryRestore.assignedNow") : uiText("directoryRestore.notAssignedNow")
      return present ? uiText("directoryRestore.assignedAfterRestore") : uiText("directoryRestore.notAssignedAfterRestore")
    }
  }
  return typeof value === "string" ? value : JSON.stringify(value)
}

const SECTION = "text-base font-medium tracking-[-0.01em] text-balance"
const ITEM = "text-sm font-medium tracking-[-0.01em] text-balance break-words"
const CARD = "rounded-lg border border-gray-200 bg-white p-3 text-[13px] leading-5 text-gray-900"
const PANEL_BUTTON = "text-[13px]", CARD_BUTTON = "h-7 px-3 text-xs"
const MUTED = "text-pretty text-gray-600"
const humanize = (property: string) => { const text = property.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase(); return text.charAt(0).toUpperCase() + text.slice(1) }
const plain = (value: unknown): string => value == null ? uiText("common.noneInline") : typeof value === "boolean" ? (value ? uiText("directoryRestore.yes") : uiText("directoryRestore.no")) : Array.isArray(value) ? value.join(", ") : typeof value === "object" ? JSON.stringify(value) : String(value)
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
/** One compact line per property change. Relationship and schedule changes read better in the sentence and in Details. */
function changeLine({ property, before, after }: DirectoryReview["changes"][number]): string | null {
  if (["present", "Relationship", "Schedule"].includes(property)) return null
  if (property === "onPremisesExtensionAttributes" && isRecord(after)) return uiText("directoryRestore.extensionAttributesAfter", { after: Object.keys(after).join(", ") })
  if (isRecord(after)) return `${uiKnown(humanize(property))}: ${Object.entries(after).map(([name, value]) => `${uiKnown(humanize(name))} ${plain(value)}`).join(", ")}`
  return `${uiKnown(humanize(property))}: ${plain(before)} → ${plain(after)}`
}
/** The profile notice repeats the Changes list, so only its closing caveat stays. */
const PROFILE_NOTICE = "Sets on the recreated user: " // i18n-ignore: compared with the notice
const rowNotices = (row: DirectoryReview) => row.notices.map(notice => {
  const tail = notice.startsWith(PROFILE_NOTICE) && row.changes.length ? notice.lastIndexOf(". Mail, aliases") : -1
  return tail >= 0 ? notice.slice(tail + 2) : notice
})
/** A plain sentence for what approving this row does. */
function rowSentence(row: DirectoryReview): string {
  const { principal, resource, privilege } = row, removal = row.changes.some(change => change.property === "present" && change.after === false)
  if (row.deviceMatch) return `Confirm ${resource.name} is the same device` // i18n-ignore: lab builds only
  if (principal && privilege === "member") return removal
    ? uiText("directoryRestore.removePrincipalNameFromResource", { principalName: principal.name, resourceName: resource.name })
    : uiText("directoryRestore.addPrincipalNameToResource", { principalName: principal.name, resourceName: resource.name })
  if (principal && privilege === "owner") return removal
    ? uiText("directoryRestore.removePrincipalNameAsAn", { principalName: principal.name, resourceName: resource.name })
    : uiText("directoryRestore.addPrincipalNameAsAn", { principalName: principal.name, resourceName: resource.name })
  if (principal && privilege === "manager") return uiText("directoryRestore.setPrincipalNameAsThe", { principalName: principal.name, resourceName: resource.name })
  if (privilege === "create") return uiText("directoryRestore.recreateResourceName", { resourceName: resource.name })
  if (privilege === "recycle") return uiText("directoryRestore.restoreResourceNameFromThe", { resourceName: resource.name })
  if (privilege === "profile") return uiText("directoryRestore.setTheProfileOfResource", { resourceName: resource.name })
  if (privilege === "update") return uiText("directoryRestore.updateResourceName", { resourceName: resource.name })
  return privilegeText(row)
}
/** Who holds which privilege on what, for rows without a sentence of their own and for Details. */
function privilegeText({ principal, resource, privilege }: DirectoryReview): string {
  const values = { privilege: uiKnown(privilege), resourceName: resource.name, resourceType: uiKnown(resource.type) }
  return principal
    ? uiText("directoryRestore.principalNamePrincipalTypePrivilege", { ...values, principalName: principal.name, principalType: uiKnown(principal.type) })
    : uiText("directoryRestore.privilegeOnResourceNameResource", values)
}
/** The object a page is about: the user, group or device, wherever the row names it. */
function objectNameOf(rows: Array<{ review: DirectoryReview }>, folder: string): string {
  const type = folder === "Users" ? "user" : folder === DEVICE_REVIEW_FOLDER ? "device" : folder === "Groups" ? "group" : ""
  for (const { review: row } of rows) {
    if (type && row.resource.type === type) return row.resource.name
    if (type && row.principal?.type === type) return row.principal.name
  }
  return ""
}
const savedRestoreName = (folder: string) => folder === "Users" ? uiText("directoryRestore.savedUserRestore") : folder === "Groups" ? uiText("directoryRestore.savedGroupRestore")
  : folder === DEVICE_REVIEW_FOLDER ? "Saved device restore" // i18n-ignore: lab builds only
  : uiText("directoryRestore.savedDirectoryObjectRestore")
const stepNames = (folder: string, name: string): [string, string] => {
  if (folder === "Users") return [name ? uiText("directoryRestore.bringBackName", { name }) : uiText("directoryRestore.bringBackThisUser"), uiText("directoryRestore.groupMemberships")]
  if (folder === "Groups") return [name ? uiText("directoryRestore.bringBackName", { name }) : uiText("directoryRestore.bringBackThisGroup"), uiText("directoryRestore.membersAndOwners")]
  return folder === DEVICE_REVIEW_FOLDER ? ["Confirm device", "Groups"] : ["Directory object", "Relationships"] // i18n-ignore: lab builds only
}
/** One line under each step title. Other folders keep the title alone. */
const stepNotes = (folder: string): [string, string] | null => {
  if (folder === "Users") return [uiText("directoryRestore.restoreItFromTheRecycle"), uiText("directoryRestore.addItBackToThe")]
  if (folder === "Groups") return [uiText("directoryRestore.recreateItFromThisBackup"), uiText("directoryRestore.restoreItsMembersAndOwners")]
  return folder === DEVICE_REVIEW_FOLDER ? ["Confirm which live device it is now.", "Add it back to the groups it was in."] : null // i18n-ignore: lab builds only
}
/** What this session learned about each saved page. The saved-page list itself carries only IDs and paths. */
const savedMeta = new Map<string, { name: string; stage: string; steps: [string, string] }>()
function directoryResultMessage({ status, warnings }: { status?: string; warnings?: string[] | null }) {
  if (status === "nothing-sent") return uiText("directoryRestore.noDirectoryChangesWereSent")
  if (status === "complete") return uiText("directoryRestore.directoryPageCompletedPreviewAgain")
  return `${uiText("directoryRestore.directoryRestoreIsPartialApplied")} ${(warnings ?? []).map(warning => uiKnown(warning)).join(" ")}`
}

function directoryOutcomeStatus({ state, deferralCause, retryAt }: DirectoryOutcome) {
  const retry = retryAt ? ` ${uiText("directoryRestore.earliestRetryTime", { time: new Date(retryAt).toLocaleString(uiLocale()) })}` : ""
  if (state === "uncertain") return `${uiText("directoryRestore.theResultIsBeingConfirmed")}${retry}`
  if (state !== "deferred") return `${uiKnown(state)}.`
  if (deferralCause === "proxy") return `${uiText("directoryRestore.proxyAuthenticationRequiredSignIn")}${retry}`
  if (deferralCause === "throttle" && retryAt) return `${uiText("directoryRestore.throttledByMicrosoftGraph")}${retry}`
  if (deferralCause === "role" || deferralCause === "authentication" || deferralCause === "replication") return ""
  return uiText("directoryRestore.deferredBeforeDispatchResumeTo")
}

function DirectoryOutcomeList({ outcomes, rows, tenantId }: { outcomes: DirectoryOutcome[]; rows?: Review["rows"]; tenantId: string }) {
  const ui = useUiText()
  return <div className="space-y-2" aria-label={ui("directoryRestore.directoryPageResults")}>{outcomes.map(outcome => {
    const row = rows?.find(entry => entry.key === outcome.key)?.review
    // A recreated user has no sign-in until an admin sets it up in Entra.
    const link = outcome.state === "applied" && row?.privilege === "create" && row.resource.type === "user" && outcome.targetId ? entraUserLink(outcome.targetId) : undefined
    return <p key={outcome.key} className="break-all">
      {uiKnown(row?.privilege) ?? ui("common.change")}: {directoryOutcomeStatus(outcome)} {outcome.targetId && <>{ui("directoryRestore.targetIdTargetId", { targetId: outcome.targetId })}{" "}</>}{uiKnown(outcome.reason)}
      {link && <> <a href={inTenant(link.url, tenantId)} onClick={event => { event.preventDefault(); void bridge.app.openExternal(inTenant(link.url, tenantId)) }} className="text-blue-800 underline">{ui("directoryRestore.resetSignInInMicrosoft")}</a></>}
    </p>
  })}</div>
}

const directoryFolderLabels: Record<string, string | UiKey> = {
  Groups: uiSource("common.group"),
  Users: uiSource("common.user"),
  Applications: "Application", ServicePrincipals: "Enterprise application", OAuth2PermissionGrants: "Delegated permission grant", // i18n-ignore: lab builds only
  AdministrativeUnits: "Administrative unit", EntraRoleAssignments: "Directory role assignment", // i18n-ignore: lab builds only
  RoleEligibilitySchedules: "Role eligibility schedule", RoleAssignmentSchedules: "Role assignment schedule", // i18n-ignore: lab builds only
  PimGroupEligibilitySchedules: "Group eligibility schedule", PimGroupAssignmentSchedules: "Group assignment schedule", // i18n-ignore: lab builds only
}

function savedDirectoryPageLabel(path: string) {
  const segments = path.split("/")
  const name = segments.at(-1)?.replace(/\.json$/i, "")
  if (!name) return uiText("directoryRestore.directoryRestore")
  const folder = segments.at(-2)
  const label = folder && directoryFolderLabels[folder]
  return label ? `${uiKnown(label)} · ${name}` : name
}

export function PendingDirectoryRestores({ tenant, active = true }: { tenant: BackupTenant; active?: boolean }) {
  const ui = useUiText()
  const { tenantId, appId } = tenant.credentials
  const [savedPages, setSavedPages] = useState<SavedDirectoryPage[]>([])
  const [discardable, setDiscardable] = useState<Record<string, boolean>>({})
  const [outcomes, setOutcomes] = useState<DirectoryOutcome[]>([])
  const [outcomeRunId, setOutcomeRunId] = useState<string | null>(null)
  const [outcomeLabel, setOutcomeLabel] = useState("")
  const [reviewRows, setReviewRows] = useState<Review["rows"]>([])
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(false)
  const [activeAction, setActiveAction] = useState<{ runId: string; kind: SavedAction } | null>(null)
  const generation = useRef(0), refresh = useRef(0), activeRef = useRef(active)
  const noticeVisible = savedPages.length > 0 || outcomes.length > 0 || Boolean(message)
  const noticeVisibleRef = useRef(noticeVisible)
  activeRef.current = active
  noticeVisibleRef.current = noticeVisible

  const discover = useRef(async (_afterAction = false) => {})
  discover.current = async (afterAction = false) => {
    if (!activeRef.current) return
    const listing = ++refresh.current
    try {
      const result = await bridge.auth?.savedDirectoryRestores?.(tenantId)
      if (listing === refresh.current && activeRef.current && result) setSavedPages(result.pages)
    } catch {
      if (listing === refresh.current && activeRef.current && !afterAction && noticeVisibleRef.current) {
        setMessage(current => current || ui("directoryRestore.yourSavedRestoresCouldNot"))
      }
    }
  }

  useLayoutEffect(() => {
    const clear = () => {
      generation.current++
      refresh.current++
      noticeVisibleRef.current = false
      setSavedPages([])
      setDiscardable({})
      setOutcomes([])
      setOutcomeRunId(null)
      setOutcomeLabel("")
      setReviewRows([])
      setMessage("")
      setBusy(false)
      setActiveAction(null)
    }
    clear()
    const unsubscribe = bridge.auth?.onAccountsChanged?.(changed => {
      if (changed.toLowerCase() !== tenantId.toLowerCase()) return
      clear()
      if (activeRef.current) void discover.current()
    })
    return () => { generation.current++; refresh.current++; unsubscribe?.() }
  }, [tenantId, appId])

  useEffect(() => {
    if (active) void discover.current()
    else refresh.current++
  }, [active, tenantId, appId])

  const sendSaved = async (action: SavedAction, runId: string) => {
    const run = ++generation.current
    refresh.current++
    setBusy(true)
    setActiveAction({ runId, kind: action })
    if (action === "reconcile" && runId !== outcomeRunId) {
      setOutcomes([])
      setOutcomeRunId(null)
      setOutcomeLabel("")
      setReviewRows([])
    }
    const targetPath = savedPages.find(page => page.runId === runId)?.path ?? ""
    setMessage("")
    try {
      const response = await fetch("/api/restore-directory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...tenant.credentials,
          storageAccountName: tenant.storageAccountName,
          backupId: "",
          path: "",
          action,
          stage: "object",
          exactMembers: false,
          exactOwners: false,
          approvals: {},
          runId,
          mode: "replace",
          restoreType: "selective",
          selectedPolicies: [""],
        }),
      })
      const data = await response.json()
      if (generation.current !== run) return
      if (!response.ok) throw new Error(data.error ?? ui("directoryRestore.directoryRestoreCouldNotFinish"))
      if (action === "discard") {
        setSavedPages(previous => previous.filter(page => page.runId !== runId))
        setDiscardable(previous => {
          const next = { ...previous }
          delete next[runId]
          return next
        })
        if (outcomeRunId === runId) {
          setOutcomes([])
          setOutcomeRunId(null)
          setOutcomeLabel("")
          setReviewRows([])
        }
        setMessage(ui("directoryRestore.savedRestoreDiscardedThisPage"))
      } else {
        setDiscardable(previous => ({ ...previous, [runId]: data.canDiscard === true }))
        setReviewRows(data.rows ?? [])
        setOutcomes(data.outcomes ?? [])
        setOutcomeRunId(runId)
        setOutcomeLabel(savedDirectoryPageLabel(targetPath))
        setMessage(directoryResultMessage(data))
      }
    } catch (error) {
      if (generation.current === run) {
        if (runId !== outcomeRunId) {
          setOutcomes([])
          setOutcomeRunId(null)
          setOutcomeLabel("")
          setReviewRows([])
        }
        setMessage(error instanceof Error ? error.message : ui("directoryRestore.directoryRestoreCouldNotFinish"))
      }
    } finally {
      if (generation.current === run) {
        setBusy(false)
        setActiveAction(null)
        if (activeRef.current) void discover.current(true)
      }
    }
  }

  if (!noticeVisible) return <AppMetadataRemovalNotice tenantId={tenantId} />

  const pathCounts = new Map<string, number>()
  for (const page of savedPages) pathCounts.set(page.path, (pathCounts.get(page.path) ?? 0) + 1)
  const pending = savedPages.length
  return <>
    <AppMetadataRemovalNotice tenantId={tenantId} />
    <NoticeCard
      tone={pending > 0 ? "warning" : "neutral"}
      summary={pending > 0 ? ui("directoryRestore.countUnfinishedDirectoryRestoresNeed", { count: pending }) : ui("directoryRestore.directoryRestoreUpdated")}
      details={pending > 0 ? ui("directoryRestore.confirmationOnlyReadsMicrosoftGraph") : undefined}
      action={pending === 0 && <button type="button" className={noticeActionClass} onClick={() => { setOutcomes([]); setOutcomeRunId(null); setOutcomeLabel(""); setReviewRows([]); setMessage("") }}>{ui("common.dismiss")}</button>}
    >
      {pending > 0 && <ul className="space-y-2" aria-label={ui("directoryRestore.unfinishedDirectoryRestores")}>{savedPages.map(page => {
        const label = savedDirectoryPageLabel(page.path)
        const showShortId = !page.path || (pathCounts.get(page.path) ?? 0) > 1
        const accessibleName = showShortId ? `${label} (${page.runId.slice(0, 8)})` : label
        return <li key={page.runId} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-card px-3 py-2 text-foreground">
          <div className="min-w-0 break-words">
            {label}
            {showShortId && <span className="ml-2 font-mono text-xs text-muted-foreground" title={page.runId}>{page.runId.slice(0, 8)}</span>}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={busy} aria-label={ui("directoryRestore.confirmResultsForAccessibleName", { accessibleName })} onClick={() => void sendSaved("reconcile", page.runId)}>{busy && activeAction?.runId === page.runId && activeAction.kind === "reconcile" ? ui("directoryRestore.confirming") : ui("directoryRestore.confirmResults")}</Button>
            {discardable[page.runId] !== false && <Button size="sm" variant="ghost" disabled={busy} aria-label={ui("directoryRestore.discardAccessibleName", { accessibleName })} onClick={() => void sendSaved("discard", page.runId)}>{busy && activeAction?.runId === page.runId && activeAction.kind === "discard" ? ui("directoryRestore.discarding") : ui("common.discard")}</Button>}
          </div>
        </li>
      })}</ul>}
      {outcomes.length > 0 && <div className="max-h-48 overflow-auto rounded-lg border border-border/70 bg-card/80 px-3 py-2 text-xs text-foreground">
        {outcomeLabel && <p className="mb-1 font-medium">{outcomeLabel}</p>}
        <DirectoryOutcomeList outcomes={outcomes} rows={reviewRows} tenantId={tenantId} />
      </div>}
      {message && <p role="status" aria-live="polite" className="text-xs leading-relaxed">{uiKnown(message)}</p>}
    </NoticeCard>
  </>
}

/** A bounded page of explicit approvals, outside restore all and row selection. */
export function DirectoryRestore({ tenant, backupId, path, active = true, plan = "pro", autoOpen = false, resultOnly = false, onBusyChange }: { tenant: BackupTenant; backupId: string; path: string; active?: boolean; plan?: Plan | null; autoOpen?: boolean; resultOnly?: boolean; onBusyChange?: (busy: boolean, restoring: boolean) => void }) {
  const ui = useUiText()
  const gated = !canUse(plan, "directoryRestore")
  const [open, setOpen] = useState(autoOpen), [busy, setBusy] = useState(false)
  const [activeRestore, setActiveRestore] = useState<string | null>(null)
  useLayoutEffect(() => {
    if (!busy || !onBusyChange) return
    onBusyChange(true, !!activeRestore)
    return () => onBusyChange(false, false)
  }, [busy, activeRestore, onBusyChange])
  const [stage, setStage] = useState("object"), [exactMembers, setExactMembers] = useState(false), [exactOwners, setExactOwners] = useState(false), [candidateId, setCandidateId] = useState("")
  const [review, setReview] = useState<Review | null>(null), [approvals, setApprovals] = useState<Record<string, string[]>>({}), [message, setMessage] = useState("")
  const [objectStep, setObjectStep] = useState<"done" | "present" | null>(null), [relationshipsDone, setRelationshipsDone] = useState(false), [knownName, setKnownName] = useState("")
  const [finishedRows, setFinishedRows] = useState<Review["rows"]>([])
  const [removal, setRemoval] = useState<AppMetadataRemoval>()
  const [references, setReferences] = useState<ReplacedReference[]>([])
  const [outcomes, setOutcomes] = useState<DirectoryOutcome[]>([])
  const [canDiscard, setCanDiscard] = useState<boolean | null>(null)
  const [resumeId, setResumeId] = useState(""), [inputCanDiscard, setInputCanDiscard] = useState<boolean | null>(null)
  const [savedPages, setSavedPages] = useState<SavedDirectoryPage[]>([])
  const savedOwner = useRef(""), savedPage = useRef(""), activeRestoreRef = useRef<string | null>(null), gatedRef = useRef(gated)
  savedPage.current = review?.runId ?? resumeId
  activeRestoreRef.current = activeRestore
  gatedRef.current = gated
  const generation = useRef(0), refresh = useRef(0), opened = useRef(open && active && !gated)
  opened.current = open && active && !gated
  const folderName = path.split("/")[1] ?? ""
  // Each row lists the owner's saved pages only while its review is open, never on mount.
  const discover = useRef(async (_previousId?: string, _afterAction?: boolean) => {})
  discover.current = async (previousId = "", afterAction = false) => {
    const current = ++refresh.current
    try {
      const result = await bridge.auth?.savedDirectoryRestores?.(tenant.credentials.tenantId)
      if (current !== refresh.current || !result) return
      setSavedPages(result.pages)
      if (previousId && (savedOwner.current === result.owner || result.pages.some(page => page.runId === previousId))) setResumeId(previousId)
      savedOwner.current = result.owner
    } catch {
      // A refresh after an action keeps that action's result visible.
      if (current === refresh.current && !afterAction) setMessage(ui("directoryRestore.yourSavedRestoresCouldNotBe"))
    }
  }
  useEffect(() => {
    const clear = () => {
      generation.current++; setRemoval(undefined); setActiveRestore(null); setBusy(false); setCanDiscard(null); setReview(null); setApprovals({}); setOutcomes([]); setReferences([]); setMessage(""); setResumeId(""); setInputCanDiscard(null)
      setStage("object"); setExactMembers(false); setExactOwners(false); setCandidateId(""); setObjectStep(null); setRelationshipsDone(false); setKnownName(""); setFinishedRows([])
    }
    clear(); setSavedPages([]); savedOwner.current = ""
    const unsubscribe = bridge.auth?.onAccountsChanged?.(changed => {
      if (changed.toLowerCase() !== tenant.credentials.tenantId.toLowerCase()) return
      const previousId = savedPage.current
      clear(); setSavedPages([]); refresh.current++
      if (opened.current) void discover.current(previousId)
    })
    return () => { refresh.current++; generation.current++; unsubscribe?.() }
  }, [tenant.credentials.tenantId, tenant.credentials.appId, backupId, path])
  useEffect(() => {
    if (open && active && !gated) void discover.current()
    else refresh.current++
  }, [open, active, gated, tenant.credentials.tenantId, tenant.credentials.appId, backupId, path])
  useEffect(() => {
    if (!gated) return
    setOpen(false)
    if (!activeRestoreRef.current) {
      generation.current++
      setBusy(false); setActiveRestore(null); activeRestoreRef.current = null
    }
    setCanDiscard(null); setReview(null); setApprovals({}); setOutcomes([]); setReferences([]); setMessage("")
  }, [gated])
  // Remember the object's name for the step header and for this page's entry in the saved list.
  useEffect(() => {
    const name = review ? objectNameOf(review.rows, folderName) : ""
    if (name) setKnownName(name)
    if (review?.runId && (name || savedMeta.has(review.runId))) savedMeta.set(review.runId, { name: name || savedMeta.get(review.runId)!.name, stage: review.options?.stage ?? "object", steps: stepNames(folderName, name) })
  }, [review, folderName])
  const invalidate = () => { generation.current++; setCandidateId(""); setCanDiscard(null); setReview(null); setApprovals({}); setOutcomes([]); setReferences([]); setMessage(""); setFinishedRows([]) }
  const send = async (action: "preview" | "restore" | "cancel" | "resume" | "next" | "reconcile" | "discard" | "confirm-device", targetId?: string) => {
    const run = action === "cancel" ? generation.current : ++generation.current
    const pageId = action === "resume" ? (targetId ?? resumeId) : action === "cancel" ? activeRestore : action === "discard" ? targetId : action === "reconcile" ? (targetId ?? review?.runId ?? resumeId) : review?.runId
    const affectsReview = action !== "discard" || !review || pageId === review.runId
    const allApproved = !!review && review.rows.every(row => !row.review.blocker && row.review.approvals.every(kind => approvals[row.key]?.includes(kind)))
    const stageNow = review?.options?.stage ?? stage
    /** Step 1 is finished: keep its results and move to step 2. Only when every row of the page was approved and nothing remains. */
    const advance = () => { setObjectStep("done"); setStage("relationships"); setFinishedRows(review?.rows ?? []); setReview(null); setApprovals({}); setCanDiscard(null) }
    if (action !== "cancel") { const nextActive = action === "restore" ? pageId ?? null : null; setBusy(true); setActiveRestore(nextActive); activeRestoreRef.current = nextActive }
    if (action === "restore") { setRemoval(undefined); setOutcomes([]); setReview(previous => previous && { ...previous, selection: previous.rows.filter(row => !row.review.blocker && row.review.approvals.every(kind => approvals[row.key]?.includes(kind))).map(row => row.key), unresolved: true }) }
    setMessage("")
    try {
      const response = await fetch("/api/restore-directory", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...tenant.credentials, storageAccountName: tenant.storageAccountName, backupId, path, action: action === "next" ? "preview" : action, ...(action === "next" ? { ...(review?.options ?? { stage, exactMembers, exactOwners }), previousRunId: review?.runId } : { stage, exactMembers, exactOwners }), approvals, ...(action === "confirm-device" ? { candidateId } : {}), runId: pageId, fingerprint: review?.fingerprint, mode: "replace", restoreType: "selective", selectedPolicies: [path] }) })
      const data = await response.json()
      if (generation.current !== run) return
      if (!response.ok) throw new Error(data.error ?? ui("directoryRestore.directoryRestoreCouldNotFinish"))
      if (action === "confirm-device") {
        if (!gatedRef.current && stageNow === "object") { advance(); setMessage("Device match saved. Step 2 is next: preview the groups it was in. No device was changed.") } // i18n-ignore: lab builds only
        else setMessage("Device match saved. Review its groups next. No device was changed.") // i18n-ignore: lab builds only
        return
      }
      if (data.removal) setRemoval(data.removal)
      if (data.cancelled === true && action !== "cancel") {
        if (pageId) { setResumeId(pageId); setInputCanDiscard(null) }
        setCanDiscard(null); setReview(null); setApprovals({}); setOutcomes([]); setReferences([])
        setMessage(ui("directoryRestore.directoryRestoreCancelledNoFurther"))
        return
      }
      if (data.rows && data.runId && (action !== "discard" || !review)) { setResumeId(data.runId); setInputCanDiscard(data.canDiscard === true) }
      else if (pageId === resumeId) setInputCanDiscard(data.canDiscard === true)
      if (data.rows && data.options && affectsReview) { setStage(data.options.stage); setExactMembers(data.options.exactMembers); setExactOwners(data.options.exactOwners) }
      if (affectsReview) setCanDiscard(data.canDiscard === true)
      if (!gatedRef.current && (action === "restore" || action === "reconcile" || action === "discard")) setReview(previous => {
        if (action === "discard" && previous && previous.runId !== pageId) return previous
        const current: Review | null = data.rows ? data : previous
        if (!current) return null
        const discarded = data.discarded ?? current.discarded ?? false
        return { ...current, discarded, unresolved: discarded ? false : data.unresolved ?? directoryPageUnresolved(false, current.selection ?? (data.outcomes ?? []).map((row: { key: string }) => row.key), data.outcomes ?? []) }
      })
      if (!gatedRef.current && (action === "preview" || action === "resume" || action === "next")) {
        setReview(data); setApprovals(action === "resume" ? Object.fromEntries((data.rows as Review["rows"]).filter(row => data.selection?.includes(row.key)).map(row => [row.key, row.review.approvals])) : {}); setOutcomes(action === "resume" ? data.outcomes ?? [] : []); setReferences([]); setFinishedRows([]); setMessage(data.rows.length ? ui("directoryRestore.reviewEachRowSeparately") : ui("directoryRestore.noRelationshipDifferencesRemainIn"))
        // An object that already matches needs no step 1. An object with differences is not done.
        if (action === "preview" && (data.options?.stage ?? stage) === "object") setObjectStep(previous => data.rows.length === 0 ? previous ?? "present" : null)
      }
      else if (action === "cancel") setMessage(data.cancelled ? ui("directoryRestore.cancellationRequestedInFlightResults") : ui("directoryRestore.noActiveRestoreWasCancelled"))
      else if (action === "discard") { setSavedPages(previous => previous.filter(page => page.runId !== pageId)); if (pageId === review?.runId) { setCanDiscard(false); setOutcomes([]) } setMessage(ui("directoryRestore.savedRestoreDiscardedThisPage")) }
      else {
        if (!gatedRef.current) { setOutcomes(data.outcomes ?? []); setReferences(data.replacedReferences ?? []) }
        setMessage(directoryResultMessage(data))
        if (!gatedRef.current && action === "restore" && data.status === "complete" && allApproved && !review?.more && !PRIVILEGED_REVIEW_FOLDERS.includes(folderName)) {
          if (stageNow === "object") { advance(); setMessage(ui("directoryRestore.directoryPageCompletedStep2")) } else if (stageNow === "relationships") setRelationshipsDone(true)
        }
      }
    } catch (error) { if (generation.current === run) setMessage(error instanceof Error ? error.message : ui("directoryRestore.directoryRestoreCouldNotFinish")) }
    finally {
      if (action !== "cancel" && generation.current === run) {
        // A late cancellation acknowledgement must not replace the settled restore result.
        if (action === "restore") generation.current++
        setBusy(false); setActiveRestore(null); activeRestoreRef.current = null
      }
      // Saved-page actions change which pages remain unfinished.
      if (["restore", "reconcile", "discard", "resume", "preview", "next"].includes(action) && opened.current) void discover.current("", true)
    }
  }
  /** Your unfinished saved restores, so nobody has to type an ID. */
  const unfinished = savedPages.length > 0 && <div aria-label={ui("directoryRestore.yourUnfinishedSavedRestores")} className="space-y-2">
    <h3 className={SECTION}>{ui("directoryRestore.yourUnfinishedSavedRestores")}</h3>
    <ul className="space-y-2">{savedPages.map(page => {
      const meta = savedMeta.get(page.runId), pageFolder = page.path.split("/")[1] ?? ""
      return <li key={page.runId} className={`${CARD} flex flex-wrap items-center justify-between gap-2`}>
        <div className="min-w-0"><p className={ITEM}>{meta?.name ?? savedRestoreName(pageFolder)}</p><p className={MUTED}>{meta ? ui("directoryRestore.stepNumberStep", { number: meta.stage === "relationships" ? 2 : 1, step: meta.steps[meta.stage === "relationships" ? 1 : 0] }) : ui("directoryRestore.resumeItToSeeIts")}</p></div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" className={CARD_BUTTON} disabled={busy} onClick={() => { invalidate(); setResumeId(page.runId); setInputCanDiscard(null); void send("resume", page.runId) }}>{ui("directoryRestore.resume")}</Button>
          <Button size="sm" variant="outline" className={CARD_BUTTON} disabled={busy} onClick={() => void send("reconcile", page.runId)}>{ui("directoryRestore.confirmResults")}</Button>
          <Button size="sm" variant="outline" className={CARD_BUTTON} disabled={busy} onClick={() => void send("discard", page.runId)}>{ui("common.discard")}</Button>
        </div>
      </li>
    })}</ul>
  </div>
  /** Manual entry stays available behind a disclosure. A displayed page is confirmed from its own button, so Confirm appears here only without one. */
  const manual = <details className="text-[13px] text-gray-600"><summary className="cursor-pointer">{ui("directoryRestore.enterASavedPageId")}</summary>
    <div className="mt-2 flex flex-wrap items-end gap-2"><label className="min-w-0">{ui("directoryRestore.savedPageId")}<input className="block w-full rounded border bg-white p-1 text-gray-900" disabled={busy} value={resumeId} onChange={event => { setResumeId(event.target.value); setInputCanDiscard(null) }} /></label>
      <Button size="sm" variant="outline" className={PANEL_BUTTON} disabled={busy || !resumeId} onClick={() => void send("resume")}>{ui("directoryRestore.resumeSavedPage")}</Button>
      {!review && <Button size="sm" variant="outline" className={PANEL_BUTTON} disabled={busy || !resumeId} onClick={() => void send("reconcile")}>{ui("directoryRestore.confirmThisPagesResults")}</Button>}
      {resumeId && inputCanDiscard !== false && <Button size="sm" variant="outline" className={PANEL_BUTTON} disabled={busy} onClick={() => void send("discard", resumeId)}>{ui("directoryRestore.discardEnteredPage")}</Button>}</div>
  </details>
  const folder = path.split("/")[1]!
  const device = folder === DEVICE_REVIEW_FOLDER
  const reviewLabel = folder === "Groups" ? ui("directoryRestore.reviewThisGroup") : folder === "Users" ? ui("directoryRestore.reviewThisUser")
    : device ? "Review this device" : "Review directory restore" // i18n-ignore: lab builds only
  const applications = APPLICATION_REVIEW_FOLDERS.includes(folder)
  const privileged = PRIVILEGED_REVIEW_FOLDERS.includes(folder)
  const eligibility = folder === "RoleEligibilitySchedules" || folder === "PimGroupEligibilitySchedules"
  const unit = folder === "AdministrativeUnits"
  const approved = (key: string, row: DirectoryReview) => row.approvals.every(kind => approvals[key]?.includes(kind))
  const selected = review?.rows.some(row => !row.review.blocker && approved(row.key, row.review))
  const unresolved = review?.discarded ? false : review?.unresolved ?? directoryPageUnresolved(false, review?.selection ?? outcomes.map(row => row.key), outcomes)
  // A notice that repeats across the page is said once above the rows.
  const noticeCounts = new Map<string, number>()
  for (const { review: row } of review?.rows ?? []) for (const notice of new Set(rowNotices(row))) noticeCounts.set(notice, (noticeCounts.get(notice) ?? 0) + 1)
  const sharedNotices = [...noticeCounts].filter(([, count]) => count > 1).map(([notice]) => notice)
  const steps = privileged ? null : stepNames(folder, knownName)
  const stepState = [objectStep === "done" ? ui("common.done") : objectStep === "present" ? ui("directoryRestore.alreadyInTheTenant") : "", relationshipsDone ? ui("common.done") : ""]
  const stageIndex = stage === "relationships" ? 1 : 0
  const results = outcomes.length > 0 && <DirectoryOutcomeList outcomes={outcomes} rows={review?.rows ?? finishedRows} tenantId={tenant.credentials.tenantId} />
  if (resultOnly) return <div className="pl-11 text-sm">{results}<p role="status">{uiKnown(message)}</p></div>
  return <div className="px-4 pb-3 pl-11 text-sm" data-no-select>
    <div className="flex flex-wrap items-center gap-2">
      {gated ? (
        <GatedButton feature="directoryRestore" plan={plan} size="sm" variant="outline">{reviewLabel}</GatedButton>
      ) : (
        <Button size="sm" variant="outline" className={PANEL_BUTTON} disabled={busy} aria-expanded={open} onClick={() => { setOpen(!open); invalidate() }}>{reviewLabel}</Button>
      )}
      {busy && activeRestore && (gated || !open) && <Button size="sm" variant="outline" className={PANEL_BUTTON} onClick={() => void send("cancel")}>{ui("directoryRestore.cancelDirectoryRestore")}</Button>}
    </div>
    {(gated || !open) && message && <p role="status" aria-live="polite" className="mt-1">{uiKnown(message)}</p>}
    {!gated && open && <div className="mt-3 space-y-5 rounded-lg border border-blue-200 bg-blue-50 p-4 text-gray-900">
      {steps && <ol aria-label={ui("directoryRestore.recoverySteps")} className="grid grid-cols-2 gap-3">{steps.map((label, index) => <li key={label} className="min-w-0">
        <button type="button" disabled={busy} aria-current={index === stageIndex ? "step" : undefined} onClick={() => { setStage(index ? "relationships" : "object"); invalidate() }} className={`block h-full w-full rounded-lg border px-4 py-3 text-left tracking-[-0.01em] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${index === stageIndex ? "border-foreground/25 bg-card" : "border-border bg-muted"}`}>
          <span className="block text-sm font-normal text-foreground"><span className="text-muted-foreground">{String(index + 1).padStart(2, "0")}</span> {label}{stepState[index] && <span className="text-muted-foreground"> {stepState[index]}</span>}</span>
          {stepNotes(folder) && <span className="mt-1 block text-[13px] font-normal text-muted-foreground">{stepNotes(folder)![index]}</span>}
        </button></li>)}</ol>}
      <div className="space-y-2">
        {/* i18n-ignore: lab builds only */ privileged ? <p className={MUTED}>Review the current principal, privilege and scope. For PIM schedules, compare the current and saved dates. {PRIVILEGED_RESTORE_BLOCKER}</p> : <>
          <p className={MUTED}>{ui("directoryRestore.eachChangeNeedsYourApproval")}{" "}{!applications && !device && <>{ui("directoryRestore.recreatedObjectsGetANew")}</>}</p>
          {/* i18n-ignore: lab builds only */ device ? <p className={MUTED}>Entra cannot recreate a device. If this device registered again under a new ID, confirm which live device it is now. TenuVault saves that match locally and never changes a device. Then review the groups it was in.</p>
            : applications ? <p className={MUTED}>{/* i18n-ignore: lab builds only */}Only nonempty app registration name and description updates run. Everything else is blocked, including creation, enterprise app metadata, recycle recovery, owners, consent, app roles, policy bindings, SAML signing keys, provisioning secrets and all credentials.</p>
            : folder === "Groups" && <p className={MUTED}>{ui("directoryRestore.exactMemberRemovalIsBlocked")}</p>}
          <details className="text-[13px] text-gray-600"><summary className="cursor-pointer">{ui("directoryRestore.whatIsntRestored")}</summary>
            <ul className="mt-2 list-disc space-y-1 pl-5">{Object.entries(NEVER_RESTORED).map(([name, reason]) => <li key={name}>{uiKnown(name)}: {uiKnown(reason)}</li>)}</ul></details>
        </>}
      </div>
      {unit && <label className="flex items-start gap-2"><input type="checkbox" disabled={busy} checked={exactMembers} onChange={event => { setExactMembers(event.target.checked); invalidate() }} />{/* i18n-ignore: lab builds only */}Review exact membership for this administrative unit, including members absent from the backup</label>}
      {folder === "Groups" && stage === "relationships" && <div className="space-y-2">
        <label className="flex items-start gap-2"><input type="checkbox" disabled={busy} checked={exactMembers} onChange={event => { setExactMembers(event.target.checked); invalidate() }} />{ui("directoryRestore.exactMembershipForThisGroup")}</label>
        {groupOwnerRemovalAdmitted() && <label className="flex items-start gap-2"><input type="checkbox" disabled={busy} checked={exactOwners} onChange={event => { setExactOwners(event.target.checked); invalidate() }} />{ui("directoryRestore.exactOwnershipForThisGroup")}</label>}
      </div>}
      <Button size="sm" variant="outline" className={PANEL_BUTTON} disabled={busy} onClick={() => void send("preview")}>{ui("directoryRestore.previewDirectoryChanges")}</Button>
      {unfinished}
      {manual}
      {!review && resumeId && <p className={MUTED}><UiText id="directoryRestore.savedPageResumeIdDiscard" values={{ resumeId }} components={{ span: <span className="break-all" /> }} /></p>}
      {review && <>
        <details className="text-[13px] text-gray-600"><summary className="cursor-pointer">{ui("directoryRestore.savedPageDetails")}</summary><p className="mt-1 break-all"><UiText id="directoryRestore.savedPageRunId" values={{ runId: review.runId }} components={{ span: <span /> }} />{" "}{/* i18n-ignore: lab builds only */ privileged ? "Up to 50 relationships per page." : ui("directoryRestore.upTo50ChangesPer")}</p></details>
        <div className="flex flex-wrap gap-2">
          {!privileged && <Button size="sm" variant="outline" className={PANEL_BUTTON} disabled={busy} onClick={() => void send("reconcile")}>{ui("directoryRestore.confirmThisPagesResults")}</Button>}
          {canDiscard !== false && <Button size="sm" variant="outline" className={PANEL_BUTTON} disabled={busy} onClick={() => void send("discard", review.runId)}>{ui("directoryRestore.discardSavedRestore")}</Button>}
        </div>
        {review.discarded && <p>{ui("directoryRestore.savedRestoreDiscardedThisPage")}</p>}
        {sharedNotices.length > 0 && <div aria-label={ui("directoryRestore.noticesForThisPage")} className={`${CARD} space-y-1`}>{sharedNotices.map(notice => <p key={notice} className={MUTED}>{uiKnown(notice)}</p>)}</div>}
        <div role="group" aria-label={ui("directoryRestore.directoryChanges")} className="space-y-3">{review.rows.map(({ key, review: row }) => {
          const lines = row.changes.map(changeLine).filter((line): line is string => !!line), notices = rowNotices(row).filter(notice => !sharedNotices.includes(notice))
          return <div key={key} className={`${CARD} space-y-3`}>
            <p className={ITEM}>{rowSentence(row)}</p>
            {row.deviceMatch && <div className="space-y-1">
              {row.deviceMatch.status === "matched" && row.deviceMatch.candidates.map(candidate => <p key={candidate.id} className="break-words">{/* i18n-ignore: lab builds only */}Live device: {candidate.displayName}, {candidate.operatingSystem ?? "unknown OS"}, registered {deviceDay(candidate.registrationDateTime)}</p>)}
              {row.deviceMatch.status === "suggested" && <label className="block">{/* i18n-ignore: lab builds only */}Which live device is it? <select className="ml-2 rounded border bg-white p-1 text-gray-900" disabled={busy} value={candidateId} onChange={event => setCandidateId(event.target.value)}><option value="">Choose a device</option>{row.deviceMatch.candidates.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.displayName}, {candidate.operatingSystem ?? "unknown OS"}, registered {deviceDay(candidate.registrationDateTime)}</option>)}</select></label>}
            </div>}
            {notices.map(notice => <p key={notice} className={MUTED}>{uiKnown(notice)}</p>)}
            {lines.length > 0 && <div><p className="text-gray-600">{ui("common.changes")}</p><ul className="list-disc pl-5">{lines.map(line => <li key={line} className="break-words">{line}</li>)}</ul></div>}
            {row.blocker ? <p role="status">{ui("directoryRestore.blocked")}{" "}{row.blocker === legacyPrivilegeBlocker ? PRIVILEGED_RESTORE_BLOCKER : uiKnown(row.blocker)}</p> : <div className="space-y-1">
              <label className="flex items-center gap-2"><input type="checkbox" disabled={busy || review.discarded} checked={approved(key, row)} onChange={event => setApprovals(previous => { const next = { ...previous }; if (event.target.checked) next[key] = [...row.approvals]; else delete next[key]; return next })} />{ui("common.approve")}</label>
              <p className="text-gray-600">{ui("directoryRestore.thisApproves")}</p>
              <ul className="list-disc pl-5">{row.approvals.map(kind => <li key={kind}>{uiKnown(approvalLabel[kind] ?? kind)}</li>)}</ul>
            </div>}
            <details className="text-xs text-gray-600"><summary className="cursor-pointer">{ui("common.details")}</summary>
              <div className="mt-2 space-y-1 break-all">
                <p>{privilegeText(row)}</p>
                <p>{ui("directoryRestore.scopeScope", { scope: row.scope })}</p>
                {row.principal && <p>{ui("directoryRestore.typeIdPrincipalId", { type: uiKnown(humanize(row.principal.type)), principalId: row.principal.id })}</p>}
                <p>{ui("directoryRestore.typeIdResourceId", { type: uiKnown(humanize(row.resource.type)), resourceId: row.resource.id })}</p>
                {row.changes.map(change => {
                  if (change.property === "Schedule") {
                    // Older saved reviews used null for both an unread and an absent schedule.
                    const absent = row.changes.some(entry => entry.property === "Relationship" && entry.before === "Absent")
                    return <div key={change.property} className="break-words"><span>{/* i18n-ignore: lab builds only */}Schedule</span><p>Current: {formatDirectorySchedule(change.before, eligibility, absent ? "None" : "Not read")}</p><p>Saved in backup: {formatDirectorySchedule(change.after, eligibility, "Not saved")}</p></div>
                  }
                  return <div key={change.property} className="break-words"><span>{uiKnown(change.property)}</span><p>{ui("directoryRestore.currentValue", { value: formatDirectoryValue(change.property, change.before, eligibility, "before") })}</p><p>{ui("directoryRestore.restoreValue", { value: formatDirectoryValue(change.property, change.after, eligibility, "after") })}</p></div>
                })}
              </div>
            </details>
          </div>
        })}</div>
        {review.more && <div className="space-y-2"><p className={MUTED}>{/* i18n-ignore: one text is for lab builds only */ unresolved ? ui("directoryRestore.resolveOrDiscardThisSaved") : unit ? "More relationships remain to be checked." : ui("directoryRestore.moreChangesRemainCompletedDifferences")}</p><Button size="sm" variant="outline" className={PANEL_BUTTON} disabled={busy || unresolved} onClick={() => void send("next")}>{ui("directoryRestore.previewNextPage")}</Button></div>}
        {review.temporaryAccess && selected && !review.discarded && <div className={`${CARD} space-y-2`}>
          <p className={ITEM}>{/* i18n-ignore: lab builds only */}Temporary permission for app metadata restore</p>
          <p>{/* i18n-ignore: lab builds only */}Microsoft asks for <span>{review.temporaryAccess.pack.scopes.join(" and ")}</span> only if the required permissions are missing when you start the approved restore.</p>
          <p>{/* i18n-ignore: lab builds only */}Run only one app metadata restore per tenant at a time, including across devices. Avoid granting permissions to the TenuVault app while the restore runs.</p>
          <label className="flex items-start gap-2"><input type="checkbox" checked={review.temporaryAccess.cleanup.checked} disabled readOnly />{/* i18n-ignore: lab builds only */}Remove permissions added by this restore when it ends (required)</label>
        </div>}
        {device && stage === "object" && <Button size="sm" className={PANEL_BUTTON} disabled={busy || review.discarded || !selected || review.rows.some(({ review: row }) => row.deviceMatch?.status === "suggested" && !row.deviceMatch.candidates.some(candidate => candidate.id === candidateId))} onClick={() => void send("confirm-device")}>{/* i18n-ignore: lab builds only */}Confirm device match</Button>}
        {!privileged && !(device && stage === "object") && <div className="flex flex-wrap gap-2"><Button size="sm" className={PANEL_BUTTON} disabled={busy || review.discarded || !selected} onClick={() => void send("restore")}>{ui("directoryRestore.executeApprovedChangesOrResume")}</Button>{busy && activeRestore === review.runId && <Button size="sm" variant="outline" className={PANEL_BUTTON} onClick={() => void send("cancel")}>{ui("directoryRestore.cancelDirectoryRestore")}</Button>}</div>}
      </>}
      {results}
      {folder === "Applications" && <AppMetadataRemovalNotice tenantId={tenant.credentials.tenantId} result={removal} />}
      {references.length > 0 && <div className="space-y-2"><p>{ui("directoryRestore.policiesThatStillReferenceOld")}</p>{references.map((reference, index) => <p className="break-all" key={index}>{ui("directoryRestore.pathPropertyOldIdSource", { path: reference.path, property: reference.property, source: reference.mapping.source, target: reference.mapping.target })}</p>)}</div>}
      <p role="status" aria-live="polite">{uiKnown(message)}</p>
    </div>}
  </div>
}
