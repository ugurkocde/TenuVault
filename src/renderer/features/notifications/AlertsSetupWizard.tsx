import { useTenantAccess } from "@desktop/lib/tenant-access"
import { WORKLOADS } from "../../../shared/managed-access"
import { type UiKey, UiText, uiKnown, uiLanguage, uiSource, useUiText, uiEnglish } from "@desktop/lib/i18n"
import { resolveIncludeActor } from "../../../shared/notifications/actors"
import { useEffect, useMemo, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { Bell, Check, CheckCircle2, ChevronLeft, Cloud, Copy, ExternalLink, Loader2, Mail, Monitor, TriangleAlert, WandSparkles } from "lucide-react"
import type { Tenant } from "~/contexts/TenantContext"
import { Chip, Tile } from "~/components/dashboard/tiles"
import { Button } from "~/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { Input } from "~/components/ui/input"
import { LOCAL_STORAGE_PREFIX } from "../../../shared/constants"
import { buildSetupAlerts, DEFAULT_SETUP_CHOICES, deployWatcherToAzureUrl, parseWatcherSetup, setupState, setupWatchNeeds, usesReservedHeader, watcherSetupCommand, webhookTemplateValues, WATCHER_GUIDE_URL, type SetupChoices } from "../../../shared/notifications/setup"
import { RESERVED_HEADER_MESSAGE } from "../../../shared/notifications/webhook-presets"
import { bridge } from "../../lib/bridge"
import { scriptWithHeader, setupScriptWithHeader } from "../../lib/script-header"
import { settingsHref } from "../../lib/settings-section"
import { toast } from "../../lib/toast"
import { CHANNEL_KIND_LABELS, notificationsApi, serviceList, type NotificationsStatus, type WatcherDeployView, type WatcherPreflight } from "./api"
import { useOptionalPermission } from "./optional-permissions"
import { WatcherDeployProgress } from "./WatcherDeployProgress"

type Destination = "existing" | "local" | "teams" | "email"
type Phase = "idle" | "running" | "failed" | "done"
interface ProgressStep { id: "destination" | "alerts" | "watching" | "test" | "azure"; count?: number }

const STEPS = [uiSource("notifications.whereAlertsGo"), uiSource("notifications.whatAlertsYou"), uiSource("notifications.whileThisComputerIsOff"), uiSource("notifications.reviewAndTurnOn")] as const
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const MISSING_LABELS: Record<string, UiKey> = {
  destination: uiSource("notifications.noDestinationYet"),
  alert: uiSource("notifications.noWorkingAlertYet"),
  "intune-watching": uiSource("notifications.intuneChangeWatchingIsOff"),
  "conditional-access-watching": uiSource("notifications.conditionalAccessChangeWatchingIs"),
}

/**
 * The first-run card on the Alerts tab: what is missing, in order, and one button that
 * fixes it. Shown only while the setup cannot send; a working setup needs no banner.
 */
/** A button that opens the setup, for places that stay mounted after setup completes. */
export function SetupWizardButton({ tenant, data, onChanged, label }: { tenant: Tenant; data: NotificationsStatus; onChanged: () => void; label?: string }) {
  const ui = useUiText()
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button type="button" variant="ghost" size="sm" disabled={!data.licensed} onClick={() => setOpen(true)}>
        <WandSparkles className="h-4 w-4" aria-hidden="true" />{label ?? ui("notifications.setupWizard")}
      </Button>
      {open && <SetupWizard tenant={tenant} data={data} onClose={() => setOpen(false)} onChanged={onChanged} />}
    </>
  )
}

function useDeploymentReason(tenant: Tenant) {
  const { reason } = useTenantAccess(tenant.credentials?.tenantId)
  return reason("config.edit") ?? reason("restore", WORKLOADS)
}

export function SetupStatusCard({ tenant, data, onChanged }: { tenant: Tenant; data: NotificationsStatus; onChanged: () => void }) {
  const ui = useUiText()
  const [open, setOpen] = useState(false)
  const state = setupState(data)
  const denied = useDeploymentReason(tenant)
  const deploy = !denied && data.watcherDeploy && ["running", "blocked", "failed", "interrupted"].includes(data.watcherDeploy.state) ? data.watcherDeploy : null
  // An open setup survives the refresh its own run triggers: completing setup must not
  // unmount the dialog (or remount it from step one) before its result can be read. The
  // dialog therefore stays the second child whether the card shows or not.
  if (!data.licensed || (state.complete && !deploy && !open)) return null
  const started = data.channels.length > 0 || data.rules.length > 0
  const deployStep = deploy?.steps.find((step) => step.status === "running" || step.status === "blocked" || step.status === "failed")
  return (
    <>
    {deploy && (
    <Tile aria-labelledby="alerts-azure-setup-heading" className="gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h3 id="alerts-azure-setup-heading" className="text-lg font-medium text-gray-900">{ui("notifications.finishTheAzureWatcherSetup")}</h3>
          <p className="max-w-2xl text-sm text-gray-700">
            {uiKnown(deploy.error) ?? (deploy.state === "running" ? ui("notifications.runningStepThisComputerKeeps", { step: uiKnown(deployStep?.label) ?? ui("notifications.checkingAzure") }) : ui("notifications.thisComputerKeepsWatchingUntil"))}
          </p>
        </div>
        <Button type="button" onClick={() => setOpen(true)}>
          <Cloud className="h-4 w-4" aria-hidden="true" />
          {ui("notifications.continueAzureSetup")}
        </Button>
      </div>
    </Tile>
    )}
    {!state.complete && !deploy && (
    <Tile aria-labelledby="alerts-setup-heading" className="gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h3 id="alerts-setup-heading" className="text-lg font-medium text-gray-900">
            {started ? ui("notifications.finishSettingUpAlerts") : ui("notifications.setUpAlertsInAbout")}
          </h3>
          <p className="max-w-2xl text-sm text-gray-700">
            {ui("notifications.pickWhereAlertsGoAnd")}
          </p>
        </div>
        <Button type="button" onClick={() => setOpen(true)}>
          <WandSparkles className="h-4 w-4" aria-hidden="true" />
          {started ? ui("notifications.finishSetup") : ui("notifications.setUpAlerts")}
        </Button>
      </div>
      <ul className="space-y-1.5 text-sm" aria-label={ui("notifications.whatIsStillMissing")}>
        <StatusLine done={state.hasDestination} label={state.hasDestination ? ui("notifications.destinationReady") : ui(MISSING_LABELS.destination!)} />
        <StatusLine done={state.hasWorkingAlert} label={state.hasWorkingAlert ? ui("notifications.anAlertCanSend") : ui(MISSING_LABELS.alert!)} />
        {state.watching.intune !== null && <StatusLine done={state.watching.intune} label={state.watching.intune ? ui("notifications.intuneChangesAreWatched") : ui(MISSING_LABELS["intune-watching"]!)} />}
        {state.watching.conditionalAccess !== null && (
          <StatusLine done={state.watching.conditionalAccess} label={state.watching.conditionalAccess ? ui("notifications.conditionalAccessChangesAreWatched") : ui(MISSING_LABELS["conditional-access-watching"]!)} />
        )}
      </ul>
    </Tile>
    )}
    {open && <SetupWizard tenant={tenant} data={data} onClose={() => setOpen(false)} onChanged={onChanged} />}
    </>
  )
}

