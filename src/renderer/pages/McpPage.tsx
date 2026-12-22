import { UiText, uiKnown, uiLocale, uiSource, uiText, useUiText } from "@desktop/lib/i18n"
import { useCallback, useEffect, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { BookOpen, Check, ChevronDown, Copy, Download, Loader2, RefreshCw, ShieldCheck, Wrench } from "lucide-react"
import { useConfirm } from "~/components/ConfirmDialog"
import { Button } from "~/components/ui/button"
import { Card } from "~/components/ui/card"
import { Checkbox } from "~/components/ui/checkbox"
import { Input } from "~/components/ui/input"
import { cn } from "~/lib/utils"
import { useTenants } from "~/contexts/TenantContext"
import type { McpActivityView, McpClientCard, McpPendingActionView, McpScreenState, McpSettingsPatch } from "../../shared/ipc"
import { DOCS_HOME_URL } from "../../shared/constants"
import { mcpSafeText } from "../../shared/mcp-text"
import { LockedPreview } from "../components/PlanGate"
import { reviewMcpAction } from "../components/McpActionHost"
import { bridge } from "../lib/bridge"
import { useLicense } from "../lib/license"
import { anyTenantIncludes } from "../lib/selected-plan"
import { toast } from "../lib/toast"

const title = "text-xl font-medium tracking-tight"
const hint = "text-sm leading-5 text-muted-foreground"
const row = "flex flex-wrap items-center justify-between gap-x-4 gap-y-3"
const warning = "rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-950 dark:bg-amber-950/50 dark:text-amber-100"
const cloudNotice = uiSource("mcp.whenYouUseACloud")
const clientNotice = uiSource("mcp.localMcpCannotClickThrough")

function message(error: unknown) {
  return error instanceof Error ? mcpSafeText(error.message, 500) : uiText("mcp.couldNotUpdateLocalMcp")
}

export default function McpPage() {
  const ui = useUiText()
  const { status, signedInTenantIds, error, refresh } = useLicense()
  const covered = anyTenantIncludes(status, signedInTenantIds, "mcpServer")
  return (
    <div className="max-w-6xl space-y-6 p-6 lg:p-8">
      <header className={row}>
        <div>
          <h1 className="text-4xl font-medium tracking-tight">{ui("common.localMcp")}</h1>
          <p className="mt-2 text-lg text-muted-foreground">{ui("mcp.connectAiClientsOnThis")}</p>
        </div>
        <Button size="sm" variant="ghost" onClick={() => void bridge.app.openExternal(`${DOCS_HOME_URL}mcp/`).catch(() => toast(ui("mcp.couldNotOpenTheSetup"), "error"))}>
          <BookOpen aria-hidden="true" /> {ui("common.setupGuide")}
        </Button>
      </header>
      {covered === undefined && !status?.plan ? (
        error ? <p role="alert">{uiKnown(error)} <Button size="sm" variant="outline" onClick={() => void refresh().catch(() => undefined)}>{ui("common.tryAgain")}</Button></p>
          : <p role="status" className={hint}>{ui("mcp.checkingYourPlan")}</p>
      ) : covered || status?.plan === "pro" || status?.plan === "msp" ? (
        <McpWorkspace key={`${covered}-${[...(signedInTenantIds ?? [])].sort().join(",")}`} />
      ) : (
        <>
          <LockedPreview
            feature="mcpServer"
            summary={ui("mcp.askALocalAiClient")}
            points={[
              ui("mcp.connectGithubCopilotCodexClaude"),
              ui("mcp.chooseTheTenantsToShare"),
              `${ui("mcp.theServerRunsOnThis")} ${ui(cloudNotice)}`,
            ]}
          />
          <StopAfterDowngrade />
        </>
      )}
    </div>
  )
}

// A downgrade must not strand an enabled listener behind the upgrade preview.
function StopAfterDowngrade() {
  const ui = useUiText()
  const [enabled, setEnabled] = useState(false)
  useEffect(() => {
    void bridge.mcp.status().then(value => setEnabled(value.enabled), () => undefined)
  }, [])
  if (!enabled) return null
  return (
    <Button variant="outline" onClick={() => void bridge.mcp.setSettings({ enabled: false }).then(
      () => setEnabled(false), error => toast(message(error), "error"),
    )}>{ui("mcp.turnOffLocalMcp")}</Button>
  )
}

function McpWorkspace() {
  const ui = useUiText()
  const [state, setState] = useState<McpScreenState>()
  const tenants = useTenants()
  const [chosen, setChosen] = useState<string[]>()
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")
  const [test, setTest] = useState<{ ok: boolean; message: string }>()
  const [checking, setChecking] = useState(false)
  const [tenantPrompt, setTenantPrompt] = useState(false)
  const tenantList = useRef<HTMLFieldSetElement>(null)
  const generation = useRef(0)
  const working = useRef(false)
  const { confirm, confirmDialog } = useConfirm()

  const load = useCallback(async () => {
    const current = ++generation.current
    setChecking(true)
    try {
      const value = await bridge.mcp.getScreenState()
      if (current === generation.current) {
        setState(value)
        setError("")
      }
    } catch (failure) {
      if (current === generation.current) setError(message(failure))
    } finally {
      if (current === generation.current) setChecking(false)
    }
  }, [])

  useEffect(() => {
    const unsubscribe = bridge.mcp.onActivity(entry => setState(prev => prev && ({
      ...prev, activity: [entry, ...prev.activity.filter(item => item.id !== entry.id)].slice(0, 100),
    })))
    const stopPending = bridge.mcp.onPendingAction(pendingActions => setState(prev => prev && ({ ...prev, pendingActions })))
    const stopStatus = bridge.mcp.onStatusChanged(status => setState(prev => prev && ({
      ...prev, settings: { ...prev.settings, ...status },
    })))
    const onFocus = () => { if (!working.current) void load() }
    window.addEventListener("focus", onFocus)
    void load()
    return () => {
      generation.current++
      unsubscribe()
      stopPending()
      stopStatus()
      window.removeEventListener("focus", onFocus)
    }
  }, [load])

  const run = async (label: string, operation: () => Promise<void>) => {
    if (working.current) return
    working.current = true
    generation.current++
    setChecking(false)
    setBusy(label)
    setError("")
    try {
      await operation()
    } catch (failure) {
      await load()
      setError(message(failure))
      toast(message(failure), "error")
    } finally {
      working.current = false
      setBusy("")
    }
  }

  if (!state) return error ? (
    <div role="alert" className={warning}>{uiKnown(error)} <Button size="sm" variant="outline" onClick={() => void load()}>{ui("common.tryAgain")}</Button></div>
  ) : <p className={hint} role="status">{ui("mcp.checkingTheServerAndInstalled")}</p>

  const { settings, clients, pendingActions, activity, repairNeeded, otherSnippets, eligibleTenantIds } = state
  if (settings.disabledByPolicy) return <p role="status" className={warning}>{ui("mcp.yourOrganizationHasDisabledLocal")}</p>
  const tenantNames = new Map(tenants.map(t => [t.credentials?.tenantId.toLowerCase(), mcpSafeText(t.name, 120)]))
  const selected = settings.enabled ? settings.allowedTenantIds
    : chosen?.filter(id => eligibleTenantIds.includes(id)) ?? (eligibleTenantIds.length === 1 ? eligibleTenantIds : [])
  const canShare = settings.entitled && selected.some(id => eligibleTenantIds.includes(id))
  const available = clients.filter(card => card.availableOnPlatform && card.id !== "other")
  const detected = available.filter(card => card.status !== "not_detected")
  const others = available.filter(card => card.status === "not_detected")
  const guarded = settings.mode === "guarded-actions"
  const waiting = pendingActions.filter(item => item.status === "pending_approval")
  const locked = Boolean(busy)
  const confirmAccess = (card?: McpClientCard) => {
    const register = card?.id === "windows-odr"
    const access = !guarded ? ui("mcp.accessIsReadOnly") : settings.autoAllowStartBackup
      ? ui("mcp.clientsCanStartBackupsOf")
      : ui("mcp.clientsCanRequestBackupsAnd")
    return confirm({
      title: card
        ? register ? ui("mcp.registerTenuvaultInCardLabel", { cardLabel: card.label }) : ui("mcp.installTenuvaultInCardLabel", { cardLabel: card.label })
        : ui("mcp.turnOnLocalMcp2"),
      description: <>
        <span className="block">{card && !settings.enabled && `${ui("mcp.thisAlsoTurnsOnLocal")} `}{access} {ui("mcp.appsRunningUnderYourLocal", { count: selected.length })}</span>
        <span className="my-3 block max-h-36 overflow-y-auto">
          {selected.map(id => <span className="block break-words" key={id}><strong>{tenantNames.get(id)}</strong> <span className="select-text break-all font-mono text-xs">{id}</span></span>)}
        </span>
        <span className="block">{ui(cloudNotice)} {ui("mcp.onlyUseClientsApprovedBy")}</span>
        <span className="mt-3 block">{ui(clientNotice)}</span>
      </>,
      confirmLabel: !card ? ui("mcp.turnOnLocalMcp") : settings.enabled
        ? register ? ui("mcp.register") : ui("mcp.install")
        : register ? ui("mcp.turnOnAndRegister") : ui("mcp.turnOnAndInstall"),
    })
  }
  const start = () => bridge.mcp.setSettings(settings.enabled
    ? { enabled: true }
    : { enabled: true, mode: "read-only", allowedTenantIds: selected })
  const toggle = (enabled: boolean) => {
    if (enabled && !settings.enabled && !canShare) {
      // Point to the missing step instead of a disabled switch with no explanation.
      setTenantPrompt(true)
      tenantList.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" })
      tenantList.current?.querySelector<HTMLElement>('[role="checkbox"]:not([disabled])')?.focus()
      return
    }
    change({ enabled })
  }
  const change = (patch: McpSettingsPatch) => void run("settings", async () => {
    if (patch.enabled && !settings.enabled && !await confirmAccess()) return
    if (patch.enabled === false && settings.advancedHttpEnabled) {
      if (!await confirm({
        title: ui("mcp.turnOffLocalMcpAnd"),
        description: ui("mcp.clientsWillDisconnectAndWaiting"),
        confirmLabel: ui("mcp.turnOffLocalMcp"),
      })) return
    } else if ((patch.enabled === false || patch.mode === "read-only") && waiting.length && !await confirm({
      title: ui("mcp.cancelPendingApprovals"),
      description: ui("mcp.allWaitingRequestsWillBe"),
      confirmLabel: ui("mcp.cancelRequests"), cancelLabel: ui("mcp.keepSettings"),
    })) return
    if (patch.autoAllowStartBackup && !await confirm({
      title: ui("mcp.allowBackupsWithoutApproval"),
      description: ui("mcp.afterDeviceVerificationAnyClient"),
      confirmLabel: ui("mcp.allowBackups"),
    })) return
    if (patch.advancedHttpEnabled === false && !await confirm({
      title: ui("mcp.turnOffDirectHttpAccess"),
      description: ui("mcp.directHttpSessionsWillDisconnect"),
      confirmLabel: ui("mcp.turnOffHttp"),
    })) return
    setTest(undefined)
    setState(patch.enabled ? await start() : await bridge.mcp.setSettings(patch))
    if (patch.enabled === false) setChosen(undefined)
  })

  const setup = (card: McpClientCard, remove: boolean) => void run(card.id, async () => {
    if (remove) {
      if (!await confirm({
        title: ui("mcp.removeTenuvaultFromCardLabel", { cardLabel: card.label }),
        description: ui("mcp.thisRemovesTheServerName", { serverName: settings.serverName }),
        confirmLabel: card.id === "windows-odr" ? ui("mcp.unregister") : ui("mcp.uninstall"),
      })) return
    } else if (!await confirmAccess(card)) return
    const starting = !remove && !settings.enabled
    try {
      if (!remove && !settings.serverRunning) {
        const next = await start()
        setState(next)
        if (!next.settings.serverRunning) throw new Error(ui("mcp.theServerCouldNotStart"))
      }
      const result = remove ? await bridge.mcp.uninstallClient(card.id) : await bridge.mcp.installClient(card.id)
      if (!result.ok) throw new Error(result.message)
      await load()
      toast(result.message, "success")
    } catch (failure) {
      if (starting) setState(await bridge.mcp.setSettings({ enabled: false }))
      throw failure
    }
  })

  const testConnection = () => void run("test", async () => {
    setTest(undefined)
    const result = await bridge.mcp.selfTest()
    setTest({
      ok: result.ok,
      message: result.ok ? ui("mcp.localServerRespondedInLatency", { latencyMs: result.latencyMs }) : result.error ? mcpSafeText(result.error, 300) : ui("mcp.connectionFailed"),
    })
  })

  const clientRow = (card: McpClientCard) => (
    <ClientRow key={card.id} card={card} busy={busy} blocked={settings.translocationBlocked} entitled={settings.entitled}
      canShare={canShare} onSetup={remove => setup(card, remove)}
      onExport={() => void run("export", async () => {
        const result = await bridge.mcp.exportMcpb()
        if (result.saved) toast(ui("mcp.claudeDesktopExtensionSavedOpen"), "success")
      })}
    />
  )

  return (
    <>
      {confirmDialog}
      {error && <div role="alert" className={cn(warning, row, "break-words")}>{uiKnown(error)}<Button size="sm" variant="outline" onClick={() => void load()}>{ui("common.refresh")}</Button></div>}
      {!settings.entitled && (
        <p className={warning}><UiText id="mcp.signInToATenant" components={{ a: <Link className="underline" to="/portal/tenants" /> }} /></p>
      )}
      {waiting.length > 0 && <PendingApprovals actions={waiting} />}
      <Card className="space-y-4 p-6">
        <div className={row}>
          <div className="flex items-center gap-3">
            <h2 className={title}>{ui("mcp.localServer")}</h2>
            <span className="flex items-center gap-1.5 text-sm text-muted-foreground" role="status">
              <span className={cn("size-2 rounded-full", settings.serverRunning ? "bg-emerald-500" : "bg-gray-400")} />
              {settings.serverRunning ? ui("common.running") : settings.enabled ? ui("common.stopped") : ui("common.off")}
            </span>
          </div>
          <div className="flex items-center gap-4">
            {settings.enabled && !settings.serverRunning && <Button size="sm" variant="outline" disabled={locked || !canShare} onClick={() => change({ enabled: true })}>{ui("mcp.retryStart")}</Button>}
            {settings.serverRunning && <Button size="sm" variant="outline" disabled={locked} onClick={testConnection}>
              {busy === "test" && <Loader2 className="animate-spin" aria-hidden="true" />} {ui("mcp.testLocalServer")}
            </Button>}
            <Toggle label={ui("mcp.enableLocalMcpServer")} checked={settings.enabled} disabled={locked || (!settings.enabled && !settings.entitled)} onChange={toggle} />
          </div>
        </div>
        <div className={cn(hint, "flex items-start gap-3 rounded-2xl bg-secondary/60 p-4")}>
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-foreground" aria-hidden="true" />
          <div className="space-y-1.5">
            <p><UiText id="mcp.onThisComputerYourClient" components={{ strong: <strong className="font-medium text-foreground" /> }} /></p>
            <p><strong className="font-medium text-foreground">{ui("mcp.dataSharing")}</strong> · {ui(cloudNotice)}</p>
            <p><UiText id="mcp.clientPermissionsClientNoticeDisable" values={{ clientNotice: ui(clientNotice) }} components={{ strong: <strong className="font-medium text-foreground" /> }} /></p>
          </div>
        </div>
        {test && <p role="status" className={cn("flex items-center gap-2 text-sm", test.ok ? "text-emerald-700 dark:text-emerald-400" : "text-destructive")}>
          {test.ok && <Check className="size-4" aria-hidden="true" />}{uiKnown(test.message)}
        </p>}
        {settings.enabled && !settings.serverRunning && <p className={warning}>{ui("mcp.localMcpCouldNotStart")}</p>}
        {(settings.enabled || settings.entitled) && (
          <fieldset ref={tenantList} className="min-w-0 space-y-2" disabled={locked}>
            <legend className="text-sm font-medium">{settings.enabled ? ui("mcp.sharedTenants") : ui("mcp.chooseTenantsToShare")}</legend>
            <div className="max-h-44 space-y-2 overflow-y-auto">
              {(settings.enabled ? selected : eligibleTenantIds).map(id => (
                <label key={id} className="flex items-start gap-2 text-sm">
                  {!settings.enabled && <Checkbox className="mt-0.5" checked={selected.includes(id)} disabled={locked}
                    onCheckedChange={value => {
                      setChosen(value === true ? [...selected, id] : selected.filter(item => item !== id))
                      if (value === true) setTenantPrompt(false)
                    }} />}
                  <span className="min-w-0 break-words">{tenantNames.get(id)} <span className="select-text break-all font-mono text-xs text-muted-foreground">{id}</span>
                    {settings.enabled && !eligibleTenantIds.includes(id) && <span className="ml-1 text-muted-foreground">{ui("mcp.currentlyUnavailable")}</span>}
                  </span>
                </label>
              ))}
            </div>
            {!settings.enabled && eligibleTenantIds.length === 0 && <p className={warning}><UiText id="mcp.noSignedInTenantCan" components={{ a: <Link className="underline" to="/portal/tenants" /> }} /></p>}
            {tenantPrompt && !settings.enabled && !canShare && eligibleTenantIds.length > 0 && <p role="alert" className={warning}>{ui("mcp.selectAtLeastOneTenant")}</p>}
            <p className={hint}>{ui("mcp.allAppsRunningUnderYour")}{" "}{settings.enabled ? ui("mcp.turnOffLocalMcpTo") : ui("mcp.selectAtLeastOneTenantThen")}</p>
          </fieldset>
        )}
        <div className={cn(row, "border-t pt-4")}>
          <div className="min-w-52 flex-1">
            <h3 className="text-sm font-medium">{ui("mcp.clientAccess")}</h3>
            <p className={hint}>{guarded
              ? settings.autoAllowStartBackup ? ui("mcp.onlyBackupsOfTheSaved") : ui("mcp.reviewEachBackupOrRestore")
              : ui("mcp.checkBackupHealthSearchCompare")}</p>
          </div>
          <fieldset className="flex rounded-full bg-secondary p-1 text-sm" disabled={locked || !settings.serverRunning}>
            <legend className="sr-only">{ui("mcp.clientAccess")}</legend>
            {(["read-only", "guarded-actions"] as const).map(mode => (
              <label key={mode} className={cn("relative rounded-full px-3 py-1.5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
                mode === settings.mode ? "bg-card font-medium text-foreground shadow-sm" : "text-muted-foreground",
                settings.serverRunning && !locked ? "cursor-pointer" : "cursor-default")}>
                <input type="radio" name="mcpAccess" value={mode} className="sr-only" checked={mode === settings.mode} onChange={() => change({ mode })} />
                {mode === "read-only" ? ui("mcp.readOnly") : ui("mcp.guardedActions")}
              </label>
            ))}
          </fieldset>
        </div>
        {settings.enabled && <div className="space-y-3 text-sm">
          {guarded && <label className="flex items-start gap-2.5">
            <Checkbox className="mt-0.5" checked={settings.autoAllowStartBackup} disabled={locked || !settings.serverRunning} onCheckedChange={value => change({ autoAllowStartBackup: value === true })} />
            {ui("mcp.allowBackupsOfTheSaved")}
          </label>}
          <label className="flex items-start gap-2.5">
            <Checkbox className="mt-0.5" checked={settings.autoLaunch} disabled={locked || !settings.serverRunning} onCheckedChange={value => change({ autoLaunch: value === true })} />
            {ui("mcp.startTenuvaultInTheBackground")}
          </label>
        </div>}
      </Card>

      <Card className="px-6">
        <div className={cn(row, "pb-2 pt-5")}>
          <h2 className={title}>{ui("mcp.connectAnAiClient")}</h2>
          <Button size="sm" variant="ghost" disabled={locked || checking} onClick={() => void load()}>
            <RefreshCw className={checking ? "animate-spin" : ""} aria-hidden="true" /> {ui("common.refresh")}
          </Button>
        </div>
        <p className={cn(hint, "mb-4")}>{ui("mcp.installAddsTenuvaultToYour")}</p>
        {settings.translocationBlocked && <p className={cn(warning, "mb-4")}>{uiKnown(settings.translocationMessage)}</p>}
        {repairNeeded.length > 0 && (
          <div className={cn(warning, row, "mb-4")}>
            <p>{ui("mcp.theseClientsPointToAn", { clients: clients.filter(card => repairNeeded.includes(card.id)).map(card => card.label).join(", ") })}</p>
            <Button size="sm" variant="outline" disabled={locked || settings.translocationBlocked || !settings.entitled} onClick={() => void run("repair", async () => {
              const results = await bridge.mcp.repairClients()
              const failures = results.filter(result => !result.ok)
              if (failures.length) throw new Error(failures.map(item => item.message).join(" "))
              await load()
              toast(ui("mcp.clientPathsRepairedRestartThe"), "success")
            })}><Wrench aria-hidden="true" /> {ui("mcp.repairClientPaths")}</Button>
          </div>
        )}
        {detected.length ? <ul className="divide-y border-t">{detected.map(clientRow)}</ul>
          : <p className="mb-4 text-sm">{ui("mcp.noSupportedClientsDetectedOpen")}</p>}
        {others.length > 0 && <details className="group border-t py-4">
          <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-medium">
            <ChevronDown className="size-4 -rotate-90 group-open:rotate-0" aria-hidden="true" /> {ui("mcp.moreSupportedClientsCount", { count: others.length })}
          </summary>
          <ul className="mt-3 divide-y">{others.map(clientRow)}</ul>
        </details>}
        <details className="group border-t py-4">
          <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-medium">
            <ChevronDown className="size-4 -rotate-90 group-open:rotate-0" aria-hidden="true" /> {ui("mcp.otherMcpClients")}
          </summary>
          <p className={cn(hint, "mt-3")}>{ui("mcp.mergeThisEntryIntoYour")}</p>
          <Snippet text={otherSnippets.stdio} label={ui("mcp.copyStdioConfig")} />
        </details>
      </Card>
      {settings.serverRunning && <StarterPrompts />}
      <ActivityFeed activity={activity} />
      <Advanced state={state} locked={locked} change={change}
        copyToken={() => void run("copy-token", async () => {
          if (!await bridge.mcp.copyAdvancedHttpToken()) throw new Error(ui("mcp.enableDirectHttpAccessBefore"))
          toast(ui("mcp.tokenCopiedKeepItPrivate"), "success")
        })}
        rotate={() => void run("rotate", async () => {
          if (!await confirm({
            title: ui("mcp.rotateTheHttpToken"),
            description: ui("mcp.theOldTokenWillStop"),
            confirmLabel: ui("mcp.rotateToken"),
          })) return
          setState(await bridge.mcp.rotateAdvancedHttpToken())
          toast(ui("mcp.httpTokenRotatedCopyThe"), "success")
        })}
      />
    </>
  )
}

function Toggle({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled: boolean; onChange: (value: boolean) => void }) {
  return (
    <button aria-label={label} role="switch" aria-checked={checked} disabled={disabled} onClick={() => onChange(!checked)}
      className={cn("flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
        checked ? "bg-primary" : "bg-gray-400")}>
      <span className={cn("size-5 rounded-full bg-white shadow-sm transition-transform motion-reduce:transition-none", checked && "translate-x-5")} />
    </button>
  )
}

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast(uiText("mcp.copiedToTheClipboard"), "success")
  } catch {
    toast(uiText("mcp.clipboardUnavailableSelectTheText"), "error")
  }
}

