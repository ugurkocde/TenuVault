import { useTenantAccess } from "@desktop/lib/tenant-access"
import { uiKnown, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
import { TenantPrompt } from "../components/TenantPrompt"
import { RestoreTargetAccess } from "../components/RestoreAccess"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ReferenceMappings } from "../features/promotion/MappingEditor"
import { rememberMappings, sessionMappings } from "../features/promotion/session-mappings"
import type { Mapping } from "../features/promotion/api"
import { AlertTriangle, ArrowRight, CheckCircle2, Clock, Loader2, Undo2, XCircle } from "lucide-react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useSelectedTenant, useTenants, type Tenant } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { canUse, LockedPreview } from "../components/PlanGate"
import { useLicense, useTenantPlan } from "../lib/license"
import { showFeaturePlanError } from "../lib/plan-dialog"
import { formatDate } from "../features/shared/change-set"
import { copyTitle } from "../../shared/sync-wording"
import {
  applySyncTarget,
  approveSyncTarget,
  discardSyncRun,
  getSyncRun,
  listSyncRuns,
  MAX_SYNC_POLICIES,
  planSync,
  syncTargetObjects,
  syncTargetGroups,
  syncTargetGroupCounts,
  previewSyncTarget,
  retrySyncTarget,
  syncPolicies,
  syncStatus,
  syncTargets,
  type PolicyOption,
  type SyncBackup,
  type SyncRun,
  type SyncStatusEntry,
  type SyncTarget,
  type SyncTargetOption,
} from "../features/sync/api"
import { awaitingReview, discardable, excludedReason, needsSecretAck, OUTCOME_CHIP, policyKey, policyStatus, readiness, relativeTime, runOutcome, type ReviewState, type RunOutcome } from "../features/sync/model"
import { card, ChooseSettings, ChooseTargets, COPY_TARGET_PLAN_NOTE, ReviewStep, Stepper, type SelectedPolicy } from "../features/sync/SyncSteps"
import { resultEntries, SyncResult } from "../features/sync/SyncResult"

const LEAD = uiSource("sync.copySettingsFromOneTenant")
const message = (error: unknown, fallback: string) => (error instanceof Error ? uiKnown(error.message) : fallback)
function runTitle(title: string): string {
  const shown = copyTitle(title)
  const match = /^Copy (\d+) polic(?:y|ies) from (.*)$/s.exec(shown)
  return match ? uiText("sync.copyCountPoliciesFromTenant", { count: Number(match[1]), tenant: match[2] }) : shown
}

/**
 * Copy to Tenants: copy selected policies from one tenant to others, one way and only when the admin starts
 * it. Choose settings, choose targets, review each target against its live state, then approve
 * and apply every ready target on its own with the chosen backup. The result view follows each
 * target's stored change set. Community sees what Copy to Tenants does and nothing else.
 */
export default function SyncPage() {
  const ui = useUiText()
  const { selectedTenant } = useSelectedTenant()
  const plan = useTenantPlan(selectedTenant?.credentials?.tenantId)
  const { status } = useLicense()
  return (
    <div className="mx-auto max-w-[1600px] space-y-6 p-6 lg:p-8">
      <div>
        <h1 className="text-4xl font-light tracking-tight text-gray-900">{ui("common.copyToTenants")}</h1>
        <p className="mt-2 max-w-2xl text-sm text-gray-600">{ui(LEAD)}</p>
      </div>
      {!selectedTenant?.credentials?.tenantId ? (
        <TenantPrompt />
      ) : !status ? (
        <div className="h-24 rounded-3xl bg-card motion-safe:animate-pulse" />
      ) : !canUse(plan, "sync") ? (
        <LockedPreview
          feature="sync"
          summary={ui(LEAD)}
          points={[
            ui("sync.pickPoliciesInOneTenant"),
            ui("sync.everyTargetIsReviewedAgainst"),
            ui("sync.theNextCopyUpdatesThe"),
            ui(COPY_TARGET_PLAN_NOTE),
          ]}
        />
      ) : (
        <SyncWorkspace key={selectedTenant.id} selected={selectedTenant} />
      )}
    </div>
  )
}

