import { FailedAttemptLog } from "../src/main/backup/failed-attempts"
import { recordBackupAudit } from "../src/main/backup/audit"
import { EventEmitter } from "node:events"
import { readFileSync } from "node:fs"
import type { BrowserWindow } from "electron"
import { transformSync } from "esbuild"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NetworkUnreachableError } from "../src/main/api/network-error"
import { BackupEngine, type BackupJob } from "../src/main/backup/engine"
import { instanceAction, isToastEmbeddingLaunch } from "../src/main/backup/headless-run"
import { backupTenantLabel, navigateToBackupSchedule, notifyBackupFailure } from "../src/main/backup/notifications"
import { setMainLanguage } from "../src/main/language"
import { RefusalLog, refuseUnlicensedBackup } from "../src/main/backup/refusals"
import { BackupScheduler, notifiedStatus, reportsResult, runUnattended, scheduledResult, type ScheduledRunResult } from "../src/main/backup/scheduler"
import { isLocalAccount } from "../src/main/storage/blob-emulator"
import { BACKUP_TOAST_PROTOCOL, backupToastArgument, backupToastXml, parseBackupToastArgument, parseBackupToastArgv, parseForwardedBackupToast } from "../src/shared/backup-toast"
import { isGuid } from "../src/shared/security"
import { localStorageAccountName } from "../src/shared/constants"
import type { BackupRefusal } from "../src/shared/ipc"
import { allows, PlanRequired } from "../src/shared/plans"
import { memoryStore } from "./helpers"

const notifications = vi.hoisted(() => ({ supported: true, created: [] as Array<{ title: string; body: string; toastXml?: string; click: () => void; show: ReturnType<typeof vi.fn<() => void>> }> }))
vi.mock("electron", () => ({
  Notification: class {
    static isSupported() { return notifications.supported }
    entry: typeof notifications.created[number]
    constructor(options: { title: string; body: string; toastXml?: string }) {
      this.entry = { ...options, click: () => undefined, show: vi.fn() }
      notifications.created.push(this.entry)
    }
    on(_event: string, callback: () => void) { this.entry.click = callback }
    show() { this.entry.show() }
  },
}))

const tenant = { tenantId: "11111111-1111-1111-1111-111111111111", name: "Contoso" }
const routeScript = `location.hash = ${JSON.stringify(`/portal/backup?tab=schedule&tenant=${tenant.tenantId}`)}`
const index = readFileSync(new URL("../src/main/index.ts", import.meta.url), "utf8")
type Trigger = BackupRefusal["trigger"]
type Profile = { name: string; clientId: string; storageAccountName: string }

function tenantProfileFixture(metadata: { name?: string; domain?: string }) {
  const source = index.slice(index.indexOf("const tenantProfile ="), index.indexOf("// Hoisted: licence updates ask"))
  const connections = { activeProfiles: () => JSON.stringify([{
    ...metadata,
    credentials: { tenantId: tenant.tenantId, appId: "app" },
    resources: { storageAccountName: localStorageAccountName(tenant.tenantId) },
  }]) }
  return new Function("connections", "backupTenantLabel", transformSync(source, { loader: "ts" }).code + "\nreturn tenantProfile;")(
    connections, backupTenantLabel,
  ) as (tenantId: string) => Profile
}

