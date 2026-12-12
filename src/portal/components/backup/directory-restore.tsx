"use client"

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
const approvalLabel: Record<string, string> = { "directory-item": "Approve this individual change", "privileged-relationship": "Approve this privileged relationship", "security-response": "Approve undoing the apparent security response", "recycle-relationships": "Approve recovered relationships and account state", "restored-directory-role": "Approve restoring a user who held a directory role", "exact-group": "Approve this removal for this group", "exact-unit": "Approve this removal for this administrative unit", "device-match": "Confirm this is the same device", "device-name-only": "I checked this device myself; it matched by name only", "ca-referenced-group": "Approve adding this device to a group Conditional Access uses" }
const deviceDay = (value: string | null) => value?.slice(0, 10) ?? "unknown date"
const legacyPrivilegeBlocker = "This relationship is available for review. A live restore and cleanup round trip is required before execution."

function formatScheduleDate(value: unknown) {
  if (typeof value !== "string") return null
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return null
  const offset = -date.getTimezoneOffset(), minutes = Math.abs(offset)
  const hoursText = String(Math.floor(minutes / 60)).padStart(2, "0")
  const minutesText = String(minutes % 60).padStart(2, "0")
  return `${date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })} (UTC${offset < 0 ? "-" : "+"}${hoursText}:${minutesText})`
}

function formatDirectorySchedule(value: unknown, eligibility: boolean, fallback: string): string {
  if (Array.isArray(value)) return value.map(schedule => formatDirectorySchedule(schedule, eligibility, fallback)).join(". ")
  if (value && typeof value === "object") {
    const schedule = value as { start?: unknown; end?: unknown }
    const status = eligibility ? "Eligible" : "Assigned"
    const start = formatScheduleDate(schedule.start), end = formatScheduleDate(schedule.end)
    if (start && end) return `${status} from ${start} to ${end}`
    if (end) return `${status} until ${end}`
    if (schedule.end === "No expiration") return start ? `${status} from ${start}. No end date` : "No end date"
    if (start) return `${status} from ${start}`
  }
  return typeof value === "string" ? value : fallback
}

function formatDirectoryValue(property: string, value: unknown, eligibility: boolean, side: "before" | "after") {
  if (value == null) return "None"
  if (property === "Relationship" || property === "present") {
    const when = side === "before" ? "now" : "after restore"
    if (value === true || value === "Present") return `${eligibility ? "Eligible" : "Assigned"} ${when}`
    if (value === false || value === "Absent") return `Not ${eligibility ? "eligible" : "assigned"} ${when}`
  }
  return typeof value === "string" ? value : JSON.stringify(value)
}

