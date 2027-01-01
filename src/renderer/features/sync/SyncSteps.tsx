import { type UiKey, UiText, uiKnown, uiSource, useUiText } from "@desktop/lib/i18n"
import type { ReactNode } from "react"
import { Link } from "react-router-dom"
import { Check, Info, Copy, ShieldCheck } from "lucide-react"
import type { Tenant } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { Chip } from "~/components/dashboard/tiles"
import { cn } from "~/lib/utils"
import { bridge } from "../../lib/bridge"
import { settingsHref } from "../../lib/settings-section"
import { MAX_SYNC_POLICIES, SYNC_TYPES, type PolicyOption, type SyncBackup, type SyncTarget, type SyncTargetOption } from "./api"
import { DiffList } from "../shared/DiffList"
import { initials, readiness, reviewRows, ROW_LABEL, type ReviewRow, type ReviewState, type Tone } from "./model"
import { Skeleton, Spinner, stillReading, useElapsed } from "./loading"

export const card = "rounded-3xl bg-card shadow-[0_1px_2px_rgba(22,21,20,0.04)]"
const fieldClass = "h-10 w-full rounded-full border border-gray-200 bg-white px-4 text-sm text-gray-800 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100"

export const STEPS = [uiSource("sync.chooseSettings"), uiSource("sync.chooseTargets"), uiSource("common.review"), uiSource("common.copy")] as const

/**
 * The four steps; finished steps show a check, and the connector before a step fills once the
 * step before it is done.
 */
export function Stepper({ step }: { step: number }) {
  const ui = useUiText()
  return (
    <ol aria-label={ui("common.steps")} className="flex flex-wrap items-center gap-y-2">
      {STEPS.map((label, index) => {
        const number = index + 1
        const current = number === step
        const done = number < step
        return (
          <li key={number} aria-current={current ? "step" : undefined} className="flex items-center">
            {index > 0 && (
              <span aria-hidden="true" className="mx-1 block h-0.5 w-3 overflow-hidden rounded-full bg-border lg:mx-1.5 lg:w-8">
                <span className={cn("sync-fill block h-full rounded-full bg-green-600", number <= step ? "scale-x-100" : "scale-x-0")} />
              </span>
            )}
            <span className={cn("flex h-10 items-center gap-2 rounded-full pl-1.5 pr-4 text-sm font-medium transition-colors duration-300", current ? "bg-primary text-primary-foreground" : "bg-card text-gray-700")}>
              <span className={cn("flex size-7 items-center justify-center rounded-full text-xs font-semibold transition-colors duration-300", done ? "bg-green-600 text-white" : current ? "bg-white/15" : "bg-secondary")}>
                {done ? <Check className="sync-pop h-3.5 w-3.5" strokeWidth={3} aria-hidden="true" /> : number}
              </span>
              {ui(label)}
              {done && <span className="sr-only">{ui("sync.done")}</span>}
            </span>
          </li>
        )
      })}
    </ol>
  )
}

function CardHead({ title, description, children }: { title: string; description: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end gap-4 px-6 pb-3 pt-6">
      <div className="min-w-60 flex-1">
        <h2 className="text-lg font-semibold text-gray-900">{title}</h2>
        <p className="mt-1 text-sm text-gray-600">{description}</p>
      </div>
      {children}
    </div>
  )
}