function SyncWorkspace({ selected }: { selected: Tenant }) {
  const ui = useUiText()
  const queryClient = useQueryClient()
  const tenants = useTenants().filter((tenant) => tenant.credentials?.tenantId)
  const tenantOf = (tenantId: string) => tenants.find((tenant) => tenant.credentials!.tenantId.toLowerCase() === tenantId.toLowerCase())
  const [step, setStep] = useState(1)
  const [sourceId, setSourceId] = useState(selected.credentials!.tenantId.toLowerCase())
  const [folder, setFolder] = useState<string>("ConfigurationPolicies")
  const [chosen, setChosen] = useState<Record<string, SelectedPolicy>>({})
  const [targets, setTargets] = useState<string[]>([])
  const [runId, setRunId] = useState<string | null>(null)
  const [reviews, setReviews] = useState<Record<string, ReviewState>>({})
  const [blockedTargets, setBlockedTargets] = useState<Record<string, boolean>>({})
  const reportTargetBlocked = useCallback((tenantId: string, blocked: boolean) =>
    setBlockedTargets(prev => prev[tenantId] === blocked ? prev : { ...prev, [tenantId]: blocked }), [])
  const [planning, setPlanning] = useState(false)
  const [planError, setPlanError] = useState<string | null>(null)
  const [backupChoice, setBackup] = useState<SyncBackup>("new")
  const [ack, setAck] = useState(false)
  const [includeAssignments, setIncludeAssignments] = useState(false)
  const [mappings, setMappings] = useState<Record<string, Mapping[]>>({})
  const [mappingsDirty, setMappingsDirty] = useState(false)
  // Requests of this screen, keyed `${runId}:${promotionId}`, so a pending apply or a late error
  // of one run never shows in another run.
  const [active, setActive] = useState<ReadonlySet<string>>(new Set())
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [discarding, setDiscarding] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null })
  const planRequest = useRef(0)
  const shownRun = useRef(runId)
  shownRun.current = runId
  const source = tenantOf(sourceId) ?? selected
  const pending = (id: string | null) => !!id && [...active].some((key) => key.startsWith(`${id}:`))

  // Policies and their sync status are read again when the window regains focus and after every
  // sync, rollback or new start, so a chip never shows a state from before a change.
  const policies = useQuery({ queryKey: ["sync", "policies", sourceId, folder], queryFn: () => syncPolicies(source, folder), refetchOnWindowFocus: true })
  const options = useQuery({ queryKey: ["sync", "targets", sourceId], queryFn: () => syncTargets(source) })
  const eligibleOptions = (options.data?.targets ?? []).filter((option) => option.eligible)
  const eligible = eligibleOptions.map((option) => option.tenantId)
  // A request may name several targets only when the source and every named target are on MSP.
  // MSP targets of an MSP source are read together, at most 25 per request (the route's limit);
  // every other eligible target is read on its own.
  const multiple = options.data?.multiple === true
  const batched = multiple ? eligibleOptions.filter((option) => option.multiple).map((option) => option.tenantId) : []
  const single = eligible.filter((id) => !batched.includes(id))
  const status = useQuery({
    queryKey: ["sync", "status", sourceId, eligible.join(), batched.join()],
    queryFn: async () => {
      const failed = (ids: string[]) => (error: unknown) => ({ targets: ids.map((id) => ({ targetTenantId: id, links: [], error: error instanceof Error ? error.message : String(error) })) })
      const answers = await Promise.all([
        ...Array.from({ length: Math.ceil(batched.length / 25) }, (_, index) => batched.slice(index * 25, index * 25 + 25)).map((ids) => syncStatus(source, ids).catch(failed(ids))),
        ...single.map((id) => syncStatus(source, [id]).catch(failed([id]))),
      ])
      return { targets: answers.flatMap((answer) => answer.targets) }
    },
    enabled: eligible.length > 0,
    staleTime: 10_000,
    refetchOnWindowFocus: true,
  })
  const refreshStatus = () => {
    void queryClient.invalidateQueries({ queryKey: ["sync", "status", sourceId] })
    void queryClient.invalidateQueries({ queryKey: ["sync", "policies", sourceId] })
  }
  const runs = useQuery({ queryKey: ["sync", "runs", sourceId], queryFn: () => listSyncRuns(source) })
  const run = useQuery({
    queryKey: ["sync", "run", sourceId, runId],
    queryFn: () => getSyncRun(source, runId!),
    enabled: !!runId,
    // Progress is read from the stored change sets while anything writes; nothing is timed.
    refetchInterval: (query) => (pending(runId) || query.state.data?.targets.some((target) => target.changeSet?.status === "applying") ? 1500 : false),
  })
  const runTargets = run.data?.targets ?? []
  // Check every selected target, including ones left out because they cannot back up.
  const { access, accessFor, forTenant } = useTenantAccess([sourceId, ...targets])
  const skipBlocked = !access ? ui("common.checking") : targets.some(id => accessFor(id)?.governed) ? ui("known.changeSets.theWindowsServiceRequiresA") : undefined
  const backup = skipBlocked ? "new" : backupChoice
  const readyTargets = runTargets.filter(target =>
    readiness(target, reviews[target.targetTenantId], backup, !!tenantOf(target.targetTenantId)?.resources?.storageAccountName, !!skipBlocked).state === "ready")
  const denied = [sourceId, ...readyTargets.map(t => t.targetTenantId)].map(id => forTenant(id, "restore", ["intune"])).find(Boolean)
  const restoreAccessBlocked = !access || !!denied || readyTargets.some(({ targetTenantId }) =>
    tenantOf(targetTenantId)?.credentials && blockedTargets[targetTenantId] !== false)
  // This screen's requests and their errors for the run shown, by target tenant.
  const requestOf = (target: SyncTarget) => (runId && target.promotionId ? `${runId}:${target.promotionId}` : "")
  const shownActive = new Set(runTargets.filter((target) => active.has(requestOf(target))).map((target) => target.targetTenantId))
  const shownErrors = Object.fromEntries(runTargets.flatMap((target) => (errors[requestOf(target)] ? [[target.targetTenantId, errors[requestOf(target)]!]] : [])))

  // Links per source policy, and linked policies per target, from /api/sync status.
  const statusByPolicy = useMemo(() => {
    const byPolicy = new Map<string, Array<{ tenantName: string; entry: SyncStatusEntry }>>()
    const linked: Record<string, number> = {}
    // A target whose status could not be read leaves every policy's state there unknown.
    const unread: Array<{ tenantName: string; error: string }> = []
    for (const target of status.data?.targets ?? []) {
      if (target.error) {
        unread.push({ tenantName: tenantOf(target.targetTenantId)?.name ?? target.targetTenantId, error: target.error })
        continue
      }
      linked[target.targetTenantId] = target.links.length
      for (const entry of target.links) {
        const key = policyKey(entry.folder, entry.sourceId)
        byPolicy.set(key, [...(byPolicy.get(key) ?? []), { tenantName: tenantOf(target.targetTenantId)?.name ?? target.targetTenantId, entry }])
      }
    }
    return { byPolicy, linked, unread }
  }, [status.data, tenants.length])

  const policyChip = (policy: PolicyOption) => {
    if (!eligible.length) return options.isLoading ? null : { label: ui("sync.notCopiedYet"), tone: "neutral" as const }
    if (status.isLoading) return null
    if (status.error) return { label: ui("common.unknown"), tone: "neutral" as const, title: message(status.error, ui("sync.theCopyStatusCouldNot")) }
    return policyStatus(statusByPolicy.byPolicy.get(policyKey(policy.folder, policy.id)) ?? [], statusByPolicy.unread, source.name)
  }

  const toggle = (policy: PolicyOption) => {
    const key = policyKey(policy.folder, policy.id)
    setChosen((current) => {
      const next = { ...current }
      if (key in next) delete next[key]
      else if (Object.keys(next).length < MAX_SYNC_POLICIES) next[key] = { folder: policy.folder, sourceId: policy.id, name: policy.name, platforms: policy.platforms }
      return next
    })
  }

  const toggleTarget = (option: SyncTargetOption) => {
    if (!option.eligible) return
    const multiple = options.data?.multiple === true
    const all = options.data?.targets ?? []
    setTargets((current) => {
      if (current.includes(option.tenantId)) return current.filter((id) => id !== option.tenantId)
      // A run to more than one target needs MSP on every tenant; otherwise the new choice replaces the old.
      const combine = multiple && option.multiple && current.every((id) => all.find((entry) => entry.tenantId === id)?.multiple)
      return combine ? [...current, option.tenantId].slice(0, 25) : [option.tenantId]
    })
  }

  const fetchRun = (id: string) => queryClient.fetchQuery({ queryKey: ["sync", "run", sourceId, id], queryFn: () => getSyncRun(source, id) })

  /**
   * Reads every target of a planned run against its live state, each on its own, and keeps the
   * result of a target only while `current` holds. A target no longer in review cannot be
   * approved, so it shows why. Nothing is written.
   */
  const checkTargets = async (detail: { targets: SyncTarget[] }, current: () => boolean) => {
    await Promise.all(detail.targets.map(async (target) => {
      if (!target.promotionId || !target.changeSet || target.promotion?.status === "blocked") return
      let state: ReviewState
      if (!awaitingReview(target)) state = { preview: null, error: excludedReason(target) }
      else {
        const tenant = tenantOf(target.targetTenantId)
        try {
          if (!tenant) throw new Error(ui("sync.thisTenantIsNoLonger"))
          state = { preview: await previewSyncTarget(tenant, target.promotionId), error: null }
        } catch (error) {
          state = { preview: null, error: message(error, ui("sync.thisTenantCouldNotBeRead")) }
        }
      }
      if (current()) setReviews((shown) => ({ ...shown, [target.targetTenantId]: state }))
    }))
  }

  /** Plans the run, then reads every planned target live. Nothing is written. */
  const review = async (acknowledgeRedacted: boolean) => {
    // Only the latest plan request may show its result; leaving the review or opening a recent
    // sync abandons it, and a late answer of an abandoned request is ignored.
    const token = ++planRequest.current
    const current = () => token === planRequest.current
    setPlanning(true)
    setPlanError(null)
    setReviews({})
    // A new review starts from its own plan; planning again for the acknowledgement keeps the targets shown.
    if (!acknowledgeRedacted) {
      setRunId(null)
      setBlockedTargets({})
    }
    setStep(3)
    try {
      const items = Object.values(chosen)
      const assignmentsByTarget = Object.fromEntries(targets.map((id) => [id, (mappings[id] ?? sessionMappings(sourceId, id)).filter((mapping) => mapping.confirmed)]))
      const planned = await planSync(source, { title: `Copy ${items.length} ${items.length === 1 ? "policy" : "policies"} from ${source.name}`.slice(0, 200) /* i18n-ignore: stored title */, targets, items: items.map(({ folder: type, sourceId: id }) => ({ folder: type, sourceId: id })), acknowledgeRedacted, includeAssignments, mappings: assignmentsByTarget })
      void runs.refetch()
      if (!current()) return
      setMappingsDirty(false)
      setRunId(planned.run.id)
      const detail = await fetchRun(planned.run.id)
      if (!current()) return
      await checkTargets(detail, current)
    } catch (error) {
      if (!current()) return
      if (acknowledgeRedacted) setAck(false)
      showFeaturePlanError(error)
      setPlanError(message(error, ui("sync.theCopyCouldNotBe")))
    } finally {
      if (current()) setPlanning(false)
    }
  }

  /**
   * Opens a run that was planned and never approved at Review again, with its stored plan: its
   * policies, targets and acknowledgement, and every target read against its live state again.
   */
  const continueReview = async (id: string) => {
    const token = ++planRequest.current
    const current = () => token === planRequest.current
    setPlanning(true)
    setPlanError(null)
    setReviews({})
    setNotes({})
    setErrors({})
    setDiscarding({ busy: false, error: null })
    setBlockedTargets({})
    setStep(3)
    try {
      const detail = await fetchRun(id)
      if (!current()) return
      const named = new Map(detail.targets.flatMap((target) => target.promotion?.items ?? []).map((item) => [policyKey(item.folder, item.sourceId), item.sourceName]))
      setChosen(Object.fromEntries(detail.run.items.map((item) => {
        const key = policyKey(item.folder, item.sourceId)
        return [key, { folder: item.folder, sourceId: item.sourceId, name: item.sourceName ?? named.get(key) ?? item.sourceId, platforms: chosen[key]?.platforms ?? null }]
      })))
      setTargets(detail.run.targets.map((target) => target.targetTenantId))
      setAck(detail.run.options.acknowledgeRedacted)
      setIncludeAssignments(detail.run.options.includeAssignments === true)
      // A mapping changed after this plan was made is not part of it, so the review has to run again.
      let changedSince = false
      setMappings(!detail.run.options.includeAssignments ? {} : Object.fromEntries(detail.targets.map((target) => {
        const resolutions = target.promotion?.items.flatMap((item) => item.references ?? []) ?? []
        const remembered = new Map(sessionMappings(sourceId, target.targetTenantId).map((mapping) => [`${mapping.kind}:${mapping.sourceId.toLowerCase()}`, mapping]))
        for (const { kind, sourceId, targetId, state } of resolutions) {
          const key = `${kind}:${sourceId.toLowerCase()}`
          const mapping = remembered.get(key)
          const sameTarget = mapping?.targetId.toLowerCase() === targetId?.toLowerCase()
          if (state === "mapped" && targetId) {
            if (!mapping) remembered.set(key, { kind, sourceId, targetId, confirmed: true })
            else if (!sameTarget || !mapping.confirmed) changedSince = true
          } else if (state !== "portable" && mapping?.confirmed && !sameTarget) changedSince = true
        }
        rememberMappings(sourceId, target.targetTenantId, [...remembered.values()])
        return [target.targetTenantId, [...remembered.values()]]
      })))
      setMappingsDirty(changedSince)
      setRunId(id)
      await checkTargets(detail, current)
    } catch (error) {
      if (current()) setPlanError(message(error, ui("sync.theCopyCouldNotBeRead")))
    } finally {
      if (current()) setPlanning(false)
    }
  }

  /** Discards the run shown; the main process refuses once a target was approved. */
  const discardRun = async (id: string) => {
    setDiscarding({ busy: true, error: null })
    try {
      await discardSyncRun(source, id)
      await queryClient.invalidateQueries({ queryKey: ["sync", "runs", sourceId] })
      // Only the run still shown is left; another run opened meanwhile stays as it is.
      if (shownRun.current === id) restart()
    } catch (error) {
      if (shownRun.current === id) setDiscarding({ busy: false, error: message(error, ui("sync.thisCopyCouldNotBe")) })
    } finally {
      setDiscarding((current) => (current.busy ? { ...current, busy: false } : current))
    }
  }

  /** Abandons a plan request still running, so its answer never replaces what is shown. */
  const abandonPlan = () => {
    planRequest.current++
    setPlanning(false)
  }

  /**
   * Runs one target's requests in one run; a failure is kept on that target of that run and never
   * stops another. An error that arrives after another run is shown is dropped; the stored change
   * set keeps it.
   */
  const work = async (forRun: string, target: SyncTarget, request: (tenant: Tenant, promotionId: string) => Promise<unknown>) => {
    const key = `${forRun}:${target.promotionId}`
    setActive((current) => new Set([...current, key]))
    setErrors((current) => { const next = { ...current }; delete next[key]; return next })
    try {
      const tenant = tenantOf(target.targetTenantId)
      if (!tenant || !target.promotionId) throw new Error(ui("sync.thisTenantIsNoLonger"))
      await request(tenant, target.promotionId)
    } catch (error) {
      if (shownRun.current === forRun) setErrors((current) => ({ ...current, [key]: error instanceof Error ? error.message : ui("common.theRequestFailed") }))
    } finally {
      // The stored state is read again before the target stops counting as active, so the
      // result never shows the change set as it was before the request finished.
      await queryClient.refetchQueries({ queryKey: ["sync", "run", sourceId] }).catch(() => undefined)
      setActive((current) => { const next = new Set(current); next.delete(key); return next })
      void queryClient.invalidateQueries({ queryKey: ["sync", "runs", sourceId] })
      void queryClient.invalidateQueries({ queryKey: ["sync", "status", sourceId] })
    }
  }

  const approveAndSync = () => {
    if (!runId || restoreAccessBlocked) return
    const forRun = runId
    const left: Record<string, string> = {}
    const ready = runTargets.filter((target) => {
      const state = readiness(target, reviews[target.targetTenantId], backup, !!tenantOf(target.targetTenantId)?.resources?.storageAccountName, !!skipBlocked)
      if (state.state !== "ready" && state.reason) left[target.targetTenantId] = state.reason
      return state.state === "ready"
    })
    setNotes(left)
    setStep(4)
    // Every target is approved and applied on its own, at the same time; backups queue in the engine.
    for (const target of ready) {
      const preview = reviews[target.targetTenantId]!.preview!.changeSet
      void work(forRun, target, async (tenant, id) => {
        await approveSyncTarget(tenant, id, preview, backup)
        await applySyncTarget(tenant, id, preview.contentHash, backup)
      })
    }
  }

  const retry = (target: SyncTarget) => {
    const changeSet = target.changeSet
    if (!changeSet || !runId) return
    // The route applies the choice the target was approved with; the page's draft never decides it.
    void work(runId, target, (tenant, id) => retrySyncTarget(tenant, id, changeSet.contentHash))
  }

  const openRun = (entry: SyncRun) => {
    abandonPlan()
    setRunId(entry.id)
    setNotes({})
    setErrors({})
    setDiscarding({ busy: false, error: null })
    setStep(4)
  }

  const restart = () => {
    setStep(1)
    setBackup("new")
    setChosen({})
    setTargets([])
    setRunId(null)
    setReviews({})
    setNotes({})
    setErrors({})
    setAck(false)
    setIncludeAssignments(false)
    setMappings({})
    setMappingsDirty(false)
    setPlanError(null)
    setDiscarding({ busy: false, error: null })
    refreshStatus()
  }

  // Once the run shown stops writing, the status of its policies is read again.
  const writing = runTargets.some((target) => target.changeSet?.status === "applying") || pending(runId)
  const wasWriting = useRef(false)
  useEffect(() => {
    if (wasWriting.current && !writing) refreshStatus()
    wasWriting.current = writing
  })

  const runSource = run.data ? tenantOf(run.data.run.sourceTenantId) : source
  const runPolicies = run.data ? run.data.run.items.map((item) => item.sourceName ?? chosen[policyKey(item.folder, item.sourceId)]?.name ?? runTargets.flatMap((target) => target.promotion?.items ?? []).find((entry) => policyKey(entry.folder, entry.sourceId) === policyKey(item.folder, item.sourceId))?.sourceName ?? ui("common.policy")) : []
  const platforms = Object.fromEntries(Object.values(chosen).map((policy) => [policy.sourceId.toLowerCase(), policy.platforms]))
  const sources = tenants

  return (
    <div className="space-y-6">
      <Stepper step={step} />

      <div key={step} className="sync-step">
      {step === 1 && (
        <ChooseSettings
          sources={sources}
          sourceId={sourceId}
          onSource={(id) => { setSourceId(id.toLowerCase()); setChosen({}); setTargets([]); setMappings({}); setMappingsDirty(false); setIncludeAssignments(false) }}
          folder={folder}
          onFolder={setFolder}
          policies={policies.data?.source ?? []}
          loading={policies.isLoading}
          error={policies.error ? message(policies.error, ui("common.policiesCouldNotBeRead")) : null}
          selected={chosen}
          onToggle={toggle}
          status={policyChip}
          onNext={() => setStep(2)}
        />
      )}

      {step === 2 && (
        <ChooseTargets
          sourceName={source.name}
          options={options.data?.targets ?? []}
          loading={options.isLoading}
          error={options.error ? message(options.error, ui("sync.theTenantsCouldNotBe")) : null}
          tenantOf={tenantOf}
          linked={statusByPolicy.linked}
          selected={targets}
          onToggle={toggleTarget}
          onBack={() => setStep(1)}
          onNext={() => { setAck(false); void review(false) }}
          planning={planning}
          includeAssignments={includeAssignments}
          onAssignments={setIncludeAssignments}
        />
      )}

      {step === 3 && denied && <p role="status">{denied}</p>}
      {step === 3 && readyTargets.flatMap(({ targetTenantId: id, changeSet }) => {
        const target = tenantOf(id)
        return target?.credentials && changeSet ? [<RestoreTargetAccess key={id} credentials={target.credentials} name={target.name}
          folders={changeSet.operations.map(operation => operation.folder)} onBlockedChange={blocked => reportTargetBlocked(id, blocked)} />] : []
      })}

      {step === 3 && (
        <ReviewStep
          targets={runTargets}
          reviews={reviews}
          planning={planning}
          planError={planError}
          reading={{ source: source.name, targets: targets.length }}
          tenantOf={tenantOf}
          backup={backup}
          skipBlocked={skipBlocked}
          onBackup={setBackup}
          secrets={{ needed: needsSecretAck(runTargets), acknowledged: run.data?.run.options.acknowledgeRedacted === true }}
          ack={ack}
          onAck={(checked) => {
            setAck(checked)
            // Secrets block a plan until they are acknowledged, so the acknowledgement plans again.
            if (checked && run.data?.run.options.acknowledgeRedacted !== true) void review(true)
          }}
          mappingsDirty={mappingsDirty}
          mappingPanel={includeAssignments ? (target) => {
            const id = target.targetTenantId
            const destination = tenantOf(id)
            const references = target.promotion?.items.flatMap((item) => item.references ?? []) ?? []
            if (!destination || !references.some((reference) => reference.state !== "portable")) return null
            return <div className="space-y-3 border-t border-gray-200 px-4 py-3">
              <h3 className="text-sm font-medium text-gray-900">{ui("sync.assignmentMappings")}</h3>
              <fieldset disabled={planning || pending(runId)}>
                <ReferenceMappings help={ui("sync.onlyConfirmedMappingsAreUsed")} tenant={destination} source={`sync:${sourceId}`} references={references}
                  loadObjects={(kind) => syncTargetObjects(source, id, kind)}
                  search={(query) => syncTargetGroups(source, id, query)}
                  counts={(ids) => syncTargetGroupCounts(source, id, ids)}
                  onRecheck={() => setMappingsDirty(true)}
                  mappings={mappings[id] ?? sessionMappings(sourceId, id)}
                  onChange={(next) => {
                    setMappings((previous) => ({ ...previous, [id]: next }))
                    rememberMappings(sourceId, id, next)
                    setMappingsDirty(true)
                  }} />
              </fieldset>
              <button type="button" disabled={planning || pending(runId) || !mappingsDirty} className="text-sm font-medium text-blue-700 underline disabled:text-gray-500" onClick={() => void review(ack)}>{ui("sync.reviewUpdatedMappings")}</button>
            </div>
          } : undefined}
          onBack={() => { abandonPlan(); setStep(2) }}
          onApprove={approveAndSync}
          restoreAccessBlocked={restoreAccessBlocked}
          busy={pending(runId)}
        />
      )}

      {step === 4 && (
        <section aria-label={ui("sync.copyResult")} className={`${card} p-6`}>
          {run.isLoading && <div aria-busy="true" aria-label={ui("sync.readingTheCopy")} className="sync-skeleton h-40 rounded-2xl bg-gray-100" />}
          {run.error && <p className="text-sm text-red-700">{message(run.error, ui("sync.theCopyCouldNotBeRead"))}</p>}
          {run.data && (
            <SyncResult
              source={{ name: runSource?.name ?? run.data.run.sourceTenantId, domain: runSource?.domain ?? "" }}
              policies={runPolicies}
              policyCount={run.data.run.items.length}
              entries={resultEntries(runTargets, tenantOf, shownActive, shownErrors)}
              errors={shownErrors}
              notes={notes}
              platforms={platforms}
              onRetry={retry}
              retrying={shownActive.size > 0}
              tenantOf={tenantOf}
              onChanged={() => { void run.refetch(); void runs.refetch(); refreshStatus() }}
              onContinue={runTargets.some(awaitingReview) && runId ? () => void continueReview(runId) : undefined}
              onDiscard={runId && runTargets.length > 0 && discardable(runTargets) && !shownActive.size ? () => void discardRun(runId) : undefined}
              discard={discarding}
            />
          )}
          <div className="mt-6 flex flex-wrap justify-between gap-3">
            <Button type="button" variant="ghost" onClick={restart}>{ui("sync.startANewCopy")}</Button>
          </div>
        </section>
      )}
      </div>

      <section aria-label={ui("sync.recentCopies")} className={`${card} space-y-3 p-6`}>
        <h2 className="text-lg font-semibold text-gray-900">{ui("sync.recentCopies")}</h2>
        {runs.isLoading && <div aria-busy="true" aria-label={ui("sync.loadingRecentCopies")} className="sync-skeleton h-12 rounded-2xl bg-gray-100" />}
        {runs.error && <p className="text-sm text-red-700">{message(runs.error, ui("sync.recentCopiesCouldNotBe"))}</p>}
        {runs.data && !runs.data.runs.length && <p className="text-sm text-gray-600">{ui("sync.noCopiesFromSourceName", { sourceName: source.name })}</p>}
        {!!runs.data?.runs.length && (
          <ul className="max-h-80 divide-y divide-gray-100 overflow-y-auto">
            {runs.data.runs.map((entry) => {
                            const names = entry.targets.map((target) => tenantOf(target.targetTenantId)?.name ?? target.targetTenantId)
              const from = tenantOf(entry.sourceTenantId)?.name ?? source.name
              return (
                <li key={entry.id}>
                  <button type="button" aria-pressed={runId === entry.id && step === 4} disabled={planning || discarding.busy} onClick={() => openRun(entry)} className="flex w-full flex-wrap items-center gap-3 rounded-2xl px-2 py-3 text-left transition-colors hover:bg-gray-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-60 aria-pressed:bg-secondary">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-gray-900">{runTitle(entry.title)}</span>
                      <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-gray-500">
                        <span className="truncate">{from}</span>
                        <ArrowRight className="h-3 w-3 shrink-0" aria-label={ui("common.to")} />
                        <span className="truncate" title={names.join(", ")}>{names.length === 1 ? names[0] : ui("sync.countTargets", { count: names.length })}</span>
                        <span aria-hidden="true">·</span>
                        <time dateTime={entry.createdAt} title={formatDate(entry.createdAt)} className="shrink-0">{relativeTime(entry.createdAt)}</time>
                      </span>
                    </span>
                    <OutcomeChip outcome={runOutcome(entry)} />
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </div>
  )
}

const OUTCOME_ICON = { success: CheckCircle2, warning: AlertTriangle, danger: XCircle, coral: Loader2, neutral: Undo2 } as const

/** A run's outcome as a pill with an icon; Not applied shows a clock instead of the warning sign. */
function OutcomeChip({ outcome }: { outcome: RunOutcome }) {
  const ui = useUiText()
  const { label, tone } = OUTCOME_CHIP[outcome]
  const Icon = outcome === "not-applied" ? Clock : OUTCOME_ICON[tone]
  const tones = { success: "bg-green-50 text-green-700", warning: "bg-amber-50 text-amber-800", danger: "bg-red-50 text-red-700", coral: "bg-blue-50 text-blue-700", neutral: "bg-secondary text-gray-700" }
  return (
    <span className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-medium ${tones[tone]}`}>
      <Icon className={`h-3.5 w-3.5${tone === "coral" ? " motion-safe:animate-spin" : ""}`} aria-hidden="true" />
      {ui(label)}
    </span>
  )
}