function StatusLine({ done, label }: { done: boolean; label: string }) {
  return (
    <li className="flex items-center gap-2">
      {done ? <CheckCircle2 className="h-4 w-4 shrink-0 text-green-700" aria-hidden="true" /> : <span className="size-4 shrink-0 rounded-full border border-gray-300" aria-hidden="true" />}
      <span className={done ? "text-gray-700" : "font-medium text-gray-900"}>{label}</span>
    </li>
  )
}

function OptionCard({ name, selected, disabled, onSelect, icon, title, description, children }: {
  name: string
  selected: boolean
  disabled?: boolean
  onSelect: () => void
  icon: React.ReactNode
  title: string
  description: string
  children?: React.ReactNode
}) {
  return (
    <div className={`rounded-lg border p-4 ${selected ? "border-gray-900 dark:border-gray-200" : "border-gray-200 dark:border-gray-800"} ${disabled ? "opacity-60" : ""}`}>
      <label className={`flex w-full items-start gap-3 rounded-lg text-left ${disabled ? "cursor-not-allowed" : "cursor-pointer"}`}>
        <input type="radio" name={name} className="mt-0.5 size-4 shrink-0 accent-coral-600" checked={selected} disabled={disabled} onChange={onSelect} />
        <span className="space-y-0.5">
          <span className="flex items-center gap-2 text-sm font-medium text-gray-900">{icon}{title}</span>
          <span className="block text-sm text-gray-700">{description}</span>
        </span>
      </label>
      {selected && children}
    </div>
  )
}