// Exercise the main-process runner with the real engine, without starting Electron.
function unattendedFixture(getToken: () => Promise<string>, authorizeRun?: () => Promise<void>, attempts = new FailedAttemptLog(memoryStore())) {
  const dispatch = vi.fn(async (input: unknown) => input)
  const engine = new BackupEngine({
    authorizeRun,
    fetch: vi.fn(async () => new Response(null, { status: 201 })), getToken,
    onFinished: (job, request, tokens) => {
      attempts.finished(job, request)
      if (tokens) void recordBackupAudit({ record: async (_binding, input) => { await dispatch(input) } },
        job, request, tokens, { id: "admin", email: "", name: "Admin" }, "1.0.0")
    },
  })
  const start = vi.spyOn(engine, "start")
  const source = index.slice(index.indexOf("const refusals ="), index.indexOf("const scheduler = new BackupScheduler"))
  const dependencies = {
    RefusalLog, LATE_SLOT_MS: 60_000, emitLateBackup: async () => {},
    appStore: { get: () => null, set: vi.fn() },
    mainWindow: null,
    failedAttempts: attempts,
    azureSettings: { follower: vi.fn(() => false), localStatus: vi.fn((): { problem?: string } => ({})) },
    tenantProfile: tenantProfileFixture({ name: tenant.name }),
    isLocalAccount,
    azureBackupBlocker: () => undefined,
    scheduler: { stored: () => [] },
    PlanRequired,
    allows,
    license: { requireEntitlement: async () => "msp" },
    refuseUnlicensedBackup,
    waitForJob: async (job: BackupJob) => {
      await vi.waitFor(() => {
        expect(job.status).not.toBe("Running")
        expect(job.endTime).toBeDefined()
      })
      return job
    },
    engine,
    scheduledResult,
    notifiedStatus,
    runUnattended,
    reportsResult,
    scopes: { get: () => ({ scope: { excluded: [] } }) },
    accounts: { get: () => undefined },
    host: { dispatch: vi.fn(async (_request: Request) => new Response(null, { status: 200 })) },
    INTERNAL_API_ORIGIN: "http://tenuvault.internal",
    DELEGATED_CLIENT_SECRET: "",
    notifyFailure: (tenantId: string, name: string, message: string, trigger: Trigger) => notifyBackupFailure({ tenantId, name }, message, trigger, () => null),
    // Notification channel events are covered by the notifications suites; here they are inert.
    emitBackupOutcome: vi.fn(async () => ({ created: 0, localCreated: false })),
    connections: { needsSignInMethod: () => false },
    featureDeps: {},
    finishRunWork: () => undefined,
    notifyAndOpen: () => undefined,
  }
  const run = new Function(...Object.keys(dependencies), transformSync(source, { loader: "ts" }).code + "\nreturn runScheduledBackup;")(
    ...Object.values(dependencies),
  ) as (tenantId: string, trigger: Trigger, afterFailure?: boolean, slot?: string) => Promise<ScheduledRunResult>
  return { run, start, engine, dispatch, attempts, localStatus: dependencies.azureSettings.localStatus, follower: dependencies.azureSettings.follower }
}

function windowFixture(loading = false) {
  const webContents = Object.assign(new EventEmitter(), {
    isLoadingMainFrame: () => loading,
    executeJavaScript: vi.fn(async () => undefined),
  })
  const window = { webContents, isDestroyed: () => false } as unknown as BrowserWindow
  return { window, webContents }
}

beforeEach(() => { notifications.created = []; notifications.supported = true })

describe("backup failure notifications", () => {
  it.each([
    { metadata: { name: "Contoso", domain: "contoso.onmicrosoft.com" }, label: "Contoso" },
    { metadata: { domain: "contoso.onmicrosoft.com" }, label: "contoso.onmicrosoft.com" },
    { metadata: { name: "  ", domain: " contoso.onmicrosoft.com " }, label: "contoso.onmicrosoft.com" },
    { metadata: {}, label: "this tenant" },
    { metadata: { name: "  ", domain: "  " }, label: "this tenant" },
    { metadata: { name: tenant.tenantId, domain: "contoso.onmicrosoft.com" }, label: "contoso.onmicrosoft.com" },
    { metadata: { name: tenant.tenantId, domain: tenant.tenantId }, label: "this tenant" },
  ])("uses $label instead of an ID for the tenant label", ({ metadata, label }) => {
    const profile = tenantProfileFixture(metadata)(tenant.tenantId)
    expect(profile.name).toBe(label)
    notifyBackupFailure({ tenantId: tenant.tenantId, ...metadata }, "Sign in to this tenant first.", "scheduled", () => null)
    notifyBackupFailure({ tenantId: tenant.tenantId, name: profile.name }, "Sign in to this tenant first.", "scheduled", () => null)
    for (const notification of notifications.created) {
      expect(notification.title).toBe(`Scheduled backup of ${label} failed`)
      expect(notification.title).not.toContain(tenant.tenantId)
      expect(notification.body).toBe("Sign in to this tenant first.")
      expect(notification.body).not.toContain(tenant.tenantId)
    }
  })

  it("preserves an ID already present in the reported error message", () => {
    const message = `Sign in to tenant ${tenant.tenantId} first.`
    notifyBackupFailure({ tenantId: tenant.tenantId }, message, "scheduled", () => null)
    expect(notifications.created[0]!.title).toBe("Scheduled backup of this tenant failed")
    expect(notifications.created[0]!.body).toBe(message)
  })

  it.each(["scheduled", "tray"] as const)("names the %s trigger and opens the affected schedule on click", (trigger) => {
    const { window, webContents } = windowFixture()
    const openWindow = vi.fn(() => navigateToBackupSchedule(window, `/portal/backup?tab=schedule&tenant=${tenant.tenantId}`))
    notifyBackupFailure(tenant, "Sign in to this tenant first.", trigger, openWindow)
    const notification = notifications.created[0]!
    expect(notification.title).toBe(`${trigger === "tray" ? "Tray" : "Scheduled"} backup of Contoso failed`)
    expect(notification.body).toBe("Sign in to this tenant first.")
    expect(notification.show).toHaveBeenCalledOnce()
    expect(openWindow).not.toHaveBeenCalled()
    notification.click()
    expect(openWindow).toHaveBeenCalledExactlyOnceWith(tenant.tenantId, undefined)
    expect(notification.toastXml).toBeUndefined()
    expect(webContents.executeJavaScript).toHaveBeenCalledWith(routeScript)
  })

  it("waits for a recreated window to finish loading before navigating", () => {
    const { window, webContents } = windowFixture(true)
    navigateToBackupSchedule(window, `/portal/backup?tab=schedule&tenant=${tenant.tenantId}`)
    expect(webContents.executeJavaScript).not.toHaveBeenCalled()
    webContents.emit("did-finish-load")
    expect(webContents.executeJavaScript).toHaveBeenCalledWith(routeScript)
    webContents.emit("did-finish-load")
    expect(webContents.executeJavaScript).toHaveBeenCalledOnce()
  })

  it("ignores a window closed while loading", () => {
    const { window, webContents } = windowFixture(true)
    navigateToBackupSchedule(window, `/portal/backup?tab=schedule&tenant=${tenant.tenantId}`)
    window.isDestroyed = () => true
    webContents.emit("did-finish-load")
    expect(webContents.executeJavaScript).not.toHaveBeenCalled()
  })

  it("does not create a notification when the platform does not support it", () => {
    notifications.supported = false
    notifyBackupFailure(tenant, "Storage unavailable.", "scheduled", vi.fn())
    expect(notifications.created).toEqual([])
  })
})