const SECTION = "text-base font-medium tracking-[-0.01em] text-balance"
const ITEM = "text-sm font-medium tracking-[-0.01em] text-balance break-words"
const CARD = "rounded-lg border border-gray-200 bg-white p-3 text-[13px] leading-5 text-gray-900"
const PANEL_BUTTON = "text-[13px]", CARD_BUTTON = "h-7 px-3 text-xs"
const MUTED = "text-pretty text-gray-600"
const humanize = (property: string) => { const text = property.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase(); return text.charAt(0).toUpperCase() + text.slice(1) }
const plain = (value: unknown): string => value == null ? "none" : typeof value === "boolean" ? (value ? "yes" : "no") : Array.isArray(value) ? value.join(", ") : typeof value === "object" ? JSON.stringify(value) : String(value)
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
/** One compact line per property change. Relationship and schedule changes read better in the sentence and in Details. */
function changeLine({ property, before, after }: DirectoryReview["changes"][number]): string | null {
  if (["present", "Relationship", "Schedule"].includes(property)) return null
  if (property === "onPremisesExtensionAttributes" && isRecord(after)) return `Extension attributes: ${Object.keys(after).join(", ")}`
  if (isRecord(after)) return `${humanize(property)}: ${Object.entries(after).map(([name, value]) => `${humanize(name)} ${plain(value)}`).join(", ")}`
  return `${humanize(property)}: ${plain(before)} → ${plain(after)}`
}
/** The profile notice repeats the Changes list, so only its closing caveat stays. */
const PROFILE_NOTICE = "Sets on the recreated user: "
const rowNotices = (row: DirectoryReview) => row.notices.map(notice => {
  const tail = notice.startsWith(PROFILE_NOTICE) && row.changes.length ? notice.lastIndexOf(". Mail, aliases") : -1
  return tail >= 0 ? notice.slice(tail + 2) : notice
})
/** A plain sentence for what approving this row does. */
function rowSentence(row: DirectoryReview): string {
  const { principal, resource, privilege } = row, removal = row.changes.some(change => change.property === "present" && change.after === false)
  if (row.deviceMatch) return `Confirm ${resource.name} is the same device`
  if (principal && privilege === "member") return `${removal ? "Remove" : "Add"} ${principal.name} ${removal ? "from" : "to"} ${resource.name}`
  if (principal && privilege === "owner") return `${removal ? "Remove" : "Add"} ${principal.name} as an owner of ${resource.name}`
  if (principal && privilege === "manager") return `Set ${principal.name} as the manager of ${resource.name}`
  if (privilege === "create") return `Recreate ${resource.name}`
  if (privilege === "recycle") return `Restore ${resource.name} from the recycle bin`
  if (privilege === "profile") return `Set the profile of ${resource.name}`
  if (privilege === "update") return `Update ${resource.name}`
  return principal ? `${principal.name} (${principal.type}): ${privilege} on ${resource.name} (${resource.type})` : `${privilege} on ${resource.name} (${resource.type})`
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
const FOLDER_KIND: Record<string, string> = { Users: "user", Groups: "group", [DEVICE_REVIEW_FOLDER]: "device" }
const stepNames = (folder: string, name: string): [string, string] => folder === DEVICE_REVIEW_FOLDER ? ["Confirm device", "Groups"] : folder === "Users" ? [`Bring back ${name || "this user"}`, "Group memberships"] : folder === "Groups" ? [`Bring back ${name || "this group"}`, "Members and owners"] : ["Directory object", "Relationships"]
/** One line under each step title. Other folders keep the title alone. */
const stepNotes = (folder: string): [string, string] | null => folder === DEVICE_REVIEW_FOLDER ? ["Confirm which live device it is now.", "Add it back to the groups it was in."] : folder === "Users" ? ["Restore it from the recycle bin or recreate it from this backup.", "Add it back to the groups it was in."] : folder === "Groups" ? ["Recreate it from this backup.", "Restore its members and owners."] : null
/** What this session learned about each saved page. The saved-page list itself carries only IDs and paths. */
const savedMeta = new Map<string, { name: string; stage: string; steps: [string, string] }>()
function directoryResultMessage({ status, warnings }: { status?: string; warnings?: string[] | null }) {
  if (status === "nothing-sent") return "No directory changes were sent for this page. You can discard the saved restore."
  if (status === "complete") return "Directory page completed. Preview again for remaining differences."
  return `Directory restore is partial. Applied changes are retained. Review the results and warnings. Resume throttled steps after the retry time. Confirm uncertain results before continuing. ${(warnings ?? []).join(" ")}`
}

function directoryOutcomeStatus({ state, deferralCause, retryAt }: DirectoryOutcome) {
  const retry = retryAt ? ` Earliest retry: ${new Date(retryAt).toLocaleString()}.` : ""
  if (state === "uncertain") return `The result is being confirmed.${retry}`
  if (state !== "deferred") return `${state}.`
  if (deferralCause === "proxy") return `Proxy authentication required. Sign in to the proxy and resume.${retry}`
  if (deferralCause === "throttle" && retryAt) return `Throttled by Microsoft Graph.${retry}`
  if (deferralCause === "role" || deferralCause === "authentication" || deferralCause === "replication") return ""
  return "Deferred before dispatch. Resume to continue."
}

function DirectoryOutcomeList({ outcomes, rows, tenantId }: { outcomes: DirectoryOutcome[]; rows?: Review["rows"]; tenantId: string }) {
  return <div className="space-y-2" aria-label="Directory page results">{outcomes.map(outcome => {
    const row = rows?.find(entry => entry.key === outcome.key)?.review
    // A recreated user has no sign-in until an admin sets it up in Entra.
    const link = outcome.state === "applied" && row?.privilege === "create" && row.resource.type === "user" && outcome.targetId ? entraUserLink(outcome.targetId) : undefined
    return <p key={outcome.key} className="break-all">
      {row?.privilege ?? "Change"}: {directoryOutcomeStatus(outcome)} {outcome.targetId && <>Target ID: {outcome.targetId}. </>}{outcome.reason}
      {link && <> <a href={inTenant(link.url, tenantId)} onClick={event => { event.preventDefault(); void bridge.app.openExternal(inTenant(link.url, tenantId)) }} className="text-blue-800 underline">Reset sign-in in Microsoft Entra</a></>}
    </p>
  })}</div>
}

const directoryFolderLabels: Record<string, string> = {
  Groups: "Group",
  Users: "User",
  Applications: "Application",
  ServicePrincipals: "Enterprise application",
  OAuth2PermissionGrants: "Delegated permission grant",
  AdministrativeUnits: "Administrative unit",
  EntraRoleAssignments: "Directory role assignment",
  RoleEligibilitySchedules: "Role eligibility schedule",
  RoleAssignmentSchedules: "Role assignment schedule",
  PimGroupEligibilitySchedules: "Group eligibility schedule",
  PimGroupAssignmentSchedules: "Group assignment schedule",
}

function savedDirectoryPageLabel(path: string) {
  const segments = path.split("/")
  const name = segments.at(-1)?.replace(/\.json$/i, "")
  if (!name) return "Directory restore"
  const folder = segments.at(-2)
  const label = folder && directoryFolderLabels[folder]
  return label ? `${label} · ${name}` : name
}

export function PendingDirectoryRestores({ tenant, active = true }: { tenant: BackupTenant; active?: boolean }) {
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
        setMessage(current => current || "Your saved restores could not be listed. Sign in to this tenant and reopen the Restore tab to try again.")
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
      if (!response.ok) throw new Error(data.error ?? "Directory restore could not finish.")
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
        setMessage("Saved restore discarded. This page can never send again.")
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
        setMessage(error instanceof Error ? error.message : "Directory restore could not finish.")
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
      summary={pending === 1 ? "1 unfinished directory restore needs confirmation" : pending > 1 ? `${pending} unfinished directory restores need confirmation` : "Directory restore updated"}
      details={pending > 0 ? "Confirmation only reads Microsoft Graph and works even if the backup was deleted or your plan changed. Discard is available after every uncertain result is resolved and never undoes applied changes." : undefined}
      action={pending === 0 && <button type="button" className={noticeActionClass} onClick={() => { setOutcomes([]); setOutcomeRunId(null); setOutcomeLabel(""); setReviewRows([]); setMessage("") }}>Dismiss</button>}
    >
      {pending > 0 && <ul className="space-y-2" aria-label="Unfinished directory restores">{savedPages.map(page => {
        const label = savedDirectoryPageLabel(page.path)
        const showShortId = !page.path || (pathCounts.get(page.path) ?? 0) > 1
        const accessibleName = showShortId ? `${label} (${page.runId.slice(0, 8)})` : label
        return <li key={page.runId} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-card px-3 py-2 text-foreground">
          <div className="min-w-0 break-words">
            {label}
            {showShortId && <span className="ml-2 font-mono text-xs text-muted-foreground" title={page.runId}>{page.runId.slice(0, 8)}</span>}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={busy} aria-label={`Confirm results for ${accessibleName}`} onClick={() => void sendSaved("reconcile", page.runId)}>{busy && activeAction?.runId === page.runId && activeAction.kind === "reconcile" ? "Confirming…" : "Confirm results"}</Button>
            {discardable[page.runId] !== false && <Button size="sm" variant="ghost" disabled={busy} aria-label={`Discard ${accessibleName}`} onClick={() => void sendSaved("discard", page.runId)}>{busy && activeAction?.runId === page.runId && activeAction.kind === "discard" ? "Discarding…" : "Discard"}</Button>}
          </div>
        </li>
      })}</ul>}
      {outcomes.length > 0 && <div className="max-h-48 overflow-auto rounded-lg border border-border/70 bg-card/80 px-3 py-2 text-xs text-foreground">
        {outcomeLabel && <p className="mb-1 font-medium">{outcomeLabel}</p>}
        <DirectoryOutcomeList outcomes={outcomes} rows={reviewRows} tenantId={tenantId} />
      </div>}
      {message && <p role="status" aria-live="polite" className="text-xs leading-relaxed">{message}</p>}
    </NoticeCard>
  </>
}

/** A bounded page of explicit approvals, outside restore all and row selection. */
export function DirectoryRestore({ tenant, backupId, path, active = true, plan = "pro", autoOpen = false }: { tenant: BackupTenant; backupId: string; path: string; active?: boolean; plan?: Plan | null; autoOpen?: boolean }) {
  const gated = !canUse(plan, "directoryRestore")
  const [open, setOpen] = useState(autoOpen), [busy, setBusy] = useState(false)
  const [stage, setStage] = useState("object"), [exactMembers, setExactMembers] = useState(false), [exactOwners, setExactOwners] = useState(false), [candidateId, setCandidateId] = useState("")
  const [review, setReview] = useState<Review | null>(null), [approvals, setApprovals] = useState<Record<string, string[]>>({}), [message, setMessage] = useState("")
  const [objectStep, setObjectStep] = useState<"done" | "present" | null>(null), [relationshipsDone, setRelationshipsDone] = useState(false), [knownName, setKnownName] = useState("")
  const [finishedRows, setFinishedRows] = useState<Review["rows"]>([])
  const [removal, setRemoval] = useState<AppMetadataRemoval>()
  const [references, setReferences] = useState<ReplacedReference[]>([])
  const [outcomes, setOutcomes] = useState<DirectoryOutcome[]>([])
  const [canDiscard, setCanDiscard] = useState<boolean | null>(null)
  const [resumeId, setResumeId] = useState(""), [inputCanDiscard, setInputCanDiscard] = useState<boolean | null>(null)
  const [activeRestore, setActiveRestore] = useState<string | null>(null)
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
      if (current === refresh.current && !afterAction) setMessage("Your saved restores could not be listed. Sign in to this tenant and reopen the review to try again.")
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
      if (!response.ok) throw new Error(data.error ?? "Directory restore could not finish.")
      if (action === "confirm-device") {
        if (!gatedRef.current && stageNow === "object") { advance(); setMessage("Device match saved. Step 2 is next: preview the groups it was in. No device was changed.") }
        else setMessage("Device match saved. Review its groups next. No device was changed.")
        return
      }
      if (data.removal) setRemoval(data.removal)
      if (data.cancelled === true && action !== "cancel") {
        if (pageId) { setResumeId(pageId); setInputCanDiscard(null) }
        setCanDiscard(null); setReview(null); setApprovals({}); setOutcomes([]); setReferences([])
        setMessage("Directory restore cancelled. No further changes will be sent. Confirm any previously sent results before continuing.")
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
        setReview(data); setApprovals(action === "resume" ? Object.fromEntries((data.rows as Review["rows"]).filter(row => data.selection?.includes(row.key)).map(row => [row.key, row.review.approvals])) : {}); setOutcomes(action === "resume" ? data.outcomes ?? [] : []); setReferences([]); setFinishedRows([]); setMessage(data.rows.length ? "Review each row separately." : "No relationship differences remain in this page.")
        // An object that already matches needs no step 1. An object with differences is not done.
        if (action === "preview" && (data.options?.stage ?? stage) === "object") setObjectStep(previous => data.rows.length === 0 ? previous ?? "present" : null)
      }
      else if (action === "cancel") setMessage(data.cancelled ? "Cancellation requested. In-flight results will be confirmed before continuing." : "No active restore was cancelled.")
      else if (action === "discard") { setSavedPages(previous => previous.filter(page => page.runId !== pageId)); if (pageId === review?.runId) { setCanDiscard(false); setOutcomes([]) } setMessage("Saved restore discarded. This page can never send again.") }
      else {
        if (!gatedRef.current) { setOutcomes(data.outcomes ?? []); setReferences(data.replacedReferences ?? []) }
        setMessage(directoryResultMessage(data))
        if (!gatedRef.current && action === "restore" && data.status === "complete" && allApproved && !review?.more && !PRIVILEGED_REVIEW_FOLDERS.includes(folderName)) {
          if (stageNow === "object") { advance(); setMessage("Directory page completed. Step 2 is next: preview it when you are ready.") } else if (stageNow === "relationships") setRelationshipsDone(true)
        }
      }
    } catch (error) { if (generation.current === run) setMessage(error instanceof Error ? error.message : "Directory restore could not finish.") }
    finally {
      if (action !== "cancel" && generation.current === run) { setBusy(false); setActiveRestore(null); activeRestoreRef.current = null }
      // Saved-page actions change which pages remain unfinished.
      if (["restore", "reconcile", "discard", "resume", "preview", "next"].includes(action) && opened.current) void discover.current("", true)
    }
  }
  /** Your unfinished saved restores, so nobody has to type an ID. */
  const unfinished = savedPages.length > 0 && <div aria-label="Your unfinished saved restores" className="space-y-2">
    <h3 className={SECTION}>Your unfinished saved restores</h3>
    <ul className="space-y-2">{savedPages.map(page => {
      const meta = savedMeta.get(page.runId), kind = FOLDER_KIND[page.path.split("/")[1] ?? ""] ?? "directory object"
      return <li key={page.runId} className={`${CARD} flex flex-wrap items-center justify-between gap-2`}>
        <div className="min-w-0"><p className={ITEM}>{meta?.name ?? `Saved ${kind} restore`}</p><p className={MUTED}>{meta ? `Step ${meta.stage === "relationships" ? 2 : 1}: ${meta.steps[meta.stage === "relationships" ? 1 : 0]}` : "Resume it to see its step."}</p></div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" className={CARD_BUTTON} disabled={busy} onClick={() => { invalidate(); setResumeId(page.runId); setInputCanDiscard(null); void send("resume", page.runId) }}>Resume</Button>
          <Button size="sm" variant="outline" className={CARD_BUTTON} disabled={busy} onClick={() => void send("reconcile", page.runId)}>Confirm results</Button>
          <Button size="sm" variant="outline" className={CARD_BUTTON} disabled={busy} onClick={() => void send("discard", page.runId)}>Discard</Button>
        </div>
      </li>
    })}</ul>
  </div>
  /** Manual entry stays available behind a disclosure. A displayed page is confirmed from its own button, so Confirm appears here only without one. */
  const manual = <details className="text-[13px] text-gray-600"><summary className="cursor-pointer">Enter a saved page ID</summary>
    <div className="mt-2 flex flex-wrap items-end gap-2"><label className="min-w-0">Saved page ID<input className="block w-full rounded border bg-white p-1 text-gray-900" disabled={busy} value={resumeId} onChange={event => { setResumeId(event.target.value); setInputCanDiscard(null) }} /></label>
      <Button size="sm" variant="outline" className={PANEL_BUTTON} disabled={busy || !resumeId} onClick={() => void send("resume")}>Resume saved page</Button>
      {!review && <Button size="sm" variant="outline" className={PANEL_BUTTON} disabled={busy || !resumeId} onClick={() => void send("reconcile")}>Confirm this page's results</Button>}
      {resumeId && inputCanDiscard !== false && <Button size="sm" variant="outline" className={PANEL_BUTTON} disabled={busy} onClick={() => void send("discard", resumeId)}>Discard entered page</Button>}</div>
  </details>
  const folder = path.split("/")[1]!
  const device = folder === DEVICE_REVIEW_FOLDER
  const reviewLabel = folder === "Groups" ? "Review this group" : folder === "Users" ? "Review this user" : device ? "Review this device" : "Review directory restore"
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
  const stepState = [objectStep === "done" ? "Done" : objectStep === "present" ? "Already in the tenant" : "", relationshipsDone ? "Done" : ""]
  const stageIndex = stage === "relationships" ? 1 : 0
  return <div className="px-4 pb-3 pl-11 text-sm" data-no-select>
    <div className="flex flex-wrap items-center gap-2">
      {gated ? (
        <GatedButton feature="directoryRestore" plan={plan} size="sm" variant="outline">{reviewLabel}</GatedButton>
      ) : (
        <Button size="sm" variant="outline" className={PANEL_BUTTON} disabled={busy} aria-expanded={open} onClick={() => { setOpen(!open); invalidate() }}>{reviewLabel}</Button>
      )}
      {busy && activeRestore && (gated || !open) && <Button size="sm" variant="outline" className={PANEL_BUTTON} onClick={() => void send("cancel")}>Cancel directory restore</Button>}
    </div>
    {(gated || !open) && message && <p role="status" aria-live="polite" className="mt-1">{message}</p>}
    {!gated && open && <div className="mt-3 space-y-5 rounded-lg border border-blue-200 bg-blue-50 p-4 text-gray-900">
      {steps && <ol aria-label="Recovery steps" className="grid grid-cols-2 gap-3">{steps.map((label, index) => <li key={label} className="min-w-0">
        <button type="button" disabled={busy} aria-current={index === stageIndex ? "step" : undefined} onClick={() => { setStage(index ? "relationships" : "object"); invalidate() }} className={`block h-full w-full rounded-lg border px-4 py-3 text-left tracking-[-0.01em] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${index === stageIndex ? "border-foreground/25 bg-card" : "border-border bg-muted"}`}>
          <span className="block text-sm font-normal text-foreground"><span className="text-muted-foreground">{String(index + 1).padStart(2, "0")}</span> {label}{stepState[index] && <span className="text-muted-foreground"> {stepState[index]}</span>}</span>
          {stepNotes(folder) && <span className="mt-1 block text-[13px] font-normal text-muted-foreground">{stepNotes(folder)![index]}</span>}
        </button></li>)}</ol>}
      <div className="space-y-2">
        {privileged ? <p className={MUTED}>Review the current principal, privilege and scope. For PIM schedules, compare the current and saved dates. {PRIVILEGED_RESTORE_BLOCKER}</p> : <>
          <p className={MUTED}>Each change needs your approval. {!applications && !device && <>Recreated objects get a new ID.</>}</p>
          {device ? <p className={MUTED}>Entra cannot recreate a device. If this device registered again under a new ID, confirm which live device it is now. TenuVault saves that match locally and never changes a device. Then review the groups it was in.</p>
            : applications ? <p className={MUTED}>Only nonempty app registration name and description updates run. Everything else is blocked, including creation, enterprise app metadata, recycle recovery, owners, consent, app roles, policy bindings, SAML signing keys, provisioning secrets and all credentials.</p>
            : folder === "Groups" && <p className={MUTED}>Exact member removal is blocked for Conditional Access targeted groups because it can affect policy enforcement. Remove those members in Microsoft Entra.</p>}
          <details className="text-[13px] text-gray-600"><summary className="cursor-pointer">What isn't restored</summary>
            <ul className="mt-2 list-disc space-y-1 pl-5">{Object.entries(NEVER_RESTORED).map(([name, reason]) => <li key={name}>{name}: {reason}</li>)}</ul></details>
        </>}
      </div>
      {unit && <label className="flex items-start gap-2"><input type="checkbox" disabled={busy} checked={exactMembers} onChange={event => { setExactMembers(event.target.checked); invalidate() }} />Review exact membership for this administrative unit, including members absent from the backup</label>}
      {folder === "Groups" && stage === "relationships" && <div className="space-y-2">
        <label className="flex items-start gap-2"><input type="checkbox" disabled={busy} checked={exactMembers} onChange={event => { setExactMembers(event.target.checked); invalidate() }} />Exact membership for this group, remove members absent from the backup</label>
        {groupOwnerRemovalAdmitted() && <label className="flex items-start gap-2"><input type="checkbox" disabled={busy} checked={exactOwners} onChange={event => { setExactOwners(event.target.checked); invalidate() }} />Exact ownership for this group, remove owners absent from the backup</label>}
      </div>}
      <Button size="sm" variant="outline" className={PANEL_BUTTON} disabled={busy} onClick={() => void send("preview")}>Preview directory changes</Button>
      {unfinished}
      {manual}
      {!review && resumeId && <p className={MUTED}>Saved page: <span className="break-all">{resumeId}</span>. Discard checks the saved owner and refuses any uncertain result locally.</p>}
      {review && <>
        <details className="text-[13px] text-gray-600"><summary className="cursor-pointer">Saved page details</summary><p className="mt-1 break-all">Saved page: <span>{review.runId}</span>. {privileged ? "Up to 50 relationships per page." : "Up to 50 changes per page, executed in batches of 20."}</p></details>
        <div className="flex flex-wrap gap-2">
          {!privileged && <Button size="sm" variant="outline" className={PANEL_BUTTON} disabled={busy} onClick={() => void send("reconcile")}>Confirm this page's results</Button>}
          {canDiscard !== false && <Button size="sm" variant="outline" className={PANEL_BUTTON} disabled={busy} onClick={() => void send("discard", review.runId)}>Discard saved restore</Button>}
        </div>
        {review.discarded && <p>Saved restore discarded. This page can never send again.</p>}
        {sharedNotices.length > 0 && <div aria-label="Notices for this page" className={`${CARD} space-y-1`}>{sharedNotices.map(notice => <p key={notice} className={MUTED}>{notice}</p>)}</div>}
        <div role="group" aria-label="Directory changes" className="space-y-3">{review.rows.map(({ key, review: row }) => {
          const lines = row.changes.map(changeLine).filter((line): line is string => !!line), notices = rowNotices(row).filter(notice => !sharedNotices.includes(notice))
          return <div key={key} className={`${CARD} space-y-3`}>
            <p className={ITEM}>{rowSentence(row)}</p>
            {row.deviceMatch && <div className="space-y-1">
              {row.deviceMatch.status === "matched" && row.deviceMatch.candidates.map(candidate => <p key={candidate.id} className="break-words">Live device: {candidate.displayName}, {candidate.operatingSystem ?? "unknown OS"}, registered {deviceDay(candidate.registrationDateTime)}</p>)}
              {row.deviceMatch.status === "suggested" && <label className="block">Which live device is it? <select className="ml-2 rounded border bg-white p-1 text-gray-900" disabled={busy} value={candidateId} onChange={event => setCandidateId(event.target.value)}><option value="">Choose a device</option>{row.deviceMatch.candidates.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.displayName}, {candidate.operatingSystem ?? "unknown OS"}, registered {deviceDay(candidate.registrationDateTime)}</option>)}</select></label>}
            </div>}
            {notices.map(notice => <p key={notice} className={MUTED}>{notice}</p>)}
            {lines.length > 0 && <div><p className="text-gray-600">Changes</p><ul className="list-disc pl-5">{lines.map(line => <li key={line} className="break-words">{line}</li>)}</ul></div>}
            {row.blocker ? <p role="status">Blocked: {row.blocker === legacyPrivilegeBlocker ? PRIVILEGED_RESTORE_BLOCKER : row.blocker}</p> : <div className="space-y-1">
              <label className="flex items-center gap-2"><input type="checkbox" disabled={busy || review.discarded} checked={approved(key, row)} onChange={event => setApprovals(previous => { const next = { ...previous }; if (event.target.checked) next[key] = [...row.approvals]; else delete next[key]; return next })} />Approve</label>
              <p className="text-gray-600">This approves:</p>
              <ul className="list-disc pl-5">{row.approvals.map(kind => <li key={kind}>{approvalLabel[kind] ?? kind}</li>)}</ul>
            </div>}
            <details className="text-xs text-gray-600"><summary className="cursor-pointer">Details</summary>
              <div className="mt-2 space-y-1 break-all">
                <p>{row.principal ? `${row.principal.name} (${row.principal.type}): ${row.privilege} on ${row.resource.name} (${row.resource.type})` : `${row.privilege} on ${row.resource.name} (${row.resource.type})`}</p>
                <p>Scope: {row.scope}</p>
                {row.principal && <p>{humanize(row.principal.type)} ID: {row.principal.id}</p>}
                <p>{humanize(row.resource.type)} ID: {row.resource.id}</p>
                {row.changes.map(change => {
                  if (change.property === "Schedule") {
                    // Older saved reviews used null for both an unread and an absent schedule.
                    const absent = row.changes.some(entry => entry.property === "Relationship" && entry.before === "Absent")
                    return <div key={change.property} className="break-words"><span>Schedule</span><p>Current: {formatDirectorySchedule(change.before, eligibility, absent ? "None" : "Not read")}</p><p>Saved in backup: {formatDirectorySchedule(change.after, eligibility, "Not saved")}</p></div>
                  }
                  return <div key={change.property} className="break-words"><span>{change.property}</span><p>Current: {formatDirectoryValue(change.property, change.before, eligibility, "before")}</p><p>Restore: {formatDirectoryValue(change.property, change.after, eligibility, "after")}</p></div>
                })}
              </div>
            </details>
          </div>
        })}</div>
        {review.more && <div className="space-y-2"><p className={MUTED}>{unresolved ? "Resolve or discard this saved page before previewing the next page. Unresolved changes keep their objects locked." : unit ? "More relationships remain to be checked." : "More changes remain. Completed differences are omitted. Blocked rows do not prevent reviewing the next page."}</p><Button size="sm" variant="outline" className={PANEL_BUTTON} disabled={busy || unresolved} onClick={() => void send("next")}>Preview next page</Button></div>}
        {review.temporaryAccess && selected && !review.discarded && <div className={`${CARD} space-y-2`}>
          <p className={ITEM}>Temporary permission for app metadata restore</p>
          <p>Microsoft asks for <span>{review.temporaryAccess.pack.scopes.join(" and ")}</span> only if the required permissions are missing when you start the approved restore.</p>
          <p>Run only one app metadata restore per tenant at a time, including across devices. Avoid granting permissions to the TenuVault app while the restore runs.</p>
          <label className="flex items-start gap-2"><input type="checkbox" checked={review.temporaryAccess.cleanup.checked} disabled readOnly />Remove permissions added by this restore when it ends (required)</label>
        </div>}
        {device && stage === "object" && <Button size="sm" className={PANEL_BUTTON} disabled={busy || review.discarded || !selected || review.rows.some(({ review: row }) => row.deviceMatch?.status === "suggested" && !row.deviceMatch.candidates.some(candidate => candidate.id === candidateId))} onClick={() => void send("confirm-device")}>Confirm device match</Button>}
        {!privileged && !(device && stage === "object") && <div className="flex flex-wrap gap-2"><Button size="sm" className={PANEL_BUTTON} disabled={busy || review.discarded || !selected} onClick={() => void send("restore")}>Execute approved changes or resume page</Button>{busy && activeRestore === review.runId && <Button size="sm" variant="outline" className={PANEL_BUTTON} onClick={() => void send("cancel")}>Cancel directory restore</Button>}</div>}
      </>}
      {outcomes.length > 0 && <DirectoryOutcomeList outcomes={outcomes} rows={review?.rows ?? finishedRows} tenantId={tenant.credentials.tenantId} />}
      {folder === "Applications" && <AppMetadataRemovalNotice tenantId={tenant.credentials.tenantId} result={removal} />}
      {references.length > 0 && <div className="space-y-2"><p>Policies that still reference old IDs need review:</p>{references.map((reference, index) => <p className="break-all" key={index}>{reference.path}, {reference.property}. Old ID: {reference.mapping.source}. New ID: {reference.mapping.target}.</p>)}</div>}
      <p role="status" aria-live="polite">{message}</p>
    </div>}
  </div>
}
