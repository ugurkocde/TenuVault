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
const cloudNotice = "When you use a cloud model, your client sends tool results outside your Microsoft tenant to its AI provider, even in read-only mode. Results can include tenant names, IDs, policy settings, assignments and audit details."
const clientNotice = "Local MCP cannot click through the app or run commands. A request can bring TenuVault forward for review. Your client’s separate computer control, terminal or file permissions can bypass the tenant and read-only limits you set here."

function message(error: unknown) {
  return error instanceof Error ? mcpSafeText(error.message, 500) : "Could not update Local MCP. Try again."
}

export default function McpPage() {
  const { status, signedInTenantIds, error, refresh } = useLicense()
  const covered = anyTenantIncludes(status, signedInTenantIds, "mcpServer")
  return (
    <div className="max-w-6xl space-y-6 p-6 lg:p-8">
      <header className={row}>
        <div>
          <h1 className="text-4xl font-medium tracking-tight">Local MCP</h1>
          <p className="mt-2 text-lg text-muted-foreground">Connect AI clients on this computer to your TenuVault backups.</p>
        </div>
        <Button size="sm" variant="ghost" onClick={() => void bridge.app.openExternal(`${DOCS_HOME_URL}mcp/`).catch(() => toast("Could not open the setup guide.", "error"))}>
          <BookOpen aria-hidden="true" /> Setup guide
        </Button>
      </header>
      {covered === undefined && !status?.plan ? (
        error ? <p role="alert">{error} <Button size="sm" variant="outline" onClick={() => void refresh().catch(() => undefined)}>Try again</Button></p>
          : <p role="status" className={hint}>Checking your plan…</p>
      ) : covered || status?.plan === "pro" || status?.plan === "msp" ? (
        <McpWorkspace key={`${covered}-${[...(signedInTenantIds ?? [])].sort().join(",")}`} />
      ) : (
        <>
          <LockedPreview
            feature="mcpServer"
            summary="Ask a local AI client what changed in a backup, find a policy or compare it with the live tenant."
            points={[
              "Connect GitHub Copilot, Codex, Claude Code, Claude Desktop, Cursor, Devin Local or Windsurf.",
              "Choose the tenants to share. Start read-only and approve each restore in TenuVault.",
              "The server runs on this computer. " + cloudNotice,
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
  const [enabled, setEnabled] = useState(false)
  useEffect(() => {
    void bridge.mcp.status().then(value => setEnabled(value.enabled), () => undefined)
  }, [])
  if (!enabled) return null
  return (
    <Button variant="outline" onClick={() => void bridge.mcp.setSettings({ enabled: false }).then(
      () => setEnabled(false), error => toast(message(error), "error"),
    )}>Turn off Local MCP</Button>
  )
}

function McpWorkspace() {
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
    <div role="alert" className={warning}>{error} <Button size="sm" variant="outline" onClick={() => void load()}>Try again</Button></div>
  ) : <p className={hint} role="status">Checking the server and installed clients…</p>

  const { settings, clients, pendingActions, activity, repairNeeded, otherSnippets, eligibleTenantIds } = state
  if (settings.disabledByPolicy) return <p role="status" className={warning}>Your organization has disabled Local MCP on this computer.</p>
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
    const install = card?.id === "windows-odr" ? "Register" : "Install"
    const access = !guarded ? "Access is read-only." : settings.autoAllowStartBackup
      ? "Clients can start backups of the saved scope without asking. Other requests need your approval."
      : "Clients can request backups and restores for your approval."
    return confirm({
      title: card ? `${install} TenuVault in ${card.label}?` : "Turn on Local MCP?",
      description: <>
        <span className="block">{card && !settings.enabled && "This also turns on Local MCP. "}{access} Apps running under your local user account can read data from the following {selected.length === 1 ? "tenant" : "tenants"}.</span>
        <span className="my-3 block max-h-36 overflow-y-auto">
          {selected.map(id => <span className="block break-words" key={id}><strong>{tenantNames.get(id)}</strong> <span className="select-text break-all font-mono text-xs">{id}</span></span>)}
        </span>
        <span className="block">{cloudNotice} Only use clients approved by your organization.</span>
        <span className="mt-3 block">{clientNotice}</span>
      </>,
      confirmLabel: !card ? "Turn on Local MCP" : settings.enabled ? install : `Turn on and ${install.toLowerCase()}`,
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
        title: "Turn off Local MCP and revoke the HTTP token?",
        description: "Clients will disconnect and waiting requests will be cancelled. Changes in progress will finish. The next start will be read-only.",
        confirmLabel: "Turn off Local MCP",
      })) return
    } else if ((patch.enabled === false || patch.mode === "read-only") && waiting.length && !await confirm({
      title: "Cancel pending approvals?",
      description: "All waiting requests will be cancelled. Changes already in progress will finish.",
      confirmLabel: "Cancel requests", cancelLabel: "Keep settings",
    })) return
    if (patch.autoAllowStartBackup && !await confirm({
      title: "Allow backups without approval?",
      description: "After device verification, any client with Local MCP access can start a backup using the shared tenant’s saved scope. A custom scope, a retry or a restore still requires your approval.",
      confirmLabel: "Allow backups",
    })) return
    if (patch.advancedHttpEnabled === false && !await confirm({
      title: "Turn off direct HTTP access?",
      description: "Direct HTTP sessions will disconnect and the current token will be revoked. Local clients using the bridge can keep working.",
      confirmLabel: "Turn off HTTP",
    })) return
    setTest(undefined)
    setState(patch.enabled ? await start() : await bridge.mcp.setSettings(patch))
    if (patch.enabled === false) setChosen(undefined)
  })

  const setup = (card: McpClientCard, remove: boolean) => void run(card.id, async () => {
    if (remove) {
      if (!await confirm({
        title: `Remove TenuVault from ${card.label}?`,
        description: `This removes the ${settings.serverName} entry. Restart the client to close its session. Turn off Local MCP to stop all clients immediately.`,
        confirmLabel: card.id === "windows-odr" ? "Unregister" : "Uninstall",
      })) return
    } else if (!await confirmAccess(card)) return
    const starting = !remove && !settings.enabled
    try {
      if (!remove && !settings.serverRunning) {
        const next = await start()
        setState(next)
        if (!next.settings.serverRunning) throw new Error("The server could not start. Check your tenant connection and try again.")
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
      message: result.ok ? `Local server responded in ${result.latencyMs} ms. This test does not contact an AI provider.` : mcpSafeText(result.error ?? "Connection failed.", 300),
    })
  })

  const clientRow = (card: McpClientCard) => (
    <ClientRow key={card.id} card={card} busy={busy} blocked={settings.translocationBlocked} entitled={settings.entitled}
      canShare={canShare} onSetup={remove => setup(card, remove)}
      onExport={() => void run("export", async () => {
        const result = await bridge.mcp.exportMcpb()
        if (result.saved) toast("Claude Desktop extension saved. Open it in Claude Desktop to finish setup.", "success")
      })}
    />
  )

  return (
    <>
      {confirmDialog}
      {error && <div role="alert" className={cn(warning, row, "break-words")}>{error}<Button size="sm" variant="outline" onClick={() => void load()}>Refresh</Button></div>}
      {!settings.entitled && (
        <p className={warning}>Sign in to a tenant covered by Pro, a Pro trial or MSP to start the server. <Link className="underline" to="/portal/tenants">Manage tenants</Link></p>
      )}
      {waiting.length > 0 && <PendingApprovals actions={waiting} />}
      <Card className="space-y-4 p-6">
        <div className={row}>
          <div className="flex items-center gap-3">
            <h2 className={title}>Local server</h2>
            <span className="flex items-center gap-1.5 text-sm text-muted-foreground" role="status">
              <span className={cn("size-2 rounded-full", settings.serverRunning ? "bg-emerald-500" : "bg-gray-400")} />
              {settings.serverRunning ? "Running" : settings.enabled ? "Stopped" : "Off"}
            </span>
          </div>
          <div className="flex items-center gap-4">
            {settings.enabled && !settings.serverRunning && <Button size="sm" variant="outline" disabled={locked || !canShare} onClick={() => change({ enabled: true })}>Retry start</Button>}
            {settings.serverRunning && <Button size="sm" variant="outline" disabled={locked} onClick={testConnection}>
              {busy === "test" && <Loader2 className="animate-spin" aria-hidden="true" />} Test local server
            </Button>}
            <Toggle label="Enable local MCP server" checked={settings.enabled} disabled={locked || (!settings.enabled && !settings.entitled)} onChange={toggle} />
          </div>
        </div>
        <div className={cn(hint, "flex items-start gap-3 rounded-2xl bg-secondary/60 p-4")}>
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-foreground" aria-hidden="true" />
          <div className="space-y-1.5">
            <p><strong className="font-medium text-foreground">On this computer</strong> · Your client connects to the server included in TenuVault. TenuVault keeps Microsoft credentials and backup keys out of tool results.</p>
            <p><strong className="font-medium text-foreground">Data sharing</strong> · {cloudNotice}</p>
            <p><strong className="font-medium text-foreground">Client permissions</strong> · {clientNotice} Disable those permissions in your client for an MCP-only session.</p>
          </div>
        </div>
        {test && <p role="status" className={cn("flex items-center gap-2 text-sm", test.ok ? "text-emerald-700 dark:text-emerald-400" : "text-destructive")}>
          {test.ok && <Check className="size-4" aria-hidden="true" />}{test.message}
        </p>}
        {settings.enabled && !settings.serverRunning && <p className={warning}>Local MCP could not start. Check your sign-in and retry, or turn it off to choose tenants again.</p>}
        {(settings.enabled || settings.entitled) && (
          <fieldset ref={tenantList} className="min-w-0 space-y-2" disabled={locked}>
            <legend className="text-sm font-medium">{settings.enabled ? "Shared tenants" : "Choose tenants to share"}</legend>
            <div className="max-h-44 space-y-2 overflow-y-auto">
              {(settings.enabled ? selected : eligibleTenantIds).map(id => (
                <label key={id} className="flex items-start gap-2 text-sm">
                  {!settings.enabled && <Checkbox className="mt-0.5" checked={selected.includes(id)} disabled={locked}
                    onCheckedChange={value => {
                      setChosen(value === true ? [...selected, id] : selected.filter(item => item !== id))
                      if (value === true) setTenantPrompt(false)
                    }} />}
                  <span className="min-w-0 break-words">{tenantNames.get(id)} <span className="select-text break-all font-mono text-xs text-muted-foreground">{id}</span>
                    {settings.enabled && !eligibleTenantIds.includes(id) && <span className="ml-1 text-muted-foreground">Currently unavailable</span>}
                  </span>
                </label>
              ))}
            </div>
            {!settings.enabled && eligibleTenantIds.length === 0 && <p className={warning}>No signed-in tenant can be shared yet. <Link className="underline" to="/portal/tenants">Manage tenants</Link></p>}
            {tenantPrompt && !settings.enabled && !canShare && eligibleTenantIds.length > 0 && <p role="alert" className={warning}>Select at least one tenant to turn on Local MCP.</p>}
            <p className={hint}>All apps running under your local user account can use this selection, regardless of the tenant in the sidebar. {settings.enabled ? "Turn off Local MCP to change it." : "Select at least one tenant, then turn on Local MCP or install in a client below."}</p>
          </fieldset>
        )}
        <div className={cn(row, "border-t pt-4")}>
          <div className="min-w-52 flex-1">
            <h3 className="text-sm font-medium">Client access</h3>
            <p className={hint}>{guarded
              ? settings.autoAllowStartBackup ? "Only backups of the saved scope can start automatically." : "Review each backup or restore in TenuVault and verify it on your device."
              : "Check backup health, search, compare and preview restores. Turning on guarded actions requires device verification."}</p>
          </div>
          <fieldset className="flex rounded-full bg-secondary p-1 text-sm" disabled={locked || !settings.serverRunning}>
            <legend className="sr-only">Client access</legend>
            {(["read-only", "guarded-actions"] as const).map(mode => (
              <label key={mode} className={cn("relative rounded-full px-3 py-1.5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
                mode === settings.mode ? "bg-card font-medium text-foreground shadow-sm" : "text-muted-foreground",
                settings.serverRunning && !locked ? "cursor-pointer" : "cursor-default")}>
                <input type="radio" name="mcpAccess" value={mode} className="sr-only" checked={mode === settings.mode} onChange={() => change({ mode })} />
                {mode === "read-only" ? "Read-only" : "Guarded actions"}
              </label>
            ))}
          </fieldset>
        </div>
        {settings.enabled && <div className="space-y-3 text-sm">
          {guarded && <label className="flex items-start gap-2.5">
            <Checkbox className="mt-0.5" checked={settings.autoAllowStartBackup} disabled={locked || !settings.serverRunning} onCheckedChange={value => change({ autoAllowStartBackup: value === true })} />
            Allow backups of the saved scope without asking me first
          </label>}
          <label className="flex items-start gap-2.5">
            <Checkbox className="mt-0.5" checked={settings.autoLaunch} disabled={locked || !settings.serverRunning} onCheckedChange={value => change({ autoLaunch: value === true })} />
            Start TenuVault in the background when a client connects
          </label>
        </div>}
      </Card>

      <Card className="px-6">
        <div className={cn(row, "pb-2 pt-5")}>
          <h2 className={title}>Connect an AI client</h2>
          <Button size="sm" variant="ghost" disabled={locked || checking} onClick={() => void load()}>
            <RefreshCw className={checking ? "animate-spin" : ""} aria-hidden="true" /> Refresh
          </Button>
        </div>
        <p className={cn(hint, "mb-4")}>Install adds TenuVault to your client’s settings. Sign in and manage usage in that client. Detection checks local apps and settings only. Configured means the entry was found.</p>
        {settings.translocationBlocked && <p className={cn(warning, "mb-4")}>{settings.translocationMessage}</p>}
        {repairNeeded.length > 0 && (
          <div className={cn(warning, row, "mb-4")}>
            <p>These clients point to an older bridge path — {clients.filter(card => repairNeeded.includes(card.id)).map(card => card.label).join(", ")}.</p>
            <Button size="sm" variant="outline" disabled={locked || settings.translocationBlocked || !settings.entitled} onClick={() => void run("repair", async () => {
              const results = await bridge.mcp.repairClients()
              const failures = results.filter(result => !result.ok)
              if (failures.length) throw new Error(failures.map(item => item.message).join(" "))
              await load()
              toast("Client paths repaired. Restart the affected clients.", "success")
            })}><Wrench aria-hidden="true" /> Repair client paths</Button>
          </div>
        )}
        {detected.length ? <ul className="divide-y border-t">{detected.map(clientRow)}</ul>
          : <p className="mb-4 text-sm">No supported clients detected. Open a client on this computer and select Refresh, or use manual setup below.</p>}
        {others.length > 0 && <details className="group border-t py-4">
          <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-medium">
            <ChevronDown className="size-4 -rotate-90 group-open:rotate-0" aria-hidden="true" /> More supported clients ({others.length})
          </summary>
          <ul className="mt-3 divide-y">{others.map(clientRow)}</ul>
        </details>}
        <details className="group border-t py-4">
          <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-medium">
            <ChevronDown className="size-4 -rotate-90 group-open:rotate-0" aria-hidden="true" /> Other MCP clients
          </summary>
          <p className={cn(hint, "mt-3")}>Merge this entry into your client’s stdio configuration. Keep existing servers and restart the client.</p>
          <Snippet text={otherSnippets.stdio} label="Copy stdio config" />
        </details>
      </Card>
      {settings.serverRunning && <StarterPrompts />}
      <ActivityFeed activity={activity} />
      <Advanced state={state} locked={locked} change={change}
        copyToken={() => void run("copy-token", async () => {
          if (!await bridge.mcp.copyAdvancedHttpToken()) throw new Error("Enable direct HTTP access before copying a token.")
          toast("Token copied. Keep it private and clear the clipboard after pasting.", "success")
        })}
        rotate={() => void run("rotate", async () => {
          if (!await confirm({
            title: "Rotate the HTTP token?",
            description: "The old token will stop working immediately. Copy the new token to each direct HTTP client.",
            confirmLabel: "Rotate token",
          })) return
          setState(await bridge.mcp.rotateAdvancedHttpToken())
          toast("HTTP token rotated. Copy the new token to your clients.", "success")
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
    toast("Copied to the clipboard.", "success")
  } catch {
    toast("Clipboard unavailable. Select the text and copy it manually.", "error")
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

const clientStatus = { connected: "Configured", needs_repair: "Needs repair", detected: "Detected", not_detected: "Not detected" }

function ClientRow({ card, busy, blocked, entitled, canShare, onSetup, onExport }: {
  card: McpClientCard; busy: string; blocked: boolean; entitled: boolean; canShare: boolean
  onSetup: (remove: boolean) => void; onExport: () => void
}) {
  const remove = card.canUninstall
  const windows = card.id === "windows-odr"
  const label = windows ? remove ? "Unregister" : "Register" : remove ? "Uninstall" : "Install"
  const connected = card.status === "connected"
  const needsHelp = card.configParseError || card.status === "needs_repair"
  return (
    <li className="py-3.5">
      <div className={row}>
        <div className="min-w-0 flex-1 basis-44">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h3 className="text-sm font-medium">{card.label}</h3>
            {card.experimental && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-900">Experimental</span>}
            <span className={cn("text-xs text-muted-foreground", connected && "text-emerald-700 dark:text-emerald-400", needsHelp && "text-amber-700 dark:text-amber-400")}>
              {card.configParseError ? "Manual setup required" : clientStatus[card.status]}
            </span>
          </div>
          {card.detail && <p className={cn(hint, "mt-1")}>{card.detail}</p>}
        </div>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
          {card.id === "claude-desktop" && (
            <Button size="sm" variant="ghost" disabled={!!busy || !entitled} onClick={onExport} title="Save a Claude Desktop extension for this platform">
              <Download aria-hidden="true" /> Export .mcpb
            </Button>
          )}
          {!windows && <Button size="sm" variant="ghost" aria-label={`Copy ${card.label} ${card.copyCommand ? "command" : "config"}`}
            onClick={() => void copy(card.copyCommand ?? card.copySnippet)}>
            <Copy aria-hidden="true" /> {card.copyCommand ? "Copy command" : "Copy config"}
          </Button>}
          <Button size="sm" variant="outline" className="min-w-24" aria-label={`${label} ${card.label}`}
            disabled={!!busy || blocked || (!remove && (!card.canInstall || !canShare))}
            onClick={() => onSetup(remove)}>
            {busy === card.id && <Loader2 className="animate-spin" aria-hidden="true" />}{label}
          </Button>
        </div>
      </div>
      {card.configParseError && (
        <details className={cn(warning, "mt-3")}>
          <summary className="cursor-pointer break-all">Check the format or existing entry in <code className="select-text">{card.configPath}</code>. Show manual setup</summary>
          <p className="mt-2">TenuVault left this file unchanged. Check the existing settings before merging this entry.</p>
          <Snippet text={card.copySnippet} label="Copy config" />
        </details>
      )}
    </li>
  )
}

function StarterPrompts() {
  const prompts = [
    "Check my backups with get_backup_health. Explain coverage gaps, storage warnings and the next scheduled run.",
    "Which folders did my latest backup miss? Use get_backup_coverage to show when each was last read.",
    "What changed between my last two complete backups? Summarize the policy changes.",
  ]
  const promptText = (question: string) => `Use only TenuVault Local MCP. ${question} Ask me which tenant if needed. No computer control, terminal, files, logs or changes. If evidence is missing, tell me and stop.`
  return (
    <Card className="p-6">
      <h2 className={title}>Try it in your client</h2>
      <p className={cn(hint, "mt-1")}>Each prompt asks your client to use only Local MCP and stop if information is missing. Prompts cannot enforce permissions. Copied prompts contain no tenant data.</p>
      <ul className="mt-3 divide-y">
        {prompts.map(prompt => <li className={cn(row, "py-2 text-sm")} key={prompt}>
          <span className="min-w-48 flex-1">{prompt}</span>
          <Button size="sm" variant="ghost" aria-label={`Copy prompt for ${prompt}`} onClick={() => void copy(promptText(prompt))}><Copy aria-hidden="true" /> Copy prompt</Button>
        </li>)}
      </ul>
    </Card>
  )
}

function PendingApprovals({ actions }: { actions: McpPendingActionView[] }) {
  return (
    <section className={warning} aria-label="Pending approvals">
      <h2 className="font-medium">Pending approvals ({actions.length})</h2>
      <ul className="divide-y divide-amber-200 dark:divide-amber-900">
        {actions.map(action => (
          <li key={action.actionId} className={cn(row, "py-2")}>
            <p className="min-w-0 flex-1 break-words">
              {action.kind === "backup" ? "Backup" : "Restore"} · {mcpSafeText(action.targetTenantName ?? action.tenantName, 200)}
              <span className="block text-xs">Expires at {new Date(action.expiresAt).toLocaleTimeString()} · Unverified client {mcpSafeText(action.clientName, 100)}</span>
            </p>
            <Button size="sm" variant="outline" className="text-foreground" onClick={() => reviewMcpAction(action.actionId)}>Review</Button>
          </li>
        ))}
      </ul>
    </section>
  )
}

function ActivityFeed({ activity }: { activity: McpActivityView[] }) {
  const tenants = useTenants()
  const [all, setAll] = useState(false)
  const names = new Map(tenants.map(tenant => [tenant.credentials?.tenantId.toLowerCase(), tenant.name]))
  return (
    <Card className="p-6">
      <div className={row}>
        <h2 className={title}>Recent activity</h2>
        {activity.length > 6 && <Button variant="ghost" size="sm" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${activity.length}`}</Button>}
      </div>
      <p className={cn(hint, "mt-1")}>The last 100 Local MCP calls in this session. Client names are unverified. Desktop clicks, commands and file reads by other tools do not appear here.</p>
      {!activity.length ? <p className="mt-4 border-t pt-4 text-sm">No tool calls yet. Ask your client to list the tenants you shared.</p> : (
        <div className="mt-4 max-h-96 overflow-auto">
          <table className="w-full text-left text-sm">
            <thead className="sticky top-0 bg-card text-xs text-muted-foreground">
              <tr>{["Time", "Client", "Tool", "Tenant", "Status"].map(name => <th key={name} scope="col" className="py-2 pr-4 font-medium">{name}</th>)}</tr>
            </thead>
            <tbody className="divide-y">
              {(all ? activity : activity.slice(0, 6)).map(entry => (
                <tr key={entry.id}>
                  <td className="whitespace-nowrap py-3 pr-4 text-xs text-muted-foreground"><time dateTime={entry.timestamp} title={new Date(entry.timestamp).toLocaleString()}>{new Date(entry.timestamp).toLocaleTimeString()}</time></td>
                  <td className="max-w-36 break-words py-3 pr-4">{mcpSafeText(entry.clientName, 100)}</td>
                  <td className="break-all py-3 pr-4 font-mono text-xs" title={mcpSafeText(entry.summary, 240)}>{mcpSafeText(entry.tool, 80)}</td>
                  <td className="max-w-48 break-words py-3 pr-4" title={entry.tenantId}>{entry.tenantId ? mcpSafeText(names.get(entry.tenantId.toLowerCase()) ?? entry.tenantId, 120) : "—"}</td>
                  <td className={cn("py-3 text-xs first-letter:uppercase", entry.status === "completed" ? "text-emerald-700 dark:text-emerald-400"
                    : entry.status === "failed" ? "text-destructive" : "text-muted-foreground")}>{mcpSafeText(entry.status, 50).replaceAll("_", " ")}</td>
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
  const { settings, otherSnippets } = state
  const [port, setPort] = useState(String(settings.advancedHttpPort))
  useEffect(() => { setPort(String(settings.advancedHttpPort)) }, [settings.advancedHttpPort])
  const valid = /^\d{4,5}$/.test(port) && Number(port) >= 1024 && Number(port) <= 65535
  const disabled = locked || !settings.serverRunning
  return (
    <Card className="px-6">
      <details className="group">
        <summary className="flex cursor-pointer list-none items-center gap-3 py-5">
          <h2 className={title}>Advanced</h2>
          <span className={hint}>Direct HTTP {settings.advancedHttpEnabled ? "on" : "off"}</span>
          <ChevronDown className="ml-auto size-4 group-open:rotate-180" aria-hidden="true" />
        </summary>
        <div className="space-y-4 border-t py-5">
          <div className={row}>
            <div className="min-w-52 flex-1">
              <h3 className="text-sm font-medium">Direct local HTTP access</h3>
              <p className={hint}>Only for clients that use Streamable HTTP. Anyone on this computer with the token can use MCP. Enabling access and copying the token require device verification. Never expose this endpoint to the internet.</p>
            </div>
            <Toggle label="Direct local HTTP access" checked={settings.advancedHttpEnabled} disabled={disabled && (!settings.advancedHttpEnabled || locked)}
              onChange={advancedHttpEnabled => change({ advancedHttpEnabled })} />
          </div>
          {settings.advancedHttpEnabled && (
            <>
              <form className="flex flex-wrap items-end gap-3" onSubmit={event => {
                event.preventDefault()
                if (valid && !disabled && Number(port) !== settings.advancedHttpPort) change({ advancedHttpPort: Number(port) })
              }}>
                <label className="text-sm font-medium">Preferred port
                  <Input type="number" min={1024} max={65535} step={1} required className="mt-1 w-32" value={port} disabled={disabled} onChange={event => setPort(event.target.value)} />
                </label>
                <Button type="submit" variant="outline" disabled={disabled || !valid || Number(port) === settings.advancedHttpPort}>Apply port</Button>
                {!valid && <p className="text-sm text-destructive">Choose a port from 1024 to 65535.</p>}
              </form>
              <p className={hint}>Changing the port reconnects clients. If it is busy, TenuVault picks a free local port.</p>
              {settings.serverRunning && otherSnippets.http && <Snippet text={otherSnippets.http} label="Copy URL and header template" />}
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" disabled={disabled || !settings.hasAdvancedHttpToken} onClick={copyToken}>Copy token</Button>
                <Button size="sm" variant="outline" disabled={disabled} onClick={rotate}>Rotate token</Button>
              </div>
            </>
          )}
        </div>
      </details>
    </Card>
  )
}