/** The guided first setup. Advanced options stay in the tabs; this only makes the calls they make, in order. */
export function SetupWizard({ tenant, data, onClose, onChanged }: { tenant: Tenant; data: NotificationsStatus; onClose: () => void; onChanged: () => void }) {
  const ui = useUiText()
  const enabledChannels = data.channels.filter((channel) => channel.enabled)
  const denied = useDeploymentReason(tenant)
  const activeDeploy = !denied && data.watcherDeploy && data.watcherDeploy.state !== "complete" && data.watcherDeploy.state !== "cancelled" ? data.watcherDeploy : null
  const [step, setStep] = useState(activeDeploy ? 4 : 0)
  const [destination, setDestination] = useState<Destination>(enabledChannels.length ? "existing" : "local")
  const [existingId, setExistingId] = useState(enabledChannels[0]?.id ?? "")
  const [actorChoices, setActorChoices] = useState<Record<string, boolean>>({})
  const [teamsUrl, setTeamsUrl] = useState("")
  const [email, setEmail] = useState("")
  const [choices, setChoices] = useState<SetupChoices>(DEFAULT_SETUP_CHOICES)
  const [azure, setAzure] = useState<"later" | "native" | "advanced">(activeDeploy ? "native" : "later")
  const [alertEmail, setAlertEmail] = useState(activeDeploy?.plan.alertEmail ?? "")
  const [hybridWorkerGroup, setHybridWorkerGroup] = useState(activeDeploy?.plan.hybridWorkerGroup ?? "")
  const [noFailureAlert, setNoFailureAlert] = useState(activeDeploy?.plan.noFailureAlert ?? false)
  const resourceValue = (value: string | undefined) => value && value !== "local" ? value : ""
  const [subscriptionId, setSubscriptionId] = useState(activeDeploy?.plan.subscriptionId ?? resourceValue(tenant.resources?.subscriptionId))
  const [resourceGroupName, setResourceGroupName] = useState(activeDeploy?.plan.resourceGroupName ?? resourceValue(tenant.resources?.resourceGroupName))
  const [automationAccountName, setAutomationAccountName] = useState(activeDeploy?.plan.automationAccountName ?? tenant.resources?.automationAccountName ?? "aa-tenuvault-notifications")
  const [location, setLocation] = useState(activeDeploy?.plan.location ?? tenant.resources?.resourceGroupLocation ?? "")
  const [preflight, setPreflight] = useState<WatcherPreflight | null>(null)
  const [preflightBusy, setPreflightBusy] = useState(false)
  const [preflightError, setPreflightError] = useState<string | null>(null)
  const [deployJob, setDeployJob] = useState<WatcherDeployView | null>(activeDeploy)
  const [copyDestination, setCopyDestination] = useState(true)
  const [grantRoles, setGrantRoles] = useState(false)
  const [pasted, setPasted] = useState("")
  const [phase, setPhase] = useState<Phase>("idle")
  const [progress, setProgress] = useState<ProgressStep[]>([])
  const [error, setError] = useState<string | null>(null)
  const [testWarning, setTestWarning] = useState<string | null>(null)
  const [createdChannelId, setCreatedChannelId] = useState<string | null>(null)
  const [ruleIds, setRuleIds] = useState<Record<string, string>>({})
  const [watcherDestConfirmed, setWatcherDestConfirmed] = useState(activeDeploy?.ack.destinationConfirmed ?? false)
  const [copied, setCopied] = useState<string | null>(null)
  const preflightKey = useRef<string | null>(null)
  const mailPermission = useOptionalPermission(tenant, "notificationEmail")
  const titleRef = useRef<HTMLHeadingElement>(null)
  useEffect(() => { titleRef.current?.focus() }, [step])

  const tenantId = tenant.credentials?.tenantId ?? ""
  const storageAccount = tenant.resources?.storageAccountName ?? ""
  const localStorage = !storageAccount || storageAccount.startsWith(LOCAL_STORAGE_PREFIX) || storageAccount === "local"
  const needs = setupWatchNeeds(choices)
  const watcherSetup = pasted.trim() ? parseWatcherSetup(pasted) : null
  const pasteError = !pasted.trim()
    ? null
    : !watcherSetup
      ? ui("notifications.thatDoesNotLookLike")
      : watcherSetup.tenantId !== tenantId.toLowerCase()
        ? ui("common.thatSetupIsForAnother", { tenantId: watcherSetup.tenantId, tenantName: tenant.name })
        : storageAccount && watcherSetup.storageAccount.toLowerCase() !== storageAccount.toLowerCase()
          ? ui("notifications.thatWatcherUsesStorageAccount", { watcherAccount: watcherSetup.storageAccount, tenantAccount: storageAccount })
          : null
  // The destination cannot change after a run created it: a retry must finish the setup it started.
  const destinationLocked = createdChannelId !== null
  const reusedChannel = data.channels.find((channel) => {
    if (destination === "existing") return channel.id === existingId
    if (destination === "local") return channel.kind === "local"
    return destination === "email" && channel.kind === "email" && channel.recipients.some((recipient) =>
      recipient.type === "address" && recipient.address.toLowerCase() === email.trim().toLowerCase())
  })
  // The channel the main process copies or asks for: the enabled webhook an alert sends to.
  const watcherWebhook = data.channels.find((channel) => channel.kind === "webhook" && channel.enabled && data.rules.some((rule) => rule.enabled && rule.channelIds.includes(channel.id)))
  const destKind = destination === "existing" ? reusedChannel?.kind : destination
  const actorChoiceKey = reusedChannel?.id ?? destination
  const includeActor = actorChoices[actorChoiceKey] ?? resolveIncludeActor(reusedChannel ?? { kind: destKind ?? "local" })
  const watcherDestination = destKind === "teams" || destKind === "email" || destKind === "webhook" ? destKind : undefined
  const mailRecipient = destination === "email"
    ? email.trim()
    : destination === "existing"
      ? reusedChannel?.recipients.find((recipient) => recipient.type === "address")?.address ?? ""
      : ""
  const deployDestinationKind = watcherDestination === "email" ? "mail" as const : watcherDestination
  const nativeDeploy = azure === "native" && deployDestinationKind !== undefined
  const alerts = buildSetupAlerts(choices, nativeDeploy)
  const deployPlanInput = useMemo(() => ({
    subscriptionId: subscriptionId.trim() || undefined,
    resourceGroupName: resourceGroupName.trim() || undefined,
    automationAccountName: automationAccountName.trim() || undefined,
    location: location.trim() || undefined,
    alertEmail: (alertEmail || mailRecipient).trim() || undefined,
    noFailureAlert,
    hybridWorkerGroup,
    destinationKinds: deployDestinationKind ? [deployDestinationKind] : [],
    needsConditionalAccess: needs.conditionalAccess,
    createIfMissing: true,
  }), [subscriptionId, resourceGroupName, automationAccountName, location, alertEmail, mailRecipient, noFailureAlert, hybridWorkerGroup, deployDestinationKind, needs.conditionalAccess])

  const runPreflight = async (force = false) => {
    const key = JSON.stringify(deployPlanInput)
    if (!force && preflightKey.current === key) return
    preflightKey.current = key
    setPreflightBusy(true)
    setPreflightError(null)
    try {
      const result = await notificationsApi.watcherPreflight(tenant, deployPlanInput)
      setPreflight(result)
      if (result.plan.location && result.plan.location !== location) setLocation(result.plan.location)
    } catch (preflightFailure) {
      setPreflight(null)
      setPreflightError(preflightFailure instanceof Error ? uiKnown(preflightFailure.message) : ui("notifications.azureCouldNotBeChecked"))
    } finally {
      setPreflightBusy(false)
    }
  }

  // Opening the native Azure step checks Azure once for the values shown; Re-check is explicit after that.
  useEffect(() => {
    if (step === 2 && azure === "native" && !localStorage && tenantId) void runPreflight()
    // runPreflight is keyed on the plan values it reads.
  }, [step, azure, localStorage, tenantId])

  // The setup runs in main; this only follows it while the dialog is open.
  useEffect(() => {
    if (!deployJob || deployJob.state !== "running") return
    const timer = setInterval(() => {
      void notificationsApi.getWatcherDeploy(tenant, deployJob.id).then((result) => {
        if (!result.job) return
        setDeployJob(result.job)
        if (result.job.state === "complete") onChanged()
      }).catch(() => undefined)
    }, 2000)
    return () => clearInterval(timer)
    // tenant identity is stable for this dialog; the job is the polling key.
  }, [deployJob?.id, deployJob?.state])

  const usePastedSetup = () => {
    if (!watcherSetup || pasteError) return
    if (watcherSetup.subscriptionId) setSubscriptionId(watcherSetup.subscriptionId)
    setResourceGroupName(watcherSetup.resourceGroup)
    setAutomationAccountName(watcherSetup.automationAccount)
    preflightKey.current = null
    setPreflight(null)
    setAzure("native")
  }
  const command = useMemo(
    () => watcherSetupCommand({
      tenantId,
      storageAccount,
      resourceGroup: tenant.resources?.resourceGroupName && tenant.resources.resourceGroupName !== "local" ? tenant.resources.resourceGroupName : undefined,
      location: tenant.resources?.resourceGroupLocation || undefined,
      subscriptionId: tenant.resources?.subscriptionId && tenant.resources.subscriptionId !== "local" ? tenant.resources.subscriptionId : undefined,
      alertEmail: (alertEmail || mailRecipient).trim() || undefined,
      mailRecipient: mailRecipient || undefined,
      includeConditionalAccess: needs.conditionalAccess,
      destination: watcherDestination,
      webhook: watcherDestination === "webhook" ? reusedChannel : undefined,
    }),
    [tenantId, storageAccount, tenant.resources, alertEmail, mailRecipient, needs.conditionalAccess, watcherDestination, reusedChannel],
  )

  const destinationValid =
    destination === "local" ? true
    : destination === "existing" ? Boolean(existingId)
    : destination === "teams" ? /^https:\/\/.+/.test(teamsUrl.trim())
    : EMAIL.test(email.trim())
  const nativeValid =
    preflight !== null &&
    deployDestinationKind !== undefined &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(subscriptionId.trim()) &&
    resourceGroupName.trim().length > 0 &&
    automationAccountName.trim().length > 0 &&
    (preflight?.existing.failureAlert === true || noFailureAlert || EMAIL.test((alertEmail || mailRecipient).trim())) &&
    !(preflight?.existing.found && !watcherDestConfirmed) &&
    !(preflight?.findings.some((finding) => finding.severity === "block"))
  const stepValid = [destinationValid, true, azure === "later" ? true : azure === "advanced" ? !pasteError : nativeValid, true][step] ?? true

  const copy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(key)
      setTimeout(() => setCopied((current) => (current === key ? null : current)), 2000)
    } catch (copyError) {
      toast(ui("common.copyingFailedError", { error: copyError instanceof Error ? uiKnown(copyError.message) : String(copyError) }), "error")
    }
  }
  const copyButton = (key: string, label: string, text: string) => (
    <Button type="button" variant="outline" size="sm" onClick={() => void copy(key, text)}>
      {copied === key ? <Check className="h-4 w-4" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />}
      {copied === key ? ui("common.copied") : label}
    </Button>
  )
  // The two PowerShell scripts load only when someone copies them, so the Alerts page stays light.
  const copyScriptButton = (key: string, label: string, load: () => Promise<string>) => (
    <Button type="button" variant="outline" size="sm" onClick={() => void load().then((script) => copy(key, script)).catch(() => toast(ui("notifications.theScriptCouldNotBe"), "error"))}>
      {copied === key ? <Check className="h-4 w-4" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />}
      {copied === key ? ui("common.copied") : label}
    </Button>
  )

  const run = async () => {
    setPhase("running")
    setError(null)
    setTestWarning(null)
    const done: ProgressStep[] = []
    const mark = (id: ProgressStep["id"], count?: number) => { done.push({ id, count }); setProgress([...done]) }
    try {
      let channelId = createdChannelId ?? reusedChannel?.id ?? null
      if (!channelId) {
        if (destination === "local") {
          channelId = (await notificationsApi.addChannel(tenant, { kind: "local", includeActor })).channel.id
        } else if (destination === "teams") {
          channelId = (await notificationsApi.addChannel(tenant, { kind: "teams", url: teamsUrl.trim(), includeActor })).channel.id
        } else if (destination === "email") {
          const address = email.trim()
          channelId = (await notificationsApi.addChannel(tenant, { kind: "email", recipients: [{ type: "address", address }], includeActor })).channel.id
        }
        if (!channelId) throw new Error(ui("notifications.noDestinationWasCreated"))
        setCreatedChannelId(channelId)
      }
      // A reused destination that was turned off would send nothing while looking set up.
      // Checked on every try: a failed repair is retried, not skipped because an id exists.
      if (reusedChannel?.id === channelId && !destinationLocked) {
        await notificationsApi.updateChannel(tenant, channelId, { ...(!reusedChannel.enabled ? { enabled: true } : {}), includeActor })
      }
      mark("destination")

      for (const alert of alerts) {
        const existing = data.rules.find((rule) => rule.title.toLowerCase() === alert.title.toLowerCase())
        const knownId = ruleIds[alert.title] ?? existing?.id
        if (!knownId) {
          const created = await notificationsApi.addRule(tenant, { ...alert, channelIds: [channelId], mode: "immediate" })
          setRuleIds((current) => ({ ...current, [alert.title]: created.rule.id }))
        } else if (existing && (!existing.enabled || !existing.channelIds.includes(channelId))) {
          // Same name is not the same as set up: a disabled alert, or one sending elsewhere, is repaired.
          await notificationsApi.updateRule(tenant, existing.id, { enabled: true, channelIds: [...new Set([...existing.channelIds, channelId])] })
        }
      }
      mark("alerts", alerts.length)

      if ((needs.intune || needs.conditionalAccess) && !data.auditWatch?.externalWatcher) {
        await notificationsApi.updateAuditWatch(tenant, {
          enabled: needs.intune || Boolean(data.auditWatch?.enabled),
          conditionalAccessEnabled: needs.conditionalAccess || Boolean(data.auditWatch?.conditionalAccess?.enabled),
          intervalMinutes: data.auditWatch?.intervalMinutes ?? 15,
        })
        mark("watching")
      }

      // A failed test (for example a missing Mail.Send permission) must not undo a working setup.
      let testOk = false
      let warning: string | null = null
      try {
        const test = await notificationsApi.testChannel(tenant, channelId)
        if (test.delivery.ok) { testOk = true; mark("test") }
        else warning = ui("notifications.theSetupIsSavedBut", { error: uiKnown(test.delivery.error) ?? ui("common.unknownError") })
      } catch (testError) {
        warning = ui("notifications.theSetupIsSavedButThe", { error: testError instanceof Error ? uiKnown(testError.message) : String(testError) })
      }

      if (nativeDeploy) {
        if (!testOk) {
          warning = `${warning ?? ui("notifications.theTestCouldNotBe")} ${ui("notifications.theAzureWatcherSetupWas")}`
        } else {
          try {
            const started = await notificationsApi.watcherDeployStart(tenant, {
              ...deployPlanInput,
              ...(preflight ? { planHash: preflight.planHash } : {}),
              ack: {
                destinationConfirmed: watcherDestConfirmed,
                copyDestinationKinds: copyDestination && deployDestinationKind !== "mail" ? [deployDestinationKind] : [],
                grantRoles,
                // A finished script run may say it granted the roles. That only lets the
                // test run start; the hand-over still waits for its clean heartbeat.
                rolesConfirmed: Boolean(watcherSetup && !pasteError && watcherSetup.graphRolesGranted),
              },
            })
            setDeployJob(started.job)
            mark("azure")
          } catch (deployError) {
            warning = `${warning ? `${warning} ` : ""}${ui("notifications.theAzureWatcherSetupCouldNot", { error: deployError instanceof Error ? uiKnown(deployError.message) : String(deployError) })}`
          }
        }
      }
      if (warning) setTestWarning(warning)
      setPhase("done")
      setStep(4)
      onChanged()
    } catch (runError) {
      setError(runError instanceof Error ? uiKnown(runError.message) : ui("notifications.theSetupCouldNotBe"))
      setPhase("failed")
      onChanged()
    }
  }

  const readRoles = new Intl.ListFormat(uiLanguage(), { type: "conjunction" }).format(["DeviceManagementApps.Read.All", ...(needs.conditionalAccess ? ["AuditLog.Read.All"] : [])])
  // A whole list item of the portal instructions, with its article.
  const portalDestination =
    watcherDestination === "teams" ? ui("notifications.theSameTeamsWorkflowsUrl")
    : watcherDestination === "email" ? ui("notifications.theSameMailSenderRecipients")
    : watcherDestination === "webhook" ? ui("notifications.theSameWebhookUrlAs", { settings: webhookTemplateValues(reusedChannel) ?? "" })
    : ui("notifications.theSameDestinationAsHere")
  const portalValues = {
    resourceGroup: tenant.resources?.resourceGroupName && tenant.resources.resourceGroupName !== "local" ? tenant.resources.resourceGroupName : ui("notifications.theStorageAccountsResourceGroup"),
    storageAccount,
    destination: portalDestination,
  }
  const destinationLabel =
    destination === "existing" ? data.channels.find((channel) => channel.id === existingId)?.title ?? ui("notifications.existingDestination")
    : destination === "local" ? ui("common.thisComputer")
    : destination === "teams" ? ui("notifications.aTeamsChannel")
    : ui("notifications.emailToAddress", { address: email.trim() || "..." })
  const progressLabel = ({ id, count }: ProgressStep) => {
    if (id === "destination") return ui("notifications.destinationReady")
    if (id === "alerts") return ui("notifications.countAlertsReady", { count })
    if (id === "watching") return ui("notifications.changeWatchingOn")
    return id === "test" ? ui("common.testDelivered") : ui("notifications.azureWatcherSetupStarted")
  }
  // The same steps inside a sentence.
  const progressPhrase = ({ id, count }: ProgressStep) => {
    if (id === "destination") return ui("notifications.destinationReadyInline")
    if (id === "alerts") return ui("notifications.countAlertsReadyInline", { count })
    if (id === "watching") return ui("notifications.changeWatchingOnInline")
    return id === "test" ? ui("notifications.testDelivered") : ui("notifications.azureWatcherSetupStartedInline")
  }

  return (
    <Dialog open onOpenChange={(next) => !next && phase !== "running" && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle ref={titleRef} tabIndex={-1} className="outline-none">{ui("notifications.setUpAlerts")}</DialogTitle>
          <DialogDescription>{ui("notifications.forTenantNameYouCan", { tenantName: tenant.name })}</DialogDescription>
        </DialogHeader>
        {step < 4 && (
          <ol className="flex flex-wrap gap-2" aria-label={ui("common.setupSteps")}>
            {STEPS.map((label, index) => (
              <li key={index} aria-current={index === step ? "step" : undefined} className={`rounded-full px-3 py-1.5 text-xs font-medium ${index === step ? "bg-primary text-primary-foreground" : index < step ? "bg-gray-200 text-gray-800 dark:bg-gray-800 dark:text-gray-100" : "bg-gray-100 text-gray-600 dark:bg-gray-900 dark:text-gray-400"}`}>
                {index + 1}. {ui(label)}
              </li>
            ))}
          </ol>
        )}

        {step === 0 && (
          <>
          <div className="space-y-3" role="radiogroup" aria-label={ui("notifications.whereAlertsGo")}>
            {destinationLocked && <p className="text-sm text-gray-700" role="note">{ui("notifications.thisDestinationWasAlreadyCreated")}</p>}
            {enabledChannels.length > 0 && (
              <OptionCard name="setup-destination" disabled={destinationLocked} selected={destination === "existing"} onSelect={() => setDestination("existing")} icon={<Bell className="h-4 w-4" aria-hidden="true" />} title={ui("notifications.useADestinationYouAlready")} description={ui("notifications.nothingNewToCreate")}>
                <div className="mt-3 space-y-1.5 pl-8">
                  {enabledChannels.map((channel) => (
                    <label key={channel.id} className="flex items-center gap-2 text-sm text-gray-800">
                      <input type="radio" name="existing-channel" className="size-4" checked={existingId === channel.id} onChange={() => setExistingId(channel.id)} />
                      {channel.title} <span className="text-gray-600">({ui(CHANNEL_KIND_LABELS[channel.kind])})</span>
                    </label>
                  ))}
                </div>
              </OptionCard>
            )}
            <OptionCard name="setup-destination" disabled={destinationLocked} selected={destination === "local"} onSelect={() => setDestination("local")} icon={<Monitor className="h-4 w-4" aria-hidden="true" />} title={ui("common.thisComputer")} description={ui("notifications.aSystemNotificationWhileTenuvault")} />
            <OptionCard name="setup-destination" disabled={destinationLocked} selected={destination === "teams"} onSelect={() => setDestination("teams")} icon={<Bell className="h-4 w-4" aria-hidden="true" />} title={ui("notifications.aTeamsChannel")} description={ui("notifications.alertsAsCardsInA")}>
              <div className="mt-3 space-y-2 pl-8">
                <label className="block text-sm text-gray-800">
                  {ui("notifications.workflowsUrl")}
                  <Input className="mt-1" type="url" autoComplete="off" spellCheck={false} disabled={destinationLocked} placeholder="https://" value={teamsUrl} onChange={(event) => setTeamsUrl(event.target.value)} aria-describedby="teams-url-help" />
                </label>
                <details id="teams-url-help" className="text-sm text-gray-700">
                  <summary className="cursor-pointer font-medium text-gray-900">{ui("notifications.howToGetThisUrl")}</summary>
                  <ol className="mt-2 list-decimal space-y-1 pl-5">
                    <li>{ui("notifications.inTeamsOpenTheChannel")}</li>
                    <li>{ui("notifications.choosePostToAChannel")}</li>
                    <li>{ui("notifications.nameTheFlowPickThe")}</li>
                    <li>{ui("notifications.copyTheUrlItShows")}</li>
                  </ol>
                </details>
              </div>
            </OptionCard>
            <OptionCard name="setup-destination" disabled={destinationLocked} selected={destination === "email"} onSelect={() => setDestination("email")} icon={<Mail className="h-4 w-4" aria-hidden="true" />} title={ui("notifications.email")} description={ui("notifications.sentThroughMicrosoftGraphAs")}>
              <div className="mt-3 space-y-2 pl-8">
                <label className="block text-sm text-gray-800">
                  {ui("notifications.sendTo")}
                  <Input className="mt-1" type="email" autoComplete="email" spellCheck={false} disabled={destinationLocked} placeholder="name@contoso.com" value={email} onChange={(event) => setEmail(event.target.value)} />
                </label>
                {mailPermission?.granted === false && (
                  <p className="flex gap-2 text-sm text-amber-800 dark:text-amber-200" role="status">
                    <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>{ui("notifications.yourSignInDoesNotCarryMissing", { missing: mailPermission.missing.join(", ") })}</span>
                  </p>
                )}
              </div>
            </OptionCard>
            <p className="text-sm text-gray-600">{ui("notifications.needAWebhookAGroup")}</p>
          </div>
          <label className="flex items-center gap-2 text-sm text-gray-700">
            <input type="checkbox" className="size-4 accent-coral-600" checked={includeActor} disabled={destinationLocked} onChange={(event) => setActorChoices({ ...actorChoices, [actorChoiceKey]: event.target.checked })} />
            {ui("notifications.includeWhoMadeEachChange")}
          </label>
          </>
        )}

        {step === 1 && (
          <fieldset className="space-y-3">
            <legend className="text-sm text-gray-700">{ui("notifications.theRecommendedSetIsTicked")}</legend>
            {([
              ["backups", ui("notifications.backupAndRestoreProblems"), ui("notifications.aBackupFailsFinishesWith")],
              ["riskyChanges", ui("notifications.policiesDeletedOrUnassigned"), ui("notifications.somethingInIntuneOrConditional")],
              ["conditionalAccess", ui("notifications.conditionalAccessChanges"), ui("notifications.aConditionalAccessPolicyNamed")],
            ] as const).map(([key, title, description]) => (
              <label key={key} className="flex gap-3 rounded-lg border border-gray-200 p-4 dark:border-gray-800">
                <input type="checkbox" className="mt-0.5 size-4 shrink-0" checked={choices[key]} onChange={(event) => setChoices((current) => ({ ...current, [key]: event.target.checked }))} />
                <span className="space-y-0.5">
                  <span className="block text-sm font-medium text-gray-900">{title}</span>
                  <span className="block text-sm text-gray-700">{description}</span>
                </span>
              </label>
            ))}
            <p className="text-sm text-gray-700">{ui("notifications.setupAlsoAddsAnAlert")}</p>
            <p className="text-sm text-gray-600">{ui("notifications.onePolicyOneSettingOr")}</p>
          </fieldset>
        )}

        {step === 2 && (
          <div className="space-y-3" role="radiogroup" aria-label={ui("notifications.whileThisComputerIsOff")}>
            <OptionCard name="setup-azure" selected={azure === "later"} onSelect={() => setAzure("later")} icon={<Monitor className="h-4 w-4" aria-hidden="true" />} title={ui("notifications.onlyWhileTenuvaultIsRunning")} description={ui("notifications.alertsStopWhenThisComputer")} />
            <OptionCard name="setup-azure" selected={azure === "native"} disabled={localStorage || !!denied} onSelect={() => setAzure("native")} icon={<Cloud className="h-4 w-4" aria-hidden="true" />} title={ui("notifications.alsoFromAzureSetUp")} description={denied ?? (localStorage ? ui("notifications.needsBackupsInYourAzure") : ui("notifications.recommendedTenuvaultFindsOrCreates"))}>
              <div className="mt-3 space-y-3 pl-8">
                {!watcherDestination && (
                  <p className="flex gap-2 text-sm text-amber-800 dark:text-amber-200" role="status">
                    <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>{destKind === "syslog" ? ui("notifications.theWatcherCannotReachA") : ui("notifications.pickATeamsEmailOr")}</span>
                  </p>
                )}
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block text-sm text-gray-800">
                    {ui("notifications.subscriptionId")}
                    <Input className="mt-1 font-mono text-xs" autoComplete="off" spellCheck={false} value={subscriptionId} onChange={(event) => { setSubscriptionId(event.target.value); setPreflight(null) }} />
                  </label>
                  <label className="block text-sm text-gray-800">
                    {ui("notifications.resourceGroup")}
                    <Input className="mt-1" autoComplete="off" spellCheck={false} value={resourceGroupName} onChange={(event) => { setResourceGroupName(event.target.value); setPreflight(null) }} />
                  </label>
                  <label className="block text-sm text-gray-800">
                    {ui("notifications.automationAccount")}
                    <Input className="mt-1" autoComplete="off" spellCheck={false} value={automationAccountName} onChange={(event) => { setAutomationAccountName(event.target.value); setPreflight(null) }} />
                  </label>
                  <label className="block text-sm text-gray-800">
                    {ui("common.region")}
                    <Input className="mt-1" autoComplete="off" spellCheck={false} placeholder={ui("notifications.filledFromTheResourceGroup")} value={location} onChange={(event) => { setLocation(event.target.value); setPreflight(null) }} />
                  </label>
                </div>
                <label className="block text-sm text-gray-800">
                  {ui("notifications.windowsHybridRunbookWorkerGroup")}
                  <Input className="mt-1" autoComplete="off" spellCheck={false} value={hybridWorkerGroup} onChange={(event) => { setHybridWorkerGroup(event.target.value); setPreflight(null) }} />
                </label>
                <p className="text-xs text-gray-600"><UiText id="notifications.storageAccountStorageAccountFrom" values={{ storageAccount }} components={{ strong: <strong /> }} /></p>
                <label className="block text-sm text-gray-800">
                  {ui("notifications.ifTheWatcherItselfBreaks")}
                  <Input className="mt-1" type="email" autoComplete="email" spellCheck={false} disabled={noFailureAlert} placeholder={destination === "email" && email.trim() ? email.trim() : "name@contoso.com"} value={alertEmail} onChange={(event) => { setAlertEmail(event.target.value); setPreflight(null) }} />
                  <span className="mt-1 block text-xs text-gray-600">{ui("notifications.azureMonitorMailsThisAddress")}</span>
                </label>
                <label className="flex items-start gap-2 text-sm text-gray-800">
                  <input type="checkbox" className="mt-0.5 size-4 shrink-0" checked={noFailureAlert} onChange={(event) => { setNoFailureAlert(event.target.checked); setPreflight(null) }} />
                  <span>{ui("notifications.deliberatelyNoFailureAlertThe")}</span>
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" variant="outline" size="sm" disabled={preflightBusy || localStorage} onClick={() => void runPreflight(true)}>
                    {preflightBusy ? <Loader2 className="h-4 w-4 motion-safe:animate-spin" aria-hidden="true" /> : <Cloud className="h-4 w-4" aria-hidden="true" />}
                    {preflight ? ui("notifications.checkAzureAgain") : ui("notifications.checkAzure")}
                  </Button>
                  {preflightBusy && <span className="text-sm text-gray-600">{ui("notifications.readingAzureNothingIsCreated")}</span>}
                </div>
                {preflightError && <p className="text-sm text-red-700" role="alert">{preflightError}</p>}
                {preflight && (
                  <div className="space-y-2">
                    <p className="text-sm text-gray-800" role="status">
                      {preflight.existing.found
                        ? <UiText id="notifications.foundAutomationAccountNameIn" values={{ automationAccountName: preflight.existing.automationAccountName, resourceGroupName: preflight.existing.resourceGroupName }} components={{ strong: <strong /> }} />
                        : preflight.plan.location
                          ? <UiText id="notifications.noWatcherFoundTurningAlertsOn" values={{ automationAccountName: preflight.plan.automationAccountName, resourceGroupName: preflight.plan.resourceGroupName, location: preflight.plan.location }} components={{ strong: <strong /> }} />
                          : <UiText id="notifications.noWatcherFoundTurningAlerts" values={{ automationAccountName: preflight.plan.automationAccountName, resourceGroupName: preflight.plan.resourceGroupName }} components={{ strong: <strong /> }} />}
                    </p>
                    {preflight.findings.filter((finding) => finding.severity !== "info").slice(0, 6).map((finding) => (
                      <p key={`${finding.code}-${finding.message}`} className={`flex gap-2 text-sm ${finding.severity === "block" ? "text-red-700" : "text-amber-800 dark:text-amber-200"}`} role="status">
                        <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /><span>{uiKnown(finding.message)}</span>
                      </p>
                    ))}
                  </div>
                )}
                {(!preflight || !preflight.existing.found) && deployDestinationKind && deployDestinationKind !== "mail" && (
                  <label className="flex items-start gap-2 text-sm text-gray-800">
                    <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-coral-600" checked={copyDestination} onChange={(event) => setCopyDestination(event.target.checked)} />
                    <span>{deployDestinationKind === "teams"
                      ? ui("notifications.ifTenuvaultCreatesTheWatcher")
                      : ui("notifications.ifTenuvaultCreatesTheWatcherCopy")}{" "}{ui("notifications.anyoneWhoCanEditRunbooks")}</span>
                  </label>
                )}
                {(!preflight || preflight.existing.found) && watcherDestination && (
                  <label className="flex items-start gap-2 text-sm text-gray-800">
                    <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-coral-600" checked={watcherDestConfirmed} onChange={(event) => setWatcherDestConfirmed(event.target.checked)} />
                    <span>{watcherDestination === "email"
                      ? ui("notifications.ifTheWatcherAlreadyExistsIt")
                      : watcherDestination === "teams"
                        ? ui("notifications.ifTheWatcherAlreadyExists")
                        : ui("notifications.ifTheWatcherAlreadyExistsItAlready")}{" "}{ui("notifications.theTestRunStillHas")}</span>
                  </label>
                )}
                <label className="flex items-start gap-2 text-sm text-gray-800">
                  <input type="checkbox" className="mt-0.5 size-4 shrink-0" checked={grantRoles} onChange={(event) => setGrantRoles(event.target.checked)} />
                  <span>{deployDestinationKind === "mail"
                    ? ui("notifications.ifMicrosoftGraphAllowsThisSign", { roles: readRoles })
                    : ui("notifications.ifMicrosoftGraphAllowsThis", { roles: readRoles })}{" "}{ui("notifications.mostAppRegistrationsCannotSo")}</span>
                </label>
                <p className="text-xs text-gray-600">{ui("notifications.thisComputerKeepsWatchingUntilThe")}</p>
              </div>
            </OptionCard>
            <OptionCard name="setup-azure" selected={azure === "advanced"} disabled={localStorage || !!denied} onSelect={() => setAzure("advanced")} icon={<Cloud className="h-4 w-4" aria-hidden="true" />} title={ui("notifications.advancedPortalOrScript")} description={denied ?? (localStorage ? ui("notifications.needsBackupsInYourAzure") : ui("notifications.forADisconnectedSetupAnother"))}>
              <div className="mt-3 space-y-3 pl-8">
                <label className="block text-sm text-gray-800">
                  {ui("notifications.ifTheWatcherItselfBreaks")}
                  <Input className="mt-1" type="email" autoComplete="email" spellCheck={false} placeholder={destination === "email" && email.trim() ? email.trim() : "name@contoso.com"} value={alertEmail} onChange={(event) => setAlertEmail(event.target.value)} />
                  <span className="mt-1 block text-xs text-gray-600">{ui("notifications.azureMonitorMailsThisAddressWhen")}</span>
                </label>
                {command === null || (watcherDestination === "webhook" && usesReservedHeader(reusedChannel)) ? (
                  <p className="text-sm text-red-700" role="alert">{uiKnown(command === null ? "The header name is not allowed." : RESERVED_HEADER_MESSAGE)}</p>
                ) : (<>
                <div className="space-y-2">
                  <p className="text-sm text-gray-800">
                    <UiText id="notifications.deployItFromTheAzure" components={{ strong: <strong /> }} />{" "}
                    {needs.conditionalAccess
                      ? <UiText id="notifications.inThePortalPickThe" values={portalValues} components={{ strong: <strong /> }} />
                      : <UiText id="notifications.inThePortalPickTheSubscription" values={portalValues} components={{ strong: <strong /> }} />}{" "}
                    <UiText id="notifications.whenItFinishesOpenIts" values={{ output: "pasteIntoTenuVault" }} components={{ strong: <strong /> }} />
                  </p>
                  <Button type="button" size="sm" onClick={() => void bridge.app.openExternal(deployWatcherToAzureUrl())}>
                    <Cloud className="h-4 w-4" aria-hidden="true" />{ui("common.deployToAzure")}
                  </Button>
                </div>
                <div className="space-y-2">
                  <p className="text-sm text-gray-800">{needs.conditionalAccess
                    ? ui("notifications.1OrWhoeverCanCreateAzure")
                    : ui("notifications.1OrWhoeverCanCreate")}</p>
                  <code className="block break-all rounded-lg bg-secondary px-3 py-2 font-mono text-xs">{command}</code>
                  <div className="flex flex-wrap gap-2">
                    {copyButton("command", ui("common.copySetupCommand"), command)}
                    {copyScriptButton("setup", ui("common.copySetupScript"), () => import("../../../../resources/New-TenuVaultNotificationWatcher.ps1?raw").then((module) => setupScriptWithHeader([ui("common.scriptSaveNextToRunbooks", { script: "New-TenuVaultNotificationWatcher.ps1", runbook: "Invoke-TenuVaultNotificationCheck.ps1" }), ui("common.scriptGuide", { url: WATCHER_GUIDE_URL })], module.default)))}
                    {copyScriptButton("runbook", ui("common.copyRunbook"), () => import("../../../../resources/runbooks/Invoke-TenuVaultNotificationCheck.ps1?raw").then((module) => scriptWithHeader([uiEnglish("common.scriptSaveRunbook", { runbook: "runbooks/Invoke-TenuVaultNotificationCheck.ps1", script: "New-TenuVaultNotificationWatcher.ps1" })], module.default)))}
                    <Button type="button" variant="ghost" size="sm" onClick={() => void bridge.app.openExternal(WATCHER_GUIDE_URL)}>
                      <ExternalLink className="h-4 w-4" aria-hidden="true" />{ui("notifications.watcherGuide")}
                    </Button>
                  </div>
                  <p className="text-xs text-gray-600">{watcherDestination === "teams"
                    ? ui("notifications.theCommandCarriesNoSecret")
                    : watcherDestination === "email"
                      ? ui("notifications.theCommandCarriesNoSecretSoIts")
                      : watcherDestination === "webhook"
                        ? ui("notifications.theCommandCarriesNoSecretSoItsDestination")
                        : ui("notifications.theCommandCarriesNoSecretSo")}{" "}{ui("notifications.withoutThatDestinationTheWatcher")}</p>
                  {!watcherDestination && (
                    <p className="flex gap-2 text-sm text-amber-800 dark:text-amber-200" role="status">
                      <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                      <span>{destKind === "syslog" ? ui("notifications.yourDestinationIsASyslog") : ui("notifications.yourDestinationIsThisComputer")}</span>
                    </p>
                  )}
                </div>
                </>)}
                <div className="space-y-2">
                  <p className="text-sm text-gray-800">{ui("notifications.2PasteTheBlockThe")}</p>
                  <textarea className="w-full rounded-lg border border-gray-300 bg-white p-3 font-mono text-xs dark:bg-input/30" rows={6} spellCheck={false} value={pasted} onChange={(event) => setPasted(event.target.value)}
                    // i18n-ignore: the setup script prints this block in English
                    placeholder={"--- TenuVault notification watcher setup (paste into TenuVault) ---\ntenantId=...\n..."}
                    aria-label={ui("notifications.watcherSetupOutput")} aria-invalid={Boolean(pasteError)} />
                  {pasteError && <p className="text-sm text-red-700" role="alert">{pasteError}</p>}
                  {watcherSetup && !pasteError && (
                    <div className="space-y-2">
                      <p className="text-sm text-green-800 dark:text-green-200" role="status">
                        {watcherSetup.graphRolesGranted
                          ? ui("notifications.thatBlockNamesAutomationAccount", { automationAccount: watcherSetup.automationAccount, resourceGroup: watcherSetup.resourceGroup })
                          : ui("notifications.thatBlockNamesAutomationAccountIn", { automationAccount: watcherSetup.automationAccount, resourceGroup: watcherSetup.resourceGroup })}
                      </p>
                      <Button type="button" size="sm" onClick={usePastedSetup}>{ui("notifications.useTheseDetailsAndVerify")}</Button>
                    </div>
                  )}
                </div>
              </div>
            </OptionCard>
            {localStorage && (
              <p className="text-sm text-gray-700">
                <UiText id="notifications.thisTenantKeepsBackupsOn" components={{ a: <Link className="font-medium underline underline-offset-2" to={settingsHref("storage")} onClick={onClose} /> }} />
              </p>
            )}
          </div>
        )}

        {step === 3 && (
          <div className="space-y-3">
            <p className="text-sm text-gray-800">{ui("notifications.turningAlertsOnWill")}</p>
            <ul className="list-disc space-y-1.5 pl-5 text-sm text-gray-800">
              <li>{destination === "existing"
                ? <UiText id="notifications.sendToDestination" values={{ destination: destinationLabel }} components={{ strong: <strong /> }} />
                : <UiText id="notifications.sendToDestinationCreatedNow" values={{ destination: destinationLabel }} components={{ strong: <strong /> }} />}</li>
              <li>{ui("notifications.createCountAlertsTitlesAlerts", { count: alerts.length, titles: alerts.map((alert) => alert.title).join("; ") })}</li>
              <li>{includeActor ? ui("notifications.actorNamesInDesktopAlertsFor") : ui("notifications.actorNamesInDesktopAlerts")}</li>
              {(needs.intune || needs.conditionalAccess) && (
                data.auditWatch?.externalWatcher
                  ? destKind === "syslog" || destKind === "local"
                    ? <li className="text-amber-800 dark:text-amber-200">{ui("notifications.theAzureWatcherCannotSendThese")}</li>
                    : <li>{ui("notifications.theAzureWatcherAlreadyWatches")}</li>
                  : <li>{ui("notifications.turnOnServicesChangeWatching", { services: serviceList([...(needs.intune ? ["intune" as const] : []), ...(needs.conditionalAccess ? ["conditionalAccess" as const] : [])]), minutes: data.auditWatch?.intervalMinutes ?? 15 })} {(data.auditWatch?.ignoreOwnChanges ?? true) ? ui("notifications.changesMadeThroughTenuvaultItselfStay") : ui("notifications.changesMadeThroughTenuvaultItself")}{(data.auditWatch?.categories.length ?? 0) > 0 ? ` ${ui("notifications.onlyTheCountIntuneCategories", { count: data.auditWatch!.categories.length })}` : ""}</li>
              )}
              {nativeDeploy && <li>{preflight?.existing.found
                ? ui("notifications.verifyTheAzureWatcherAutomation", { automationAccountName: automationAccountName.trim() || "aa-tenuvault-notifications", resourceGroupName: resourceGroupName.trim() })
                : ui("notifications.createAndVerifyTheAzure", { automationAccountName: automationAccountName.trim() || "aa-tenuvault-notifications", resourceGroupName: resourceGroupName.trim() })}</li>}
              {azure === "advanced" && <li>{ui("notifications.keepWatchingFromThisComputer")}</li>}
              <li>{ui("notifications.sendOneTestMessageSo")}</li>
            </ul>
            <p className="text-sm text-gray-600">{ui("notifications.messagesCarryNamesCountsStatuses")}</p>
            {phase === "running" && (
              <ul className="space-y-1.5 text-sm" aria-live="polite">
                {progress.map((entry) => <StatusLine key={entry.id} done label={progressLabel(entry)} />)}
                <li className="flex items-center gap-2 text-gray-800"><Loader2 className="h-4 w-4 shrink-0 motion-safe:animate-spin" aria-hidden="true" />{ui("common.working2")}</li>
              </ul>
            )}
            {phase === "failed" && error && (
              <div className="space-y-2" role="alert">
                <p className="text-sm text-red-700">{ui("notifications.setupStoppedError", { error })}</p>
                {progress.length > 0 && <p className="text-sm text-gray-700">{ui("notifications.alreadySavedProgressTryingAgain", { progress: progress.map(progressPhrase).join(", ") })}</p>}
              </div>
            )}
          </div>
        )}

        {step === 4 && (
          <div className="space-y-3">
            <p className="flex items-center gap-2 text-base font-medium text-gray-900">
              <CheckCircle2 className="h-5 w-5 text-green-700" aria-hidden="true" />
              {deployJob && deployJob.state !== "complete" ? (progress.length ? ui("notifications.alertsAreOnHereAzure") : ui("notifications.azureWatcherSetup")) : ui("notifications.alertsAreOn")}
            </p>
            {progress.length > 0 && (
              <ul className="space-y-1.5 text-sm" aria-label={ui("notifications.whatWasSetUp")}>
                {progress.map((entry) => <StatusLine key={entry.id} done label={progressLabel(entry)} />)}
              </ul>
            )}
            {testWarning && <p className="flex gap-2 text-sm text-amber-800 dark:text-amber-200" role="status"><TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /><span>{testWarning}</span></p>}
            {deployJob && <WatcherDeployProgress tenant={tenant} job={deployJob} webhook={watcherWebhook} onJob={setDeployJob} onChanged={onChanged} />}
            {!deployJob && azure === "advanced" && (
              <p className="text-sm text-gray-700">{ui("notifications.theAzurePartIsStill")}</p>
            )}
            <p className="text-sm text-gray-600">{ui("notifications.wantOneSpecificPolicyA")}</p>
            {progress.length > 0 && (
              <div className="flex flex-wrap gap-2">
                <Chip tone="success">{ui("notifications.countAlertsOn", { count: alerts.length })}</Chip>
                <Chip tone="neutral">{destinationLabel}</Chip>
              </div>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
          <div>
            {step > 0 && step < 4 && (
              <Button type="button" variant="ghost" disabled={phase === "running"} onClick={() => setStep(step - 1)}>
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />{ui("common.back")}
              </Button>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" disabled={phase === "running"} onClick={onClose}>{step === 4 ? ui("common.close") : ui("common.cancel")}</Button>
            {step < 3 && <Button type="button" disabled={!stepValid} onClick={() => setStep(step + 1)}>{ui("common.continue")}</Button>}
            {step === 3 && <Button type="button" disabled={phase === "running"} onClick={() => void run()}>{phase === "running" ? ui("notifications.turningOn") : phase === "failed" ? ui("common.tryAgain") : ui("notifications.turnOnAlerts")}</Button>}
            {step === 4 && (!deployJob || deployJob.state === "complete") && <Button type="button" autoFocus onClick={onClose}>{ui("notifications.viewAlerts")}</Button>}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