describe("Windows backup toast activation", () => {
  const toastId = "22222222-2222-2222-2222-222222222222"
  const argument = backupToastArgument(tenant.tenantId, toastId)

  it("round-trips the schedule activation", () => {
    expect(parseBackupToastArgument(argument)).toEqual({ tenantId: tenant.tenantId, toastId })
  })

  it.each([
    `"${argument}"`,
    encodeURIComponent(argument),
    `"${encodeURIComponent(argument)}"`,
    encodeURIComponent(`"${argument}"`),
    argument.replace("&", "%26"),
  ])("accepts a wrapped activation %j", (value) => {
    expect(parseBackupToastArgument(value)).toEqual({ tenantId: tenant.tenantId, toastId })
  })

  it.each([
    "",
    argument.replace("v1", "v2"),
    argument.replace("open-schedule", "open-dashboard"),
    argument.replace(tenant.tenantId, "invalid"),
    argument.replace(toastId, "invalid"),
    argument + "&extra=1",
    argument + "&id=" + toastId,
    argument + "\n",
    encodeURIComponent(argument + "&extra=1"),
    encodeURIComponent(encodeURIComponent(argument)),
    `""${argument}""`,
    argument + "%ZZ",
  ])("rejects invalid activation %j", (value) => {
    expect(parseBackupToastArgument(value)).toBeUndefined()
  })

  it("accepts a forwarded schedule activation", () => {
    expect(parseForwardedBackupToast({ backupToastArgument: argument })).toEqual({ tenantId: tenant.tenantId, toastId })
  })

  it("rejects malformed or oversized forwarded activations", () => {
    const invalid = [
      undefined, null, argument, [argument], {}, { backupToastArgument: 1 },
      Object.create({ backupToastArgument: argument }),
      Object.assign([], { backupToastArgument: argument }),
      { backupToastArgument: argument.replace("open-schedule", "open-dashboard") },
      { backupToastArgument: argument.replace(toastId, "invalid") },
      { backupToastArgument: argument + "x".repeat(4096) },
    ]
    for (const data of invalid) expect(parseForwardedBackupToast(data)).toBeUndefined()
  })

  it("escapes the title, body and launch argument", () => {
    expect(backupToastXml(`Title <>&"'`, `Body <>&"'`, argument)).toBe(
      `<toast launch="${argument.replace("&", "&amp;")}"><visual><binding template="ToastGeneric">` +
      "<text>Title &lt;&gt;&amp;&quot;&apos;</text><text>Body &lt;&gt;&amp;&quot;&apos;</text></binding></visual></toast>",
    )
  })

  const registrationSource = index.slice(index.indexOf("const workerMode ="), index.indexOf("// Route code"))
  const secondInstanceSource = index.slice(index.indexOf('app.on("second-instance"'), index.indexOf('app.on("before-quit", () => {\n  quitting'))
  const startupSource = index.slice(index.indexOf("if (shouldStart) void app.whenReady()"))

  it("starts a managed worker without desktop registration, lock or bootstrap", () => {
    const launchWorker = vi.fn(() => new Promise(() => {}))
    const app = { requestSingleInstanceLock: vi.fn(), exit: vi.fn() }
    const dependencies = { app, process: { platform: "win32", argv: ["TenuVault.exe", "--managed-worker", tenant.tenantId, "a".repeat(32)] },
      __TV_LAB_BUILD__: false, launchWorker, failWorker: vi.fn(), LICENSE_PUBLIC_KEYS: [] }
    new Function(...Object.keys(dependencies), transformSync(registrationSource + startupSource, { loader: "ts" }).code)(...Object.values(dependencies))
    expect(launchWorker).toHaveBeenCalledOnce()
    expect(app.requestSingleInstanceLock).not.toHaveBeenCalled()
    expect(app.exit).not.toHaveBeenCalled()
  })

  function activationFixture(connected: boolean, interactiveReady: boolean, earlyClick?: string, launchArg?: string, ownsLock = true) {
    const { window, webContents } = windowFixture()
    let activate!: (details: { type: string; arguments: string }) => void
    const app = Object.assign(new EventEmitter(), {
      isPackaged: true, setAppUserModelId: vi.fn(), setToastActivatorCLSID: vi.fn(),
      requestSingleInstanceLock: vi.fn((_data?: unknown) => ownsLock),
      exit: vi.fn(),
      getPath: () => "logs",
    })
    const log = vi.fn()
    const dependencies = {
      app,
      process: { platform: "win32", argv: launchArg ? ["TenuVault", launchArg] : ["TenuVault"] },
      __TV_LAB_BUILD__: false,
      connectedTenantIds: () => connected ? [tenant.tenantId] : [],
      isGuid,
      instanceAction,
      isToastEmbeddingLaunch,
      backupToastArgument,
      parseBackupToastArgument,
      parseBackupToastArgv,
      parseForwardedBackupToast,
      scheduledRunLog: () => log,
      Notification: { handleActivation: (callback: typeof activate) => { activate = callback } },
      navigateToBackupSchedule,
      createWindow: vi.fn(),
    }
    const activationSource = index.slice(index.indexOf("  const openedBackupToasts"), index.indexOf("  const notifyFailure ="))
    const windowSource = index.slice(index.indexOf("function showWindow()"), index.indexOf("/**\n * After a sign-in"))
    const source = `
      let pendingBackupSchedule, openRequested, startInteractive
      let interactiveReady = initiallyReady
      const mainWindow = initiallyReady ? runningWindow : null
      ${registrationSource}
      deliverEarlyClick()
      ${activationSource}
      ${windowSource}
      ${secondInstanceSource}
      return { openBackupSchedule, finishStartup: () => { interactiveReady = true; if (openRequested) showWindow() } }
    `
    Object.assign(window, { show: vi.fn(), focus: vi.fn(), isMinimized: () => false })
    const { openBackupSchedule, finishStartup } = new Function(
      ...Object.keys(dependencies), "initiallyReady", "runningWindow", "deliverEarlyClick", transformSync(source, { loader: "ts" }).code,
    )(...Object.values(dependencies), interactiveReady, window, () => {
      if (earlyClick !== undefined) activate({ type: "click", arguments: earlyClick })
    }) as {
      openBackupSchedule: (tenantId: string, toastId?: string) => void
      finishStartup: () => void
    }
    return { app, activate, openBackupSchedule, finishStartup, createWindow: dependencies.createWindow, webContents, log }
  }

  it("gives a cold-start window the schedule as its initial route", () => {
    const { finishStartup, createWindow } = activationFixture(true, false, argument)
    expect(createWindow).not.toHaveBeenCalled()
    finishStartup()
    expect(createWindow).toHaveBeenCalledExactlyOnceWith(`/portal/backup?tab=schedule&tenant=${tenant.tenantId}`)
  })

  it("routes a forwarded click in the running primary", () => {
    const { app, webContents } = activationFixture(true, true)
    app.emit("second-instance", {}, ["TenuVault", "-Embedding"], "", { backupToastArgument: argument })
    expect(webContents.executeJavaScript).toHaveBeenCalledExactlyOnceWith(routeScript)
  })

  it("uses the schedule as the initial route on a protocol launch", () => {
    const { app, finishStartup, createWindow, log } = activationFixture(true, false, undefined, argument)
    expect(app.requestSingleInstanceLock).toHaveBeenCalledExactlyOnceWith({ backupToastArgument: argument })
    expect(log).toHaveBeenCalledWith("protocol-launch")
    finishStartup()
    expect(createWindow).toHaveBeenCalledExactlyOnceWith(`/portal/backup?tab=schedule&tenant=${tenant.tenantId}`)
  })

  it("routes the protocol launch data to the existing window", () => {
    const secondary = activationFixture(true, false, undefined, argument, false)
    expect(secondary.app.exit).toHaveBeenCalledExactlyOnceWith(0)
    secondary.finishStartup()
    expect(secondary.createWindow).not.toHaveBeenCalled()
    const { app, log, webContents } = activationFixture(true, true)
    app.emit("second-instance", {}, ["TenuVault"], "", secondary.app.requestSingleInstanceLock.mock.calls[0]?.[0])
    expect(log).toHaveBeenCalledWith("protocol-activation-received")
    expect(webContents.executeJavaScript).toHaveBeenCalledExactlyOnceWith(routeScript)
  })

  it("ignores an executable name or launch argument that cannot be a schedule link", () => {
    const invalid = argument.replace("open-schedule", "open-dashboard")
    expect(parseBackupToastArgv([argument, "--flag", invalid])).toBeUndefined()
    const { app, finishStartup, createWindow } = activationFixture(true, false, undefined, invalid)
    finishStartup()
    expect(app.requestSingleInstanceLock).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(createWindow).not.toHaveBeenCalled()
  })

  it("uses Windows protocol activation for the toast body when the protocol is registered", () => {
    notifyBackupFailure(tenant, "Storage unavailable.", "scheduled", vi.fn(), undefined, true, true)
    const xml = notifications.created[0]?.toastXml
    expect(xml).toContain('<toast activationType="protocol" launch="tenuvault:')
    const launch = xml?.match(/launch="([^"]+)"/)?.[1]?.replace("&amp;", "&")
    expect(parseBackupToastArgument(launch)?.tenantId).toBe(tenant.tenantId)
  })

  function embeddingFixture(ownsLock: boolean) {
    let ready!: () => void
    const whenReady = new Promise<void>(resolve => { ready = resolve })
    const app = {
      isPackaged: true, setAppUserModelId: vi.fn(), setToastActivatorCLSID: vi.fn(),
      requestSingleInstanceLock: vi.fn(() => ownsLock), whenReady: () => whenReady, exit: vi.fn(), getPath: () => "logs",
      setAsDefaultProtocolClient: vi.fn(() => true),
    }
    let activate!: (details: { type: string; arguments: string }) => void
    const bootstrap = vi.fn()
    const isSupported = vi.fn(() => true)
    const dependencies = {
      app, process: { platform: "win32", argv: ["TenuVault", "-Embedding"] }, __TV_LAB_BUILD__: false,
      Notification: { isSupported, handleActivation: (callback: typeof activate) => { activate = callback } },
      BACKUP_TOAST_PROTOCOL, backupToastArgument, parseBackupToastArgument, parseBackupToastArgv,
      instanceAction, isToastEmbeddingLaunch, bootstrap, scheduledRunLog: () => vi.fn(),
    }
    const setActivationHandler = new Function(...Object.keys(dependencies), transformSync(
      registrationSource + startupSource + "\nreturn handler => { handleToastActivation = handler }",
      { loader: "ts" },
    ).code)(
      ...Object.values(dependencies),
    ) as (handler: (activation: ReturnType<typeof parseBackupToastArgument>) => void) => void
    return { ready, click: (value = argument) => activate({ type: "click", arguments: value }), app, bootstrap, isSupported, setActivationHandler }
  }

  it.each([true, false])("forwards the embedding click received before readiness (%s)", async (early) => {
    const { ready, click, app, bootstrap, isSupported } = embeddingFixture(false)
    if (early) click()
    expect(app.requestSingleInstanceLock).not.toHaveBeenCalled()
    expect(isSupported).not.toHaveBeenCalled()
    ready()
    await Promise.resolve()
    expect(isSupported).toHaveBeenCalledOnce()
    if (!early) {
      expect(app.requestSingleInstanceLock).not.toHaveBeenCalled()
      click("")
      await Promise.resolve()
      expect(app.requestSingleInstanceLock).not.toHaveBeenCalled()
      click(encodeURIComponent(argument))
    }
    await vi.waitFor(() => expect(app.exit).toHaveBeenCalledExactlyOnceWith(0))
    expect(app.requestSingleInstanceLock).toHaveBeenCalledExactlyOnceWith({ backupToastArgument: argument })
    expect(app.setAsDefaultProtocolClient).not.toHaveBeenCalled()
    expect(bootstrap).not.toHaveBeenCalled()
  })

  it("starts the primary after timeout and routes a late activation", async () => {
    vi.useFakeTimers()
    try {
      const { ready, app, bootstrap, click, setActivationHandler } = embeddingFixture(true)
      const handleActivation = vi.fn()
      bootstrap.mockImplementation(() => setActivationHandler(handleActivation))
      ready()
      await vi.advanceTimersByTimeAsync(4999)
      expect(app.requestSingleInstanceLock).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(app.requestSingleInstanceLock).toHaveBeenCalledExactlyOnceWith(undefined)
      expect(bootstrap).toHaveBeenCalledOnce()
      expect(app.setAsDefaultProtocolClient).toHaveBeenCalledExactlyOnceWith("tenuvault")
      click()
      expect(handleActivation).toHaveBeenCalledExactlyOnceWith({ tenantId: tenant.tenantId, toastId })
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([true, false])("navigates once with both delivery paths (COM first: %s)", (comFirst) => {
    const { activate, openBackupSchedule, webContents } = activationFixture(true, true)
    const comClick = () => activate({ type: "click", arguments: argument })
    notifyBackupFailure(tenant, "Storage unavailable.", "scheduled", openBackupSchedule, undefined, true)
    const notification = notifications.created[0]!
    const launch = notification.toastXml?.match(/launch="([^"]+)"/)?.[1]?.replace("&amp;", "&")
    expect(parseBackupToastArgument(launch ?? "")?.tenantId).toBe(tenant.tenantId)
    const matchingComClick = () => activate({ type: "click", arguments: launch! })
    if (comFirst) matchingComClick()
    notification.click()
    if (!comFirst) matchingComClick()
    expect(webContents.executeJavaScript).toHaveBeenCalledExactlyOnceWith(routeScript)
    comClick()
    expect(webContents.executeJavaScript).toHaveBeenCalledTimes(2)
  })

  it.each([
    { connected: false, value: argument },
    { connected: true, value: "" },
  ])("opens the default route with connected=$connected and argument $value", ({ connected, value }) => {
    const { activate, finishStartup, createWindow } = activationFixture(connected, false)
    activate({ type: "click", arguments: value })
    finishStartup()
    expect(createWindow).toHaveBeenCalledExactlyOnceWith(undefined)
  })
})

describe("unattended backup notifications", () => {
  it.each(["scheduled", "tray"] as const)("records cancellation without a failure notification when the user joins a %s job", async trigger => {
    const getToken = vi.fn(() => new Promise<string>(() => {}))
    const { run, start, engine, dispatch } = unattendedFixture(getToken)
    const automatic = run(tenant.tenantId, trigger)
    await vi.waitFor(() => expect(getToken).toHaveBeenCalled())
    const joined = engine.start({ tenantId: tenant.tenantId, clientId: "app", storageAccountName: localStorageAccountName(tenant.tenantId), trigger: "manual" })
    expect(joined).toBe(start.mock.results[0]!.value)
    engine.cancel(joined.id)
    expect(await automatic).toEqual({ status: "Cancelled", message: "Backup cancelled by you. This run is never offered as a complete backup." })
    expect(joined.status).toBe("Cancelled")
    expect(notifications.created).toEqual([])
    expect(dispatch).toHaveBeenCalledOnce()
    expect(dispatch.mock.calls[0]![0]).toMatchObject({ eventType: "BACKUP_CANCELLED", result: "PARTIAL", severity: "INFO" })
  })

  it("runs a scheduled backup of its own when the manual backup it joined is cancelled", async () => {
    const getToken = vi.fn().mockReturnValueOnce(new Promise<string>(() => {})).mockRejectedValue(new Error("Sign in to this tenant first."))
    const { run, start, engine } = unattendedFixture(getToken)
    const manual = engine.start({ tenantId: tenant.tenantId, clientId: "app", storageAccountName: localStorageAccountName(tenant.tenantId), trigger: "manual" })
    await vi.waitFor(() => expect(getToken).toHaveBeenCalled())
    const scheduled = run(tenant.tenantId, "scheduled")
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2))
    expect(start.mock.results[1]!.value).toBe(manual)
    engine.cancel(manual.id)
    // The slot's own backup ran and failed, so the scheduler retries it instead of recording a cancellation.
    expect(await scheduled).toEqual({ status: "Failed", message: "Sign in to this tenant first." })
    expect(start).toHaveBeenCalledTimes(3)
    expect(start.mock.results[2]!.value).not.toBe(manual)
  })

  it.each([["tray", "scheduled"], ["scheduled", "tray"]] as const)("notifies once for the originating %s job when %s joins it", async (original, joining) => {
    let rejectToken!: (reason: Error) => void
    const token = new Promise<string>((_resolve, reject) => { rejectToken = reject })
    const getToken = vi.fn(() => token)
    const { run, start } = unattendedFixture(getToken)
    const first = run(tenant.tenantId, original)
    await vi.waitFor(() => expect(getToken).toHaveBeenCalled())
    const second = run(tenant.tenantId, joining)
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2))
    expect(start.mock.results[1]!.value).toBe(start.mock.results[0]!.value)
    rejectToken(new Error("Sign in to this tenant first."))
    expect(await Promise.all([first, second])).toEqual([
      { status: "Failed", message: "Sign in to this tenant first." },
      { status: "Failed", message: "Sign in to this tenant first." },
    ])
    expect(notifications.created.map((notification) => notification.title)).toEqual([
      `${original === "tray" ? "Tray" : "Scheduled"} backup of Contoso failed`,
    ])
  })

  it("notifies for each distinct sequential job for the same tenant", async () => {
    const { run, start } = unattendedFixture(async () => { throw new Error("Sign in to this tenant first.") })
    await run(tenant.tenantId, "tray")
    await run(tenant.tenantId, "scheduled")
    expect(start).toHaveBeenCalledTimes(2)
    expect(start.mock.results[1]!.value.id).not.toBe(start.mock.results[0]!.value.id)
    expect(notifications.created.map((notification) => notification.title)).toEqual([
      "Tray backup of Contoso failed",
      "Scheduled backup of Contoso failed",
    ])
  })

  it("reports a scheduled failure to reach Microsoft once per slot, across restarts", async () => {
    let failure: Error = new NetworkUnreachableError("login.microsoftonline.com could not be reached.")
    const store = memoryStore()
    let now = new Date(2026, 9, 14, 10)
    const dispatches: Array<ReturnType<typeof vi.fn>> = []
    // A new process gets a new runner and scheduler on the same stored schedules.
    const start = () => {
      const fixture = unattendedFixture(async () => { throw failure })
      dispatches.push(fixture.dispatch)
      return { ...fixture, scheduler: new BackupScheduler(store, (tenantId, afterFailure) => fixture.run(tenantId, "scheduled", afterFailure), () => undefined, () => now) }
    }
    const titles = () => notifications.created.map((notification) => notification.title)
    const audits = () => dispatches.reduce((count, dispatch) => count + dispatch.mock.calls.length, 0)
    const tickAt = async (process: ReturnType<typeof start>, day: number, minute: number) => {
      now = new Date(2026, 9, day, 2, minute)
      await process.scheduler.tick()
    }
    let process = start()
    process.scheduler.set({ tenantId: tenant.tenantId, enabled: true, frequency: "daily", time: "02:00" })
    await tickAt(process, 15, 0)
    await tickAt(process, 15, 15)
    expect(titles()).toEqual(["Scheduled backup of Contoso failed"])
    expect(audits()).toBe(2)
    expect(dispatches[0]!.mock.calls[0]![0]).toMatchObject({ eventType: "BACKUP_FAILED", result: "FAILURE" })
    process = start()
    await tickAt(process, 15, 30)
    expect(titles()).toHaveLength(1)
    expect(audits()).toBe(3)
    expect(process.scheduler.list()[0]).toMatchObject({ attempts: 0, lastStatus: "Failed" })
    // The next slot reports its first connection failure again.
    await tickAt(process, 16, 0)
    await tickAt(process, 16, 15)
    expect(titles()).toHaveLength(2)
    expect(audits()).toBe(5)
    // Counted failures, successes and tray backups are reported every time.
    const reached = failure
    failure = new Error("Sign in to this tenant first.")
    await tickAt(process, 16, 30)
    expect(titles()).toHaveLength(3)
    expect(audits()).toBe(6)
    failure = reached
    await process.run(tenant.tenantId, "tray")
    await process.run(tenant.tenantId, "tray")
    expect(titles().slice(3)).toEqual(["Tray backup of Contoso failed", "Tray backup of Contoso failed"])
    expect(audits()).toBe(8)
    expect(reportsResult(true, { status: "Failed", message: "Sign in to this tenant first." })).toBe(true)
    expect(reportsResult(true, { status: "Completed", message: "Done" })).toBe(true)
    expect(reportsResult(true, { status: "Failed", message: "Unreachable", unreachable: true })).toBe(false)
    expect(reportsResult(false, { status: "Failed", message: "Unreachable", unreachable: true })).toBe(true)
  })

  it("reports a connection failure after a restart during the first attempt of a slot that follows a failed slot", async () => {
    const failure = new NetworkUnreachableError("login.microsoftonline.com could not be reached.")
    let hang = false
    let hanging = 0
    const store = memoryStore()
    let now = new Date(2026, 9, 14, 10)
    const dispatches: Array<ReturnType<typeof vi.fn>> = []
    const start = () => {
      const fixture = unattendedFixture(() => hang ? (hanging++, new Promise<string>(() => {})) : Promise.reject(failure))
      dispatches.push(fixture.dispatch)
      return new BackupScheduler(store, (tenantId, afterFailure) => fixture.run(tenantId, "scheduled", afterFailure), () => undefined, () => now)
    }
    const audits = () => dispatches.reduce((count, dispatch) => count + dispatch.mock.calls.length, 0)
    let scheduler = start()
    scheduler.set({ tenantId: tenant.tenantId, enabled: true, frequency: "daily", time: "02:00" })
    now = new Date(2026, 9, 15, 2)
    await scheduler.tick()
    expect(notifications.created).toHaveLength(1)
    // The first attempt of the next slot never finishes: the process stops during it.
    hang = true
    now = new Date(2026, 9, 16, 2)
    void scheduler.tick()
    await vi.waitFor(() => expect(hanging).toBeGreaterThan(0))
    expect(scheduler.list()[0]).toMatchObject({ attempts: 1, attemptSlot: new Date(2026, 9, 16, 2).toISOString() })
    expect(scheduler.list()[0]!.lastStatus).toBeUndefined()
    expect(scheduler.list()[0]!.lastMessage).toBeUndefined()
    hang = false
    scheduler = start()
    now = new Date(2026, 9, 16, 2, 15)
    await scheduler.tick()
    expect(notifications.created).toHaveLength(2)
    expect(audits()).toBe(2)
    now = new Date(2026, 9, 16, 2, 30)
    await scheduler.tick()
    expect(notifications.created).toHaveLength(2)
    expect(audits()).toBe(3)
    // The attempt that never finished still counts toward today's budget.
    expect(scheduler.list()[0]).toMatchObject({ attempts: 1, lastStatus: "Failed", attemptSlot: new Date(2026, 9, 16, 2).toISOString() })
  })
})