function Footer({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center justify-between gap-3 px-6 pb-6 pt-4">{children}</div>
}

export interface SelectedPolicy { folder: string; sourceId: string; name: string; platforms: string | null }

/** Step 1: the source tenant, the policy type tabs and the policies with their sync status. */
export function ChooseSettings({ sources, sourceId, onSource, folder, onFolder, policies, loading, error, selected, onToggle, status, onNext }: {
  sources: Tenant[]
  sourceId: string
  onSource: (tenantId: string) => void
  folder: string
  onFolder: (folder: string) => void
  policies: PolicyOption[]
  loading: boolean
  error: string | null
  selected: Record<string, SelectedPolicy>
  onToggle: (policy: PolicyOption) => void
  status: (policy: PolicyOption) => { label: string; tone: Tone; title?: string } | null
  onNext: () => void
}) {
  const ui = useUiText()
  const count = Object.keys(selected).length
  const full = count >= MAX_SYNC_POLICIES
  return (
    <section aria-label={ui("sync.chooseSettings")} className={card}>
      <CardHead title={ui("sync.whatShouldBeCopied")} description={ui("sync.settingsAreReadLiveFrom")}>
        <label className="flex min-w-64 flex-col gap-1.5 text-xs font-medium text-gray-500">
          {ui("sync.sourceTenant")}
          <select className={fieldClass} value={sourceId} onChange={(event) => onSource(event.target.value)}>
            {sources.map((tenant) => <option key={tenant.credentials!.tenantId} value={tenant.credentials!.tenantId.toLowerCase()}>{tenant.name}{tenant.domain ? ` (${tenant.domain})` : ""}</option>)}
          </select>
        </label>
      </CardHead>
      <div role="group" aria-label={ui("common.policyType")} className="flex flex-wrap gap-2 px-6 pb-3">
        {SYNC_TYPES.map((type) => {
          const picked = Object.values(selected).filter((policy) => policy.folder === type.folder).length
          return (
            <button key={type.folder} type="button" aria-pressed={folder === type.folder} onClick={() => onFolder(type.folder)} className={cn("h-9 rounded-full px-3.5 text-[13px] font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring", folder === type.folder ? "bg-primary text-primary-foreground" : "bg-secondary text-gray-700 hover:bg-accent")}>
              {ui(type.label)}{picked ? ` (${picked})` : ""}
            </button>
          )
        })}
      </div>
      <div className="px-4">
        {loading && (
          <ul aria-busy="true" aria-label={ui("sync.loadingPolicies")} className="space-y-1">
            {["w-64", "w-52", "w-72", "w-56", "w-44"].map((width) => (
              <li key={width} className="grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-3 rounded-2xl p-3">
                <Skeleton className="size-4 rounded-md" />
                <span className="space-y-2">
                  <Skeleton className={cn("h-3.5 max-w-full", width)} />
                  <Skeleton className="h-3 w-28" />
                </span>
                <Skeleton className="h-6 w-24" />
              </li>
            ))}
          </ul>
        )}
        {error && <p className="px-2 text-sm text-red-700">{error}</p>}
        {!loading && !error && !policies.length && <p className="px-2 py-3 text-sm text-gray-600">{ui("sync.thisTenantHasNoPolicies")}</p>}
        {policies.length > 0 && (
          <ul className="max-h-[26rem] space-y-1 overflow-y-auto">
            {policies.map((policy) => {
              const chosen = `${policy.folder}:${policy.id.toLowerCase()}` in selected
              const chip = status(policy)
              return (
                <li key={policy.id}>
                  <label className={cn("grid cursor-pointer grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-3 rounded-2xl p-3 transition-colors", chosen ? "bg-blue-50" : "hover:bg-gray-50", !chosen && full && "cursor-not-allowed opacity-60")}>
                    <input type="checkbox" className="h-4 w-4" checked={chosen} disabled={!chosen && full} onChange={() => onToggle(policy)} />
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium text-gray-900">{policy.name}</span>
                      <span className="block truncate text-xs text-gray-500">{uiKnown(SYNC_TYPES.find((type) => type.folder === policy.folder)?.label ?? policy.folder)}{policy.platforms ? `, ${policy.platforms}` : ""}</span>
                    </span>
                    {chip ? <span key={chip.label} className="sync-fade inline-flex"><Chip tone={chip.tone} title={chip.title}>{chip.label}</Chip></span> : <span className="flex"><Skeleton className="h-6 w-24" /><span className="sr-only">{ui("common.checking")}</span></span>}
                  </label>
                </li>
              )
            })}
          </ul>
        )}
      </div>
      <Footer>
        <span className="text-sm text-gray-500">{count ? `${ui("sync.countSelected", { count })} ` : ""}{ui("sync.upToMaxPerCopy", { max: MAX_SYNC_POLICIES })}</span>
        <Button type="button" disabled={!count} onClick={onNext}>
          <Copy className="h-4 w-4" aria-hidden="true" />
          {count ? ui("sync.copyCountPolicies", { count }) : ui("common.copy")}
        </Button>
      </Footer>
    </section>
  )
}

const REASON: Record<NonNullable<SyncTargetOption["reason"]>, { chip: UiKey; title: UiKey }> = {
  plan: { chip: uiSource("sync.notInPlan"), title: uiSource("sync.thisTenantNeedsAnActive") },
  unavailable: { chip: uiSource("common.notAvailable"), title: uiSource("sync.signInToThisTenant") },
}

export const COPY_TARGET_PLAN_NOTE = uiSource("sync.eachCopyGoesToOne")

/** Step 2: pick eligible targets. Pro allows one target per run. */
export function ChooseTargets({ sourceName, options, loading, error, tenantOf, linked, selected, onToggle, onBack, onNext, planning, includeAssignments, onAssignments }: {
  sourceName: string
  options: SyncTargetOption[]
  loading: boolean
  error: string | null
  tenantOf: (tenantId: string) => Tenant | undefined
  linked: Record<string, number>
  selected: string[]
  onToggle: (option: SyncTargetOption) => void
  onBack: () => void
  onNext: () => void
  planning: boolean
  includeAssignments: boolean
  onAssignments: (value: boolean) => void
}) {
  const ui = useUiText()
  const singleTargetOnly = options.some((option) => option.eligible && !option.multiple)
  return (
    <section aria-label={ui("sync.chooseTargets")} className={card}>
      <CardHead title={ui("sync.whereShouldTheseSettingsGo")} description={ui("sync.pickTheTenantsToCopy", { sourceName })} />
      <div className="px-6 pb-3">
        {loading && (
          <div aria-busy="true" aria-label={ui("sync.checkingTheTenants")} className="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-3">
            {[0, 1, 2].map((index) => (
              <div key={index} className="space-y-3 rounded-2xl bg-gray-50 p-4">
                <Skeleton className="size-9 bg-gray-200" />
                <Skeleton className="h-3.5 w-32 bg-gray-200" />
                <Skeleton className="h-3 w-24 bg-gray-200" />
              </div>
            ))}
          </div>
        )}
        {error && <p className="text-sm text-red-700">{error}</p>}
        {!loading && !error && !options.length && <p className="text-sm text-gray-600">{ui("sync.connectAnotherTenantToCopy")}</p>}
        {options.length > 0 && (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-3">
            {options.map((option) => {
              const tenant = tenantOf(option.tenantId)
              const name = tenant?.name ?? option.tenantId
              const chosen = selected.includes(option.tenantId)
              const reason = option.reason ? REASON[option.reason] : null
              const count = linked[option.tenantId] ?? 0
              return (
                <button
                  key={option.tenantId}
                  type="button"
                  aria-pressed={chosen}
                  aria-disabled={!option.eligible || undefined}
                  title={uiKnown(reason?.title)}
                  onClick={() => onToggle(option)}
                  className={cn("rounded-2xl border-2 p-4 text-left transition-[border-color,background-color,box-shadow,transform] focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring", chosen ? "border-coral-500 bg-blue-50" : "border-transparent bg-gray-50", option.eligible ? "motion-safe:hover:-translate-y-0.5 hover:shadow-[0_6px_20px_-8px_rgba(22,21,20,0.25)]" : "cursor-not-allowed opacity-70")}
                >
                  <span className="flex items-center justify-between">
                    <span className="flex size-9 items-center justify-center rounded-full bg-card text-[11px] font-bold text-gray-700">{initials(name)}</span>
                    {option.eligible && <span aria-hidden="true" className={cn("flex size-5 items-center justify-center rounded-md border-2", chosen ? "border-coral-500 bg-coral-500 text-white" : "border-gray-400 bg-card")}>{chosen && <Check className="h-3 w-3" strokeWidth={3} />}</span>}
                  </span>
                  <span className="mt-3 block truncate text-sm font-semibold text-gray-900">{name}</span>
                  <span className="block truncate text-xs text-gray-500">{tenant?.domain || option.tenantId}</span>
                  <span className="mt-3 flex min-h-6 flex-wrap gap-1.5">
                    {option.eligible && !option.multiple && <Chip>{ui("sync.availableOnPro")}</Chip>}
                    {reason && <Chip>{ui(reason.chip)}</Chip>}
                    {count > 0 && <Chip tone="success">{ui("sync.countPoliciesLinked", { count })}</Chip>}
                  </span>
                </button>
              )
            })}
          </div>
        )}
        <label className="mt-4 flex items-start gap-3 rounded-2xl border border-gray-200 p-4 text-sm">
          <input type="checkbox" checked={includeAssignments} onChange={(event) => onAssignments(event.target.checked)} className="mt-1 h-4 w-4" />
          <span>
            <span className="block font-medium text-gray-900">{ui("sync.includeAssignments")}</span>
            <span className="text-xs text-gray-600">{ui("sync.includeAssignmentsHelp")}</span>
          </span>
        </label>
        {singleTargetOnly && (
          <p className="mt-3 flex items-center gap-2.5 rounded-2xl bg-secondary px-4 py-3 text-sm text-gray-700">
            <Info className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              {ui(COPY_TARGET_PLAN_NOTE)}{" "}
              <button type="button" className="font-semibold underline underline-offset-2" onClick={() => void bridge.license.open("buy", { source: "sync-targets" })}>{ui("common.seePlans")}</button>
            </span>
          </p>
        )}
      </div>
      <Footer>
        <Button type="button" variant="ghost" onClick={onBack}>{ui("common.back")}</Button>
        <Button type="button" disabled={!selected.length || planning} onClick={onNext}>
          {planning ? ui("sync.readingTheTenants") : selected.length ? ui("sync.reviewCountTenants", { count: selected.length }) : ui("common.review")}
        </Button>
      </Footer>
    </section>
  )
}

const NOTE_TONE = { danger: "text-red-700", warning: "text-amber-800", neutral: "text-gray-500" } as const

/** Step 3: what each target gets, why a target is left out, the secret acknowledgement and the backup choice. */
export function ReviewStep({ targets, reviews, planning, planError, reading, tenantOf, backup, skipBlocked, onBackup, secrets, ack, onAck, onBack, onApprove, busy, restoreAccessBlocked, mappingPanel, mappingsDirty }: {
  targets: SyncTarget[]
  /** What the plan reads while it runs: the source tenant and how many targets. */
  reading: { source: string; targets: number }
  reviews: Record<string, ReviewState>
  planning: boolean
  planError: string | null
  tenantOf: (tenantId: string) => Tenant | undefined
  backup: SyncBackup
  skipBlocked?: string
  onBackup: (backup: SyncBackup) => void
  secrets: { needed: boolean; acknowledged: boolean }
  ack: boolean
  onAck: (checked: boolean) => void
  onBack: () => void
  onApprove: () => void
  mappingPanel?: (target: SyncTarget) => ReactNode
  mappingsDirty: boolean
  busy: boolean
  restoreAccessBlocked: boolean
}) {
  const ui = useUiText()
  const states = targets.map((target) => readiness(target, reviews[target.targetTenantId], backup, !!tenantOf(target.targetTenantId)?.resources?.storageAccountName, !!skipBlocked))
  const ready = states.filter((state) => state.state === "ready").length
  const inSync = states.filter((state) => state.state === "in-sync").length
  const checking = planning || states.some((state) => state.state === "checking")
  const gated = secrets.needed && !(ack && secrets.acknowledged)
  // Nothing is written when no target has a change to review: the backup choice does not apply.
  const writes = planning || targets.some((target) => !!target.changeSet && target.promotion?.status !== "blocked")
  const option = (value: SyncBackup, label: string, description: ReactNode, disabled = false) => (
    <label className={cn("flex items-start gap-3 rounded-2xl border p-4 text-sm", disabled ? "cursor-not-allowed bg-gray-50" : "cursor-pointer", backup === value ? "border-primary bg-blue-50/60" : "border-gray-200")}>
      <input type="radio" name="sync-backup" disabled={disabled} value={value} checked={backup === value} onChange={() => onBackup(value)} className="mt-1 h-4 min-h-0 w-4 shrink-0" />
      <span><span className="font-medium text-gray-900">{label}</span><span className="mt-1 block text-xs leading-5 text-gray-600">{description}</span></span>
    </label>
  )
  return (
    <section aria-label={ui("common.review")} className={card}>
      <CardHead title={ui("sync.reviewAgainstEachTarget")} description={ui("sync.tenuvaultReadEveryTargetTenant")} />
      <div className="space-y-3 px-6">
        {planError && <p role="alert" className="rounded-2xl bg-red-50 p-3 text-sm text-red-800">{planError}</p>}
        {planning && !targets.length && <PlanningPanel source={reading.source} targets={reading.targets} />}
        {targets.map((target, index) => {
          const tenant = tenantOf(target.targetTenantId)
          const name = tenant?.name ?? target.targetTenantId
          const state = states[index]!
          const review = reviews[target.targetTenantId]
          const rows = reviewRows(target, review?.preview ?? null)
          const changes = rows.filter((row) => row.kind === "create" || row.kind === "update").length
          return (
            <div key={target.targetTenantId} className="sync-node overflow-hidden rounded-2xl bg-gray-50" style={{ animationDelay: `${index * 60}ms` }}>
              <header className="flex items-center gap-3 px-4 py-3">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-card text-[11px] font-bold text-gray-700">{initials(name)}</span>
                <span className="min-w-0 flex-1"><span className="block truncate text-sm font-semibold text-gray-900">{name}</span><span className="block truncate text-xs text-gray-500">{tenant?.domain}</span></span>
                <span key={state.state} className="sync-fade inline-flex">
                  {state.state === "ready" ? <Chip tone="success">{ui("sync.readyCountChanges", { count: changes })}</Chip> : state.state === "in-sync" ? <Chip tone="success">{ui("sync.alreadyUpToDate")}</Chip> : state.state === "checking" ? <Chip>{ui("common.checking")}</Chip> : <Chip tone="danger">{ui("sync.leftOut")}</Chip>}
                </span>
              </header>
              {state.reason && <p className="border-t border-gray-200 px-4 py-2.5 text-sm text-red-700">{uiKnown(state.reason)}</p>}
              {backup === "none" && !tenant?.resources?.storageAccountName && state.state === "ready" && <p className="border-t border-gray-200 px-4 py-2.5 text-sm text-amber-800">{ui("sync.rollbackNeedsBackupStorageInThis")}</p>}
              {state.state === "checking" ? <CheckingRows count={Math.max(1, rows.length)} /> : (
              <ul className="sync-fade">
                {rows.map((row) => (
                  <li key={row.key} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2 border-t border-gray-200 px-4 py-2.5 text-sm">
                    <span className="min-w-0">
                      <span className="block text-gray-900">{row.name}</span>
                      {row.kind === "same" && <span className="block text-xs text-gray-500">{ui("sync.noSettingDiffersFromThe")}</span>}
                      {row.kind === "skip" && <span className="block text-xs text-gray-500">{ui("sync.neitherThisPolicyNorIts")}</span>}
                      {row.changes && (
                        <details className="my-1.5">
                          <summary className="w-fit cursor-pointer rounded-full text-xs font-medium text-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{ui("sync.showWhatIsWritten")}</summary>
                          <div className="mt-1.5"><DiffList entries={row.changes.entries} truncated={row.changes.truncated} /></div>
                        </details>
                      )}
                      {row.assignments && <AssignmentChange create={row.kind === "create"} {...row.assignments} />}
                      {row.notes.map((note, noteIndex) => <span key={noteIndex} className={cn("block text-xs", NOTE_TONE[note.tone])}>{uiKnown(note.message)}</span>)}
                    </span>
                    <Chip tone={ROW_LABEL[row.kind].tone}>{ui(ROW_LABEL[row.kind].label)}</Chip>
                  </li>
                ))}
              </ul>
              )}
              {mappingPanel?.(target)}
              {(review?.preview?.sourceChanges.length ?? 0) > 0 && (
                <ul className="list-disc border-t border-gray-200 py-2.5 pl-8 pr-4 text-xs text-amber-800">{review!.preview!.sourceChanges.map((line, lineIndex) => <li key={lineIndex}>{uiKnown(line)}</li>)}</ul>
              )}
              {(review?.preview?.changeSet.irreversible.length ?? 0) > 0 && (
                <div className="border-t border-gray-200 px-4 py-2.5 text-xs text-gray-600">
                  <p className="font-medium text-gray-900">{ui("sync.cannotBeUndoneAutomatically")}</p>
                  <ul className="mt-1 list-disc pl-4">{review!.preview!.changeSet.irreversible.map((line, lineIndex) => <li key={lineIndex}>{uiKnown(line)}</li>)}</ul>
                </div>
              )}
            </div>
          )
        })}
        {secrets.needed && (
          <label className="flex cursor-pointer items-start gap-2.5 rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0" checked={ack} disabled={planning} onChange={(event) => onAck(event.target.checked)} />
            <span>{ui("sync.iUnderstandThatSecretsIn")}{ack && !secrets.acknowledged && planning ? ` ${ui("sync.planningAgainWithThisAcknowledgement")}` : ""}</span>
          </label>
        )}
        {writes && <fieldset className="pt-2">
          <legend className="text-sm font-medium text-gray-800">{ui("common.backupBeforeChanges")}</legend>
          <div className="mt-2 grid gap-2 md:grid-cols-2">
            {option("new", ui("sync.backUpFirst"), ui("sync.eachTargetIsBackedUpFirst"))}
            {option("none", ui("common.skipTheBackup"), skipBlocked ?? ui("sync.rollbackStillWorksFromThe"), !!skipBlocked)}
          </div>
          {backup === "new" && targets.some((target) => !tenantOf(target.targetTenantId)?.resources?.storageAccountName) && (
            <p className="mt-2 text-xs text-gray-500"><UiText id="sync.aTenantWithoutBackupStorage" components={{ a: <Link to={settingsHref("signin")} className="text-blue-700 underline" /> }} /></p>
          )}
        </fieldset>}
      </div>
      <Footer>
        <Button type="button" variant="ghost" onClick={onBack}>{ui("common.back")}</Button>
        <span className="text-sm text-gray-500">{!writes ? ui("sync.nothingIsWritten") : backup === "new" ? ui("sync.eachTargetIsBackedUp") : ui("sync.noBackupIsTakenRollback")}</span>
        <Button type="button" disabled={busy || restoreAccessBlocked || checking || gated || mappingsDirty || !(ready || inSync)} onClick={onApprove}>
          <ShieldCheck className="h-4 w-4" aria-hidden="true" />
          {/* No count until a target is ready: while planning or checking there is nothing to approve yet. */}
          {ready ? ui("sync.approveAndCopyToCount", { count: ready }) : inSync && !checking ? ui("sync.continueNothingToWrite") : ui("sync.approveAndCopy")}
        </Button>
      </Footer>
    </section>
  )
}

/** The targeting a copy writes and, for a linked policy, what it replaces. */
function AssignmentChange({ create, current, proposed, same }: { create: boolean } & NonNullable<ReviewRow["assignments"]>) {
  const ui = useUiText()
  const list = (targets: string[]) => targets.length ? targets.join("; ") : ui("common.noneInline")
  if (create || same) return <span className="block text-xs text-gray-500">{ui("sync.assignmentsTargets", { targets: list(proposed) })}</span>
  const removesAll = !proposed.length && current?.length !== 0
  return (
    <>
      <span className="block text-xs text-gray-700">{current ? ui("sync.assignmentsNowTargets", { targets: list(current) }) : ui("sync.assignmentsNowUnread")}</span>
      <span className="block text-xs text-gray-700">{ui("sync.assignmentsAfterTargets", { targets: list(proposed) })}</span>
      {removesAll && <span className="block text-xs text-amber-800">{ui("sync.copyRemovesAllAssignments")}</span>}
    </>
  )
}

/** The plan running: what is being read, an indeterminate bar, and the seconds once it is slow. */
function PlanningPanel({ source, targets }: { source: string; targets: number }) {
  const ui = useUiText()
  const elapsed = stillReading(useElapsed(true))
  return (
    <div role="status" className="sync-node rounded-2xl bg-gray-50 p-5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Spinner />
        <p className="text-sm font-medium text-gray-900">{ui("sync.readingSourceAndCountTarget", { count: targets, source })}</p>
        {elapsed && <span className="ml-auto text-xs tabular-nums text-gray-500">{elapsed}</span>}
      </div>
      <p className="mt-1.5 pl-[1.625rem] text-xs text-gray-500">{ui("sync.theCopyIsPlannedFrom")}</p>
      <div className="mt-4 h-1 overflow-hidden rounded-full bg-gray-200">
        <div className="run-indeterminate h-full w-1/3 rounded-full bg-coral-500" />
      </div>
    </div>
  )
}

/** A planned target while its live preview is read: what happens, the seconds once slow, and placeholder rows. */
function CheckingRows({ count }: { count: number }) {
  const ui = useUiText()
  const elapsed = stillReading(useElapsed(true))
  return (
    <div role="status" className="border-t border-gray-200">
      <p className="flex items-center gap-2 px-4 py-2.5 text-xs text-gray-600">
        <Spinner />
        {ui("sync.checkingAgainstTheLiveTenant")}{elapsed ? `. ${elapsed}` : ""}
      </p>
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="flex items-center justify-between gap-4 border-t border-gray-200 px-4 py-3">
          <Skeleton className={cn("h-3.5 bg-gray-200", index % 2 ? "w-40" : "w-56")} />
          <Skeleton className="h-6 w-20 bg-gray-200" />
        </div>
      ))}
    </div>
  )
}