function Snippet({ text, label }: { text: string; label: string }) {
  return (
    <div className="mt-3 space-y-3">
      <pre className="whitespace-pre-wrap break-all rounded-2xl bg-secondary p-4 font-mono text-xs select-text">{text.trim()}</pre>
      <Button size="sm" variant="outline" onClick={() => void copy(text)}><Copy aria-hidden="true" /> {label}</Button>
    </div>
  )
}

const clientStatus = { connected: uiSource("mcp.configured"), needs_repair: uiSource("mcp.needsRepair"), detected: uiSource("mcp.detected"), not_detected: uiSource("common.notDetected") }

function ClientRow({ card, busy, blocked, entitled, canShare, onSetup, onExport }: {
  card: McpClientCard; busy: string; blocked: boolean; entitled: boolean; canShare: boolean
  onSetup: (remove: boolean) => void; onExport: () => void
}) {
  const ui = useUiText()
  const remove = card.canUninstall
  const windows = card.id === "windows-odr"
  const client = card.label
  const [label, clientLabel] = windows
    ? remove ? [ui("mcp.unregister"), ui("mcp.unregisterClient", { client })] : [ui("mcp.register"), ui("mcp.registerClient", { client })]
    : remove ? [ui("mcp.uninstall"), ui("mcp.uninstallClient", { client })] : [ui("mcp.install"), ui("mcp.installClient", { client })]
  const connected = card.status === "connected"
  const needsHelp = card.configParseError || card.status === "needs_repair"
  return (
    <li className="py-3.5">
      <div className={row}>
        <div className="min-w-0 flex-1 basis-44">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h3 className="text-sm font-medium">{card.label}</h3>
            {card.experimental && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-900">{ui("mcp.experimental")}</span>}
            <span className={cn("text-xs text-muted-foreground", connected && "text-emerald-700 dark:text-emerald-400", needsHelp && "text-amber-700 dark:text-amber-400")}>
              {card.configParseError ? ui("mcp.manualSetupRequired") : ui(clientStatus[card.status])}
            </span>
          </div>
          {card.detail && <p className={cn(hint, "mt-1")}>{uiKnown(card.detail)}</p>}
        </div>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
          {card.id === "claude-desktop" && (
            <Button size="sm" variant="ghost" disabled={!!busy || !entitled} onClick={onExport} title={ui("mcp.saveAClaudeDesktopExtension")}>
              <Download aria-hidden="true" /> {ui("mcp.exportMcpb")}
            </Button>
          )}
          {!windows && <Button size="sm" variant="ghost" aria-label={card.copyCommand ? ui("mcp.copyClientCommand", { client }) : ui("mcp.copyClientConfig", { client })}
            onClick={() => void copy(card.copyCommand ?? card.copySnippet)}>
            <Copy aria-hidden="true" /> {card.copyCommand ? ui("mcp.copyCommand") : ui("mcp.copyConfig")}
          </Button>}
          <Button size="sm" variant="outline" className="min-w-24" aria-label={clientLabel}
            disabled={!!busy || blocked || (!remove && (!card.canInstall || !canShare))}
            onClick={() => onSetup(remove)}>
            {busy === card.id && <Loader2 className="animate-spin" aria-hidden="true" />}{label}
          </Button>
        </div>
      </div>
      {card.configParseError && (
        <details className={cn(warning, "mt-3")}>
          <summary className="cursor-pointer break-all"><UiText id="mcp.checkTheFormatOrExisting" values={{ configPath: card.configPath }} components={{ code: <code className="select-text" /> }} /></summary>
          <p className="mt-2">{ui("mcp.tenuvaultLeftThisFileUnchanged")}</p>
          <Snippet text={card.copySnippet} label={ui("mcp.copyConfig")} />
        </details>
      )}
    </li>
  )
}

function StarterPrompts() {
  const ui = useUiText()
  const prompts = [
    ui("mcp.checkMyBackupsWithGet"),
    ui("mcp.whichFoldersDidMyLatest"),
    ui("mcp.whatChangedBetweenMyLast"),
  ]
  const promptText = (question: string) => ui("mcp.useOnlyTenuvaultLocalMcp", { question })
  return (
    <Card className="p-6">
      <h2 className={title}>{ui("mcp.tryItInYourClient")}</h2>
      <p className={cn(hint, "mt-1")}>{ui("mcp.eachPromptAsksYourClient")}</p>
      <ul className="mt-3 divide-y">
        {prompts.map(prompt => <li className={cn(row, "py-2 text-sm")} key={prompt}>
          <span className="min-w-48 flex-1">{prompt}</span>
          <Button size="sm" variant="ghost" aria-label={ui("mcp.copyPromptForPrompt", { prompt })} onClick={() => void copy(promptText(prompt))}><Copy aria-hidden="true" /> {ui("mcp.copyPrompt")}</Button>
        </li>)}
      </ul>
    </Card>
  )
}

function PendingApprovals({ actions }: { actions: McpPendingActionView[] }) {
  const ui = useUiText()
  return (
    <section className={warning} aria-label={ui("mcp.pendingApprovals")}>
      <h2 className="font-medium">{ui("mcp.pendingApprovalsCount", { count: actions.length })}</h2>
      <ul className="divide-y divide-amber-200 dark:divide-amber-900">
        {actions.map(action => (
          <li key={action.actionId} className={cn(row, "py-2")}>
            <p className="min-w-0 flex-1 break-words">
              {action.kind === "backup" ? ui("common.backup") : ui("common.restore")} · {mcpSafeText(action.targetTenantName ?? action.tenantName, 200)}
              <span className="block text-xs">{ui("mcp.expiresAtExpiresAtUnverified", { expiresAt: new Date(action.expiresAt).toLocaleTimeString(uiLocale()), clientName: mcpSafeText(action.clientName, 100) })}</span>
            </p>
            <Button size="sm" variant="outline" className="text-foreground" onClick={() => reviewMcpAction(action.actionId)}>{ui("common.review")}</Button>
          </li>
        ))}
      </ul>
    </section>
  )
}

function ActivityFeed({ activity }: { activity: McpActivityView[] }) {
  const ui = useUiText()
  const tenants = useTenants()
  const [all, setAll] = useState(false)
  const names = new Map(tenants.map(tenant => [tenant.credentials?.tenantId.toLowerCase(), tenant.name]))
  return (
    <Card className="p-6">
      <div className={row}>
        <h2 className={title}>{ui("mcp.recentActivity")}</h2>
        {activity.length > 6 && <Button variant="ghost" size="sm" onClick={() => setAll(!all)}>{all ? ui("mcp.showFewer") : ui("mcp.showAllCount", { count: activity.length })}</Button>}
      </div>
      <p className={cn(hint, "mt-1")}>{ui("mcp.theLast100LocalMcp")}</p>
      {!activity.length ? <p className="mt-4 border-t pt-4 text-sm">{ui("mcp.noToolCallsYetAsk")}</p> : (
        <div className="mt-4 max-h-96 overflow-auto">
          <table className="w-full text-left text-sm">
            <thead className="sticky top-0 bg-card text-xs text-muted-foreground">
              <tr>{[ui("common.time"), ui("mcp.client"), ui("mcp.tool"), ui("common.tenant"), ui("common.status")].map(name => <th key={name} scope="col" className="py-2 pr-4 font-medium">{name}</th>)}</tr>
            </thead>
            <tbody className="divide-y">
              {(all ? activity : activity.slice(0, 6)).map(entry => (
                <tr key={entry.id}>
                  <td className="whitespace-nowrap py-3 pr-4 text-xs text-muted-foreground"><time dateTime={entry.timestamp} title={new Date(entry.timestamp).toLocaleString(uiLocale())}>{new Date(entry.timestamp).toLocaleTimeString(uiLocale())}</time></td>
                  <td className="max-w-36 break-words py-3 pr-4">{mcpSafeText(entry.clientName, 100)}</td>
                  <td className="break-all py-3 pr-4 font-mono text-xs" title={uiKnown(mcpSafeText(entry.summary, 240))}>{mcpSafeText(entry.tool, 80)}</td>
                  <td className="max-w-48 break-words py-3 pr-4" title={entry.tenantId}>{entry.tenantId ? mcpSafeText(names.get(entry.tenantId.toLowerCase()) ?? entry.tenantId, 120) : "—"}</td>
                  <td className={cn("py-3 text-xs first-letter:uppercase", entry.status === "completed" ? "text-emerald-700 dark:text-emerald-400"
                    : entry.status === "failed" ? "text-destructive" : "text-muted-foreground")}>{uiKnown(mcpSafeText(entry.status, 50).replaceAll("_", " "))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  )
}

function Advanced({ state, locked, change, copyToken, rotate }: {
  state: McpScreenState; locked: boolean; change: (patch: McpSettingsPatch) => void; copyToken: () => void; rotate: () => void
}) {
  const ui = useUiText()
  const { settings, otherSnippets } = state
  const [port, setPort] = useState(String(settings.advancedHttpPort))
  useEffect(() => { setPort(String(settings.advancedHttpPort)) }, [settings.advancedHttpPort])
  const valid = /^\d{4,5}$/.test(port) && Number(port) >= 1024 && Number(port) <= 65535
  const disabled = locked || !settings.serverRunning
  return (
    <Card className="px-6">
      <details className="group">
        <summary className="flex cursor-pointer list-none items-center gap-3 py-5">
          <h2 className={title}>{ui("mcp.advanced")}</h2>
          <span className={hint}>{settings.advancedHttpEnabled ? ui("mcp.directHttpOn") : ui("mcp.directHttpOff")}</span>
          <ChevronDown className="ml-auto size-4 group-open:rotate-180" aria-hidden="true" />
        </summary>
        <div className="space-y-4 border-t py-5">
          <div className={row}>
            <div className="min-w-52 flex-1">
              <h3 className="text-sm font-medium">{ui("mcp.directLocalHttpAccess")}</h3>
              <p className={hint}>{ui("mcp.onlyForClientsThatUse")}</p>
            </div>
            <Toggle label={ui("mcp.directLocalHttpAccess")} checked={settings.advancedHttpEnabled} disabled={disabled && (!settings.advancedHttpEnabled || locked)}
              onChange={advancedHttpEnabled => change({ advancedHttpEnabled })} />
          </div>
          {settings.advancedHttpEnabled && (
            <>
              <form className="flex flex-wrap items-end gap-3" onSubmit={event => {
                event.preventDefault()
                if (valid && !disabled && Number(port) !== settings.advancedHttpPort) change({ advancedHttpPort: Number(port) })
              }}>
                <label className="text-sm font-medium">{ui("mcp.preferredPort")}
                  <Input type="number" min={1024} max={65535} step={1} required className="mt-1 w-32" value={port} disabled={disabled} onChange={event => setPort(event.target.value)} />
                </label>
                <Button type="submit" variant="outline" disabled={disabled || !valid || Number(port) === settings.advancedHttpPort}>{ui("mcp.applyPort")}</Button>
                {!valid && <p className="text-sm text-destructive">{ui("mcp.chooseAPortFrom1024")}</p>}
              </form>
              <p className={hint}>{ui("mcp.changingThePortReconnectsClients")}</p>
              {settings.serverRunning && otherSnippets.http && <Snippet text={otherSnippets.http} label={ui("mcp.copyUrlAndHeaderTemplate")} />}
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" disabled={disabled || !settings.hasAdvancedHttpToken} onClick={copyToken}>{ui("mcp.copyToken")}</Button>
                <Button size="sm" variant="outline" disabled={disabled} onClick={rotate}>{ui("mcp.rotateToken")}</Button>
              </div>
            </>
          )}
        </div>
      </details>
    </Card>
  )
}