describe("failure notification in another language", () => {
  it("keeps the tenant name and does not translate parts of an unknown error", async () => {
    notifications.created.length = 0
    await setMainLanguage("de")
    try {
      notifyBackupFailure({ ...tenant, name: "App categories" }, "The credentials returned by Azure are invalid", "scheduled", () => undefined)
      notifyBackupFailure({ tenantId: tenant.tenantId }, "Open TenuVault for details.", "tray", () => undefined)
    } finally {
      await setMainLanguage("en")
    }
    const [named, unnamed] = notifications.created
    expect(named).toMatchObject({ title: "Geplante Sicherung von App categories fehlgeschlagen", body: "The credentials returned by Azure are invalid" })
    expect(unnamed!.title).toContain("dieses Mandanten")
    expect(unnamed!.body).not.toContain("Open TenuVault")
  })
})

it("records and notifies a service refusal once per scheduled slot across restarts", async () => {
  const store = memoryStore()
  const token = vi.fn(async () => "unused")
  const deny = async () => { throw new Error("Access denied") }
  const slot = new Date(Date.now() - 120000).toISOString()
  const run = (slot: string, retry: boolean) => unattendedFixture(token, deny, new FailedAttemptLog(store)).run(tenant.tenantId, "scheduled", retry, slot)
  expect(await run(slot, false)).toMatchObject({ status: "Failed", message: "Access denied" })
  await run(slot, true)
  expect(new FailedAttemptLog(store).list(tenant.tenantId)).toHaveLength(1)
  expect(notifications.created).toHaveLength(1)
  await run(new Date().toISOString(), false)
  expect(new FailedAttemptLog(store).list(tenant.tenantId)).toHaveLength(2)
  expect(notifications.created).toHaveLength(2)
  expect(token).not.toHaveBeenCalled()
})

it("checks for a join while a due slot waits for entitlement", async () => {
  const fixture = unattendedFixture(async () => { throw new Error("unexpected token") })
  fixture.follower.mockReturnValueOnce(false).mockReturnValue(true)
  const result = await fixture.run(tenant.tenantId, "scheduled")
  expect(fixture.start).not.toHaveBeenCalled()
  expect(result.message).toContain("Another profile")
})

it("does not restart a cancelled manual job as a scheduled follower", async () => {
  const { run, start, engine, follower } = unattendedFixture(() => new Promise<string>(() => {}))
  const manual = engine.start({ tenantId: tenant.tenantId, clientId: "app", storageAccountName: localStorageAccountName(tenant.tenantId), trigger: "manual" })
  const scheduled = run(tenant.tenantId, "scheduled")
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2))
  follower.mockReturnValue(true)
  engine.cancel(manual.id)
  expect((await scheduled).status).toBe("Cancelled")
  expect(start).toHaveBeenCalledTimes(2)
})

it.each(["damaged", "replaced", undefined])("reports blocked sync schedules once per slot (%s)", async problem => {
  const slot = new Date().toISOString()
  const fixture = unattendedFixture(async () => "unused")
  fixture.follower.mockReturnValue(true)
  fixture.localStatus.mockReturnValue({ problem })
  const before = notifications.created.length
  for (const retry of [false, true]) {
    const result = await fixture.run(tenant.tenantId, "scheduled", retry, slot)
    expect(result.message).toContain(problem === "damaged" ? "damaged" : problem === "replaced" ? "took over" : "Another profile")
  }
  expect(fixture.start).not.toHaveBeenCalled()
  expect(fixture.attempts.list(tenant.tenantId)).toHaveLength(problem ? 1 : 0)
  expect(notifications.created.length - before).toBe(problem ? 1 : 0)
})
