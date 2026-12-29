import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Tenant } from "../../src/portal/contexts/TenantContext"
import type { NotificationRule, NotificationsStatus, PublicChannel, WatcherDeployView } from "../../src/renderer/features/notifications/api"
import { testEvent } from "../../src/shared/notifications/envelope"
import { optionalPermissionStatus, type OptionalPermissionId } from "../../src/shared/services/optional-permissions"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const access = vi.hoisted(() => ({ denied: false }))
vi.mock("../../src/renderer/lib/tenant-access", () => ({
  useTenantAccess: () => ({ reason: () => access.denied ? "Access denied" : undefined }),
}))
const opened = vi.hoisted(() => [] as string[])
const permissionState = vi.hoisted(() => ({ scopes: null as string[] | null }))
const state = vi.hoisted(() => ({ status: null as unknown as NotificationsStatus, watchUpdates: [] as unknown[], pushes: [] as unknown[], added: [] as unknown[], channelsAdded: [] as unknown[], tested: [] as unknown[], updatedRules: [] as unknown[], updatedChannels: [] as unknown[], deployStarts: [] as unknown[], afterTest: null as null | (() => void), pushFails: false, delivery: null as unknown, deliveryReads: 0 }))

vi.mock("../../src/renderer/features/notifications/api", async (original) => ({
  ...(await original<typeof import("../../src/renderer/features/notifications/api")>()),
  notificationsApi: {
    status: async () => state.status,
    updateAuditWatch: async (_tenant: unknown, body: unknown) => { state.watchUpdates.push(body); return { auditWatch: null } },
    listAuditCategories: async () => ({ categories: ["Compliance"], source: "known" }),
    listAlertSuggestions: async () => ({ policies: [], settings: [], backup: null, error: null }),
    pushWatcherAlerts: async (_tenant: unknown, body: unknown = {}) => { state.pushes.push(body); if (state.pushFails && (body as { write?: boolean }).write !== false) throw new Error("storage refused the write"); return { watcherAlerts: state.status.watcherAlerts, skipped: [], uncovered: [] } },
    getDelivery: async () => { state.deliveryReads++; return state.delivery },
    getCardLayout: async () => ({ layout: null }),
    exportWatcherAlerts: async () => ({ document: { schema: "tenuvault.watcher-alerts/v1", alerts: [{ id: "r" }] }, json: "{}", skipped: [], uncovered: [] }),
    addRule: async (_tenant: unknown, body: unknown) => { state.added.push(body); return { rule: { ...(body as object), id: `rule-${state.added.length}` } } },
    updateRule: async (_tenant: unknown, ruleId: string, body: unknown) => { state.updatedRules.push({ ruleId, body }); return { rule: body } },
    updateChannel: async (_tenant: unknown, channelId: string, body: unknown) => { state.updatedChannels.push({ channelId, body }); return { channel: null } },
    addChannel: async (_tenant: unknown, body: { kind: string }) => { state.channelsAdded.push(body); return { channel: { id: "new-channel", kind: body.kind, title: "This computer", enabled: true, urlHost: null, headerName: null, hasSecret: false, signRequests: false, recipients: [], lastDelivery: null } } },
    testChannel: async (_tenant: unknown, channelId: string) => { state.tested.push(channelId); state.afterTest?.(); return { delivery: { ok: true, at: "2026-11-06T09:00:00Z", attempts: 1, status: 200, error: null, test: true }, channel: null } },
    watcherPreflight: async (_tenant: unknown, body: Record<string, unknown>) => ({
      plan: { subscriptionId: "22222222-2222-4222-8222-222222222222", resourceGroupName: "rg-tenuvault-backups", automationAccountName: "aa-tenuvault-notifications", storageAccountName: "tvbkp1234567890ab", location: "westeurope", alertEmail: body.alertEmail ?? "", noFailureAlert: false, destinationKinds: ["teams"], needsConditionalAccess: true, createIfMissing: true },
      planHash: "plan-hash",
      findings: [],
      capabilities: { canRead: true, canDeploy: true, canAssignRoles: true, canStartJobs: true, canWriteAlertsFile: true },
      existing: { found: true, automationAccountName: "aa-tenuvault-notifications", resourceGroupName: "rg-tenuvault-backups", location: "westeurope", principalId: "33333333-3333-4333-8333-333333333333", identityTenantMatches: true, runbookPublished: true, scheduleLinked: true, failureAlert: true, watchConditionalAccess: true, heartbeatRunAt: null },
      graphRoles: ["DeviceManagementApps.Read.All", "AuditLog.Read.All"],
      graphRoleStatus: "unknown",
      missingGraphRoles: ["DeviceManagementApps.Read.All", "AuditLog.Read.All"],
      alertsHash: "hash",
    }),
    watcherDeployStart: async (_tenant: unknown, body: unknown) => {
      state.deployStarts.push(body)
      return { job: {
        id: "deploy-1", mode: "adopt", state: "blocked",
        plan: { subscriptionId: "22222222-2222-4222-8222-222222222222", resourceGroupName: "rg-tenuvault-backups", automationAccountName: "aa-tenuvault-notifications", storageAccountName: "tvbkp1234567890ab", location: "westeurope", alertEmail: "ops@contoso.test", noFailureAlert: false, destinationKinds: ["teams"], needsConditionalAccess: true, createIfMissing: true },
        planHash: "plan-hash", ack: { destinationConfirmed: true, copyDestinationKinds: [], grantRoles: false, rolesConfirmed: true }, findings: [], capabilities: { canRead: true, canDeploy: true, canAssignRoles: true, canStartJobs: true, canWriteAlertsFile: true },
        existing: { found: true, automationAccountName: "aa-tenuvault-notifications", resourceGroupName: "rg-tenuvault-backups", location: "westeurope", principalId: "33333333-3333-4333-8333-333333333333", identityTenantMatches: true, runbookPublished: true, scheduleLinked: true, failureAlert: true, watchConditionalAccess: true, heartbeatRunAt: null },
        steps: [{ id: "discover", label: "Check Azure", status: "done", detail: null, error: null }, { id: "graph-roles", label: "Microsoft Graph roles", status: "blocked", detail: null, error: "needs admin" }],
        graphRoles: ["DeviceManagementApps.Read.All"], graphRoleStatus: "unknown", principalId: "33333333-3333-4333-8333-333333333333", grantSnippet: "Connect-MgGraph", blockedReason: "needs-admin", error: "A Global Administrator still has to assign the roles.", alertsHash: null, automationJobId: null, createdAt: "2026-11-06T09:00:00Z", updatedAt: "2026-11-06T09:00:00Z",
      } }
    },
    getWatcherDeploy: async () => ({ job: null }),
    watcherDeployResume: async () => { throw new Error("not used") },
    watcherDeployConfirm: async () => { throw new Error("not used") },
    revokeWatcherDeploy: async () => { throw new Error("not used") },
  },
}))
vi.mock("../../src/portal/contexts/TenantContext", () => ({ useTenants: () => [] }))
const notify = vi.hoisted(() => vi.fn())
vi.mock("../../src/renderer/lib/toast", () => ({ toast: notify }))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: { auth: { packConsentPlan: async () => ({ packs: [] }) }, license: { open: vi.fn() }, app: { openExternal: async (url: string) => { opened.push(url) } } } }))
vi.mock("../../src/renderer/features/notifications/optional-permissions", async (original) => ({
  ...(await original<typeof import("../../src/renderer/features/notifications/optional-permissions")>()),
  useOptionalPermission: (_tenant: Tenant, id: OptionalPermissionId) => permissionState.scopes
    ? optionalPermissionStatus({ kind: "delegated", permissions: new Set(permissionState.scopes) }).find((entry) => entry.id === id)
    : null,
}))

import { AlertsTab, ChannelsTab, DeliveriesTab, WatchingTab } from "../../src/renderer/features/notifications/NotificationsPanel"
import type { WatcherSetupWebhook } from "../../src/shared/notifications/setup"
import { WatcherDeployProgress } from "../../src/renderer/features/notifications/WatcherDeployProgress"
import { HUBS } from "../../src/renderer/features/hubs"

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.innerHTML = ""
  permissionState.scopes = null
  access.denied = false
})

const empty: NotificationsStatus = { channels: [], rules: [], auditWatch: null, deliveries: [], licensed: true, runtimeNote: "Runs while TenuVault runs." }
const teams: PublicChannel = { id: "c1", kind: "teams", title: "IT Ops", enabled: true, urlHost: "contoso.webhook.office.com", headerName: null, hasSecret: false, signRequests: false, recipients: [], lastDelivery: null }
const tenant = { id: 1, name: "Contoso", credentials: { tenantId: "tenant" } } as unknown as Tenant

async function render(component: typeof AlertsTab, allowed: boolean, url = "/portal/alerts", forTenant: Tenant = tenant): Promise<HTMLElement> {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  act(() => root.render(createElement(MemoryRouter, { initialEntries: [url] }, createElement(QueryClientProvider, { client }, createElement(component, { tenant: forTenant, plan: allowed ? "pro" : "community", allowed })))))
  for (let attempt = 0; attempt < 20 && container.textContent?.includes("Loading"); attempt++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  return container
}

describe("the Alerts page", () => {
  it("is a hub with alerts, channels, change watching and deliveries, all on the notifications plan", () => {
    const hub = HUBS.find((entry) => entry.id === "alerts")!
    expect(hub.tabs.map((tab) => tab.id)).toEqual(["alerts", "channels", "watching", "deliveries"])
    expect(new Set(hub.tabs.map((tab) => tab.feature))).toEqual(new Set(["notifications"]))
  })

  it("lets a first alert start without a channel: the dialog adds one", async () => {
    state.status = empty
    const container = await render(AlertsTab, true)
    expect(container.textContent).toContain("Runs while TenuVault runs.")
    expect(container.textContent).toContain("Set up alerts in about a minute")
    const add = [...container.querySelectorAll("button")].find((button) => button.textContent === "Add alert")!
    expect(add.disabled).toBe(false)
    act(() => add.click())
    expect([...document.body.querySelectorAll('[role="dialog"] button')].some((button) => button.textContent === "Add a channel")).toBe(true)
  })

  it("sets alerts up from the wizard in one run: destination, recommended alerts, watching and a test", async () => {
    state.status = empty
    state.channelsAdded = []
    state.added = []
    state.watchUpdates = []
    state.tested = []
    const container = await render(AlertsTab, true)
    const open = [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Set up alerts"))!
    act(() => open.click())
    const dialogButton = (label: string) => [...document.body.querySelectorAll('[role="dialog"] button')].find((button) => button.textContent === label) as HTMLButtonElement
    const actorToggle = [...document.body.querySelectorAll('[role="dialog"] label')]
      .find((label) => label.textContent?.includes("Include who made each change"))!.querySelector("input")!
    expect(actorToggle.checked).toBe(true)
    act(() => actorToggle.click())
    // Step 1 defaults to This computer, step 2 to the recommended set, step 3 to this computer only.
    act(() => dialogButton("Continue").click())
    expect(document.body.querySelector('[role="dialog"]')!.textContent).toContain("Backup and restore problems")
    act(() => dialogButton("Continue").click())
    act(() => dialogButton("Continue").click())
    expect(document.body.querySelector('[role="dialog"]')!.textContent).toContain("Turning alerts on will")
    await act(async () => { dialogButton("Turn on alerts").click() })
    for (let attempt = 0; attempt < 20 && !document.body.textContent?.includes("Alerts are on"); attempt++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(state.channelsAdded).toEqual([{ kind: "local", includeActor: false }])
    expect((state.added as NotificationRule[]).flatMap((rule) => rule.eventTypes)).toEqual([
      "backup.failed", "backup.warning", "backup.missed", "restore.failed", "restore.partial",
      "intune.change", "entra.change", "entra.change", "credential.expiring",
    ])
    expect(state.watchUpdates).toEqual([{ enabled: true, conditionalAccessEnabled: true, intervalMinutes: 15 }])
    expect(state.tested).toEqual(["new-channel"])
    expect(document.body.querySelector('[role="dialog"]')!.textContent).toContain("Test delivered")
  })

  const walkWizard = async (container: HTMLElement, openLabel = "Set up alerts") => {
    const open = [...container.querySelectorAll("button")].find((button) => button.textContent?.includes(openLabel))!
    act(() => open.click())
    const dialogButton = (label: string) => [...document.body.querySelectorAll('[role="dialog"] button')].find((button) => button.textContent === label) as HTMLButtonElement
    return dialogButton
  }

  it("keeps the wizard open when its own run completes the setup and refreshes the page", async () => {
    state.status = empty
    state.added = []
    const local: PublicChannel = { id: "new-channel", kind: "local", title: "This computer", enabled: true, urlHost: null, headerName: null, hasSecret: false, signRequests: false, recipients: [], lastDelivery: null }
    const rule: NotificationRule = { id: "r1", title: "Backup and restore problems", enabled: true, eventTypes: ["backup.failed"], minSeverity: "info", channelIds: ["new-channel"], mode: "immediate", conditions: null, delivery: "digest" }
    state.afterTest = () => { state.status = { ...empty, channels: [local], rules: [rule] } }
    try {
      const container = await render(AlertsTab, true)
      const dialogButton = await walkWizard(container)
      act(() => dialogButton("Continue").click())
      act(() => dialogButton("Continue").click())
      act(() => dialogButton("Continue").click())
      await act(async () => { dialogButton("Turn on alerts").click() })
      for (let attempt = 0; attempt < 20; attempt++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
      expect(document.body.querySelector('[role="dialog"]')!.textContent).toContain("Alerts are on")
    } finally {
      state.afterTest = null
    }
  })

  it("repairs a disabled destination and a disabled alert instead of calling them set up", async () => {
    const offLocal: PublicChannel = { id: "c9", kind: "local", includeActor: false, title: "This computer", enabled: false, urlHost: null, headerName: null, hasSecret: false, signRequests: false, recipients: [], lastDelivery: null }
    const offRule: NotificationRule = { id: "r9", title: "Backup and restore problems", enabled: false, eventTypes: ["backup.failed"], minSeverity: "info", channelIds: [], mode: "immediate", conditions: null, delivery: "digest" }
    state.status = { ...empty, channels: [offLocal], rules: [offRule], signedIn: true }
    state.added = []
    state.updatedRules = []
    state.updatedChannels = []
    state.channelsAdded = []
    const container = await render(AlertsTab, true)
    const dialogButton = await walkWizard(container, "Finish setup")
    act(() => dialogButton("Continue").click())
    act(() => dialogButton("Continue").click())
    act(() => dialogButton("Continue").click())
    await act(async () => { dialogButton("Turn on alerts").click() })
    expect(state.channelsAdded).toEqual([])
    expect(state.updatedChannels).toEqual([{ channelId: "c9", body: { enabled: true, includeActor: false } }])
    expect(state.updatedRules).toEqual([{ ruleId: "r9", body: { enabled: true, channelIds: ["c9"] } }])
    expect((state.added as Array<{ title: string }>).map((rule) => rule.title)).toEqual(["Deletions and removed assignments", "Conditional Access changes", "Expiring credentials"])
  })

  it("shows no setup command for a webhook header the watcher refuses", async () => {
    const azureTenant = { id: 2, name: "Contoso", credentials: { tenantId: "11111111-1111-4111-8111-111111111111" }, resources: { storageAccountName: "tvbkp1234567890ab" } } as unknown as Tenant
    const webhook: PublicChannel = { ...teams, id: "hook", kind: "webhook", title: "Old webhook", headerName: "X-Api-Key", hasSecret: true, signRequests: false }
    const open = async (channel: PublicChannel) => {
      state.status = { ...empty, channels: [channel], signedIn: true }
      const dialogButton = await walkWizard(await render(AlertsTab, true, "/portal/alerts", azureTenant), "Finish setup")
      act(() => dialogButton("Continue").click())
      act(() => dialogButton("Continue").click())
      const dialogs = document.body.querySelectorAll('[role="dialog"]')
      const dialog = dialogs[dialogs.length - 1]!
      act(() => (dialog.querySelectorAll('input[name="setup-azure"]')[2] as HTMLInputElement).click())
      const shown = dialog.textContent!
      for (const root of roots.splice(0)) act(() => root.unmount())
      return shown
    }
    expect(await open(webhook)).toContain("-WebhookHeaderName 'X-Api-Key'")
    const refused = await open({ ...webhook, headerName: "X-TenuVault-Event-Id" })
    expect(refused).toContain("Give that header another name")
    expect(refused).not.toContain("New-TenuVaultNotificationWatcher.ps1")
  })

  it("never hands over from a pasted setup block: it only fills the verified Azure setup", async () => {
    const guid = "11111111-1111-4111-8111-111111111111"
    const azureTenant = { id: 2, name: "Contoso", credentials: { tenantId: guid }, resources: { storageAccountName: "tvbkp1234567890ab", subscriptionId: "22222222-2222-4222-8222-222222222222", resourceGroupName: "rg-tenuvault-backups", resourceGroupLocation: "westeurope" } } as unknown as Tenant
    state.status = { ...empty, channels: [teams], signedIn: true }
    state.added = []
    state.watchUpdates = []
    state.pushes = []
    state.deployStarts = []
    const container = await render(AlertsTab, true, "/portal/alerts", azureTenant)
    const dialogButton = await walkWizard(container, "Finish setup")
    act(() => dialogButton("Continue").click())
    act(() => dialogButton("Continue").click())
    const dialog = () => document.body.querySelector('[role="dialog"]')!
    const advancedRadio = [...dialog().querySelectorAll('input[name="setup-azure"]')][2] as HTMLInputElement
    act(() => advancedRadio.click())
    const paste = dialog().querySelector('textarea[aria-label="Watcher setup output"]') as HTMLTextAreaElement
    const block = ["--- TenuVault notification watcher setup (paste into TenuVault) ---", `tenantId=${guid}`, "storageAccount=tvbkp1234567890ab", "automationAccount=aa-tenuvault-notifications", "resourceGroup=rg-tenuvault-backups", "subscriptionId=22222222-2222-4222-8222-222222222222", "graphRolesGranted=true"].join("\n")
    act(() => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(paste), "value")!.set!.call(paste, block); paste.dispatchEvent(new Event("input", { bubbles: true })); paste.dispatchEvent(new Event("change", { bubbles: true })) })
    expect(dialog().textContent).toContain("A paste on its own never hands alerts over")
    const use = [...dialog().querySelectorAll("button")].find((button) => button.textContent === "Use these details and verify from TenuVault") as HTMLButtonElement
    await act(async () => { use.click() })
    for (let attempt = 0; attempt < 20 && !dialog().textContent?.includes("Found aa-tenuvault-notifications"); attempt++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    const failureEmail = dialog().querySelector('input[type="email"]') as HTMLInputElement
    act(() => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(failureEmail), "value")!.set!.call(failureEmail, "ops@contoso.test"); failureEmail.dispatchEvent(new Event("input", { bubbles: true })); failureEmail.dispatchEvent(new Event("change", { bubbles: true })) })
    await act(async () => { ([...dialog().querySelectorAll("button")].find((button) => button.textContent?.startsWith("Check Azure")) as HTMLButtonElement).click() })
    for (let attempt = 0; attempt < 20 && !dialog().textContent?.includes("Found aa-tenuvault-notifications"); attempt++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    const confirmLabel = [...dialog().querySelectorAll("label")].find((label) => label.textContent?.includes("If the watcher already exists"))!
    act(() => (confirmLabel.querySelector('input[type="checkbox"]') as HTMLInputElement).click())
    act(() => dialogButton("Continue").click())
    await act(async () => { dialogButton("Turn on alerts").click() })
    for (let attempt = 0; attempt < 20 && !dialog().textContent?.includes("Azure is finishing"); attempt++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(dialog().textContent).toContain("needs DeviceManagementApps.Read.All")
    expect(state.deployStarts).toHaveLength(1)
    expect((state.added as NotificationRule[]).flatMap((rule) => rule.eventTypes)).toEqual(expect.arrayContaining(["credential.expiring", "watcher.stale"]))
    // The paste and the mocked role boundary never flip ownership or push alerts from the renderer.
    expect((state.watchUpdates as Array<{ externalWatcher?: boolean }>).some((body) => body.externalWatcher !== undefined)).toBe(false)
    expect(state.pushes).toEqual([])
  })

  it("offers in-app Graph assignment only for missing roles and explains a changed plan", () => {
    const job = (overrides: Partial<WatcherDeployView> = {}): WatcherDeployView => ({
      id: "deploy-1", mode: "adopt", state: "blocked",
      plan: { subscriptionId: "22222222-2222-4222-8222-222222222222", resourceGroupName: "rg-tenuvault-backups", automationAccountName: "aa-tenuvault-notifications", storageAccountName: "tvbkp1234567890ab", location: "westeurope", alertEmail: "ops@contoso.test", noFailureAlert: false, destinationKinds: ["teams"], needsConditionalAccess: true, createIfMissing: true },
      planHash: "plan-hash", ack: { destinationConfirmed: true, copyDestinationKinds: [], grantRoles: false, rolesConfirmed: false }, findings: [], capabilities: { canRead: true, canDeploy: true, canAssignRoles: true, canStartJobs: true, canWriteAlertsFile: true },
      existing: { found: true, automationAccountName: "aa-tenuvault-notifications", resourceGroupName: "rg-tenuvault-backups", location: "westeurope", principalId: "33333333-3333-4333-8333-333333333333", identityTenantMatches: true, runbookPublished: true, scheduleLinked: true, failureAlert: true, watchConditionalAccess: true, heartbeatRunAt: null },
      steps: [], graphRoles: ["DeviceManagementApps.Read.All"], graphRoleStatus: "unknown", principalId: "33333333-3333-4333-8333-333333333333", grantSnippet: "Connect-MgGraph", blockedReason: "needs-admin", error: "A Global Administrator still has to assign the roles.", alertsHash: null, automationJobId: null, createdAt: "2026-11-06T09:00:00Z", updatedAt: "2026-11-06T09:00:00Z",
      ...overrides,
    })
    const renderDeploy = (deploy: WatcherDeployView, webhookChannel?: WatcherSetupWebhook) => {
      const container = document.createElement("div")
      document.body.appendChild(container)
      const root = createRoot(container)
      roots.push(root)
      act(() => root.render(createElement(WatcherDeployProgress, { tenant, job: deploy, webhook: webhookChannel, onJob: () => undefined, onChanged: () => undefined })))
      return container
    }

    const unknown = renderDeploy(job())
    expect([...unknown.querySelectorAll("button")].some((button) => button.textContent === "Assign them from this sign-in")).toBe(false)
    expect([...unknown.querySelectorAll("button")].some((button) => button.textContent === "Roles are assigned, check again")).toBe(true)

    const missing = renderDeploy(job({ graphRoleStatus: "missing" }))
    expect([...missing.querySelectorAll("button")].some((button) => button.textContent === "Assign them from this sign-in")).toBe(true)

    // The setup script owns the webhook, so nobody is told to edit variables the runbook may not read.
    const plan = job().plan
    const needsWebhook = job({ blockedReason: "needs-destination", plan: { ...plan, destinationKinds: ["webhook"] } })
    const webhook = renderDeploy(needsWebhook, { headerName: "X-Api-Key", format: "cef", hasSecret: true })
    // Every parameter of this channel, because the script replaces the webhook as a whole.
    expect(webhook.querySelector("pre")!.textContent).toBe("-WebhookUrl ([Net.NetworkCredential]::new('', (Read-Host 'Webhook URL' -AsSecureString)).Password) -WebhookSecret ([Net.NetworkCredential]::new('', (Read-Host 'Webhook secret' -AsSecureString)).Password) -WebhookFormat cef -WebhookHeaderName 'X-Api-Key'")
    expect(renderDeploy(needsWebhook, { hasSecret: true, signRequests: true }).querySelector("pre")!.textContent).toBe("-WebhookUrl ([Net.NetworkCredential]::new('', (Read-Host 'Webhook URL' -AsSecureString)).Password) -WebhookSecret ([Net.NetworkCredential]::new('', (Read-Host 'Webhook secret' -AsSecureString)).Password)")
    expect(renderDeploy(needsWebhook, { preset: "sumo", format: "flat-json", hasSecret: false }).querySelector("pre")!.textContent).toBe("-WebhookUrl ([Net.NetworkCredential]::new('', (Read-Host 'Webhook URL' -AsSecureString)).Password) -WebhookPreset sumo -WebhookFormat flat-json")
    expect(webhook.textContent).not.toMatch(/TenuVaultWebhook|on the Automation account then confirm/)
    const reserved = renderDeploy(needsWebhook, { headerName: "X-TenuVault-Event-Id", hasSecret: true })
    expect(reserved.querySelector("pre")).toBeNull()
    expect(reserved.textContent).toContain("Give that header another name")
    const both = renderDeploy(job({ blockedReason: "needs-destination", plan: { ...plan, destinationKinds: ["teams", "webhook"] } }))
    expect(both.textContent).toContain("Set TenuVaultTeamsWebhookUrl on the Automation account then confirm.")

    const changed = renderDeploy(job({ blockedReason: "plan-changed", error: "The alerts changed since this setup was confirmed." }))
    expect(changed.textContent).toContain("To use the changed plan, stop this setup below, then open Set up alerts again and check Azure.")
    expect([...changed.querySelectorAll("button")].some((button) => button.textContent === "Continue setup")).toBe(true)
  })

  it("hides the setup card once a working setup exists", async () => {
    const rule: NotificationRule = { id: "r1", title: "Backup and restore problems", enabled: true, eventTypes: ["backup.failed"], minSeverity: "info", channelIds: ["c1"], mode: "immediate", conditions: null, delivery: "digest" }
    state.status = { ...empty, channels: [teams], rules: [rule] }
    const container = await render(AlertsTab, true)
    expect(container.textContent).not.toContain("Set up alerts in about a minute")
    expect(container.textContent).toContain("Backup and restore problems")
  })

  it("points from channels without an alert to the Alerts tab", async () => {
    state.status = { ...empty, channels: [teams] }
    const container = await render(ChannelsTab, true)
    expect(container.querySelector('a[href="/portal/alerts/alerts"]')?.textContent).toBe("Add an alert")
  })

  it.each([
    ["User.Read.All", "GroupMember.Read.All"],
    ["GroupMember.Read.All", "User.Read.All"],
  ])("shows the missing group recipient scope when only %s is granted", async (granted, missing) => {
    permissionState.scopes = ["Mail.Send", granted]
    const email: PublicChannel = { ...teams, kind: "email", urlHost: null, recipients: [{ type: "group", groupId: "44444444-4444-4444-8444-444444444444", displayName: "Operations" }] }
    state.status = { ...empty, channels: [email] }
    const container = await render(ChannelsTab, true)
    const warning = `Group recipients need ${missing} to resolve member email addresses.`
    expect(container.textContent).toContain(warning)
    act(() => [...container.querySelectorAll("button")].find((button) => button.textContent === "Edit")!.click())
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(warning)
  })

  it("shows nothing below the locked preview when nothing was set up on an earlier plan", async () => {
    state.status = { ...empty, licensed: false }
    expect((await render(AlertsTab, false)).textContent).toBe("")
    expect((await render(DeliveriesTab, false)).textContent).toBe("")
  })

  it("keeps channels from an earlier plan visible so they can be turned off", async () => {
    state.status = { ...empty, licensed: false, channels: [teams] }
    const container = await render(ChannelsTab, false)
    expect(container.textContent).toContain("IT Ops")
    expect([...container.querySelectorAll("button")].some((button) => button.textContent === "Turn off" && !button.disabled)).toBe(true)
  })

  it("says when a change alert cannot send and turns watching on from the row", async () => {
    state.watchUpdates = []
    const rule: NotificationRule = { id: "r1", title: "Compliance", enabled: true, eventTypes: ["intune.change"], minSeverity: "info", channelIds: ["c1"], mode: "immediate", conditions: null, delivery: "each" }
    state.status = { ...empty, channels: [teams], rules: [rule], signedIn: true, auditWatch: { enabled: false, intervalMinutes: 15, categories: [], ignoreOwnChanges: true, includeActor: false, externalWatcher: false, lastPollAt: null, lastError: null, watermark: null, conditionalAccess: { enabled: false, watermark: null, lastPollAt: null, lastError: null } } }
    const container = await render(AlertsTab, true)
    expect(container.textContent).toContain("Not sending changes")
    expect(container.textContent).toContain("Intune change watching is off")
    const fix = [...container.querySelectorAll("button")].find((button) => button.textContent === "Turn on Intune watching")!
    await act(async () => { fix.click() })
    expect(state.watchUpdates).toEqual([{ enabled: true }])
  })

  it("warns before an Azure watcher takes changes away from a syslog channel", async () => {
    const siem: PublicChannel = { ...teams, id: "siem", kind: "syslog", title: "SIEM" }
    const rule: NotificationRule = { id: "r1", title: "Changes to SIEM", enabled: true, eventTypes: ["intune.change"], minSeverity: "info", channelIds: ["siem"], mode: "immediate", conditions: null, delivery: "each" }
    const watch = { enabled: true, intervalMinutes: 15, categories: [], ignoreOwnChanges: true, includeActor: false, externalWatcher: false, lastPollAt: null, lastError: null, watermark: null, conditionalAccess: { enabled: false, watermark: null, lastPollAt: null, lastError: null } }
    state.status = { ...empty, channels: [siem], rules: [rule], signedIn: true, auditWatch: watch }
    const container = await render(WatchingTab, true)
    const own = [...container.querySelectorAll("label")].find((label) => label.textContent?.includes("An Azure watcher owns change alerts"))!.querySelector("input")!
    expect(container.textContent).not.toContain("Changes to SIEM")
    act(() => own.click())
    expect(container.textContent).toContain("Syslog channels get no Intune or Conditional Access changes")
    expect(container.textContent).toContain("Changes to SIEM")
  })

  it("starts a new alert from a template, and opens one prefilled for a policy from elsewhere in the app", async () => {
    state.status = { ...empty, channels: [teams], signedIn: true }
    const container = await render(AlertsTab, true)
    const add = [...container.querySelectorAll("button")].find((button) => button.textContent === "Add alert")!
    act(() => add.click())
    const template = [...document.body.querySelectorAll('[role="dialog"] button')].find((button) => button.textContent === "Compliance policy changes") as HTMLButtonElement
    act(() => template.click())
    const dialog = document.body.querySelector('[role="dialog"]')!
    expect((dialog.querySelector('input[placeholder="For example: Compliance policy changes"]') as HTMLInputElement).value).toBe("Compliance policy changes")
    expect((dialog.querySelectorAll('input[name="alert-delivery"]')[1] as HTMLInputElement).checked).toBe(true)
    expect(dialog.textContent).toContain("Also turn on Intune change watching")
    for (const root of roots.splice(0)) act(() => root.unmount())
    document.body.innerHTML = ""

    await render(AlertsTab, true, "/portal/alerts/alerts?alertFor=Windows%20baseline&service=intune")
    const prefilled = document.body.querySelector('[role="dialog"]')!
    expect((prefilled.querySelector('input[placeholder="For example: Compliance policy changes"]') as HTMLInputElement).value).toBe("Changes to Windows baseline")
    expect((prefilled.querySelector("textarea") as HTMLTextAreaElement).value).toBe("Windows baseline")
    // A policy picked elsewhere means only that policy: exact name matching is on.
    const exact = [...prefilled.querySelectorAll('[role="radio"]')].find((radio) => radio.textContent === "Exact name")!
    expect(exact.getAttribute("aria-checked")).toBe("true")
    expect(prefilled.textContent).toContain("Policy names are exactly")
    state.added = []
    const save = [...prefilled.querySelectorAll("button")].find((button) => button.textContent === "Add alert" || button.textContent === "Save alert") as HTMLButtonElement
    await act(async () => { save.click() })
    expect(state.added).toMatchObject([{ conditions: { policyNames: ["Windows baseline"], policyNameMatch: "exact" } }])
  })

  it("switches a policy filter between contains and exact name", async () => {
    state.status = { ...empty, channels: [teams], signedIn: true }
    const container = await render(AlertsTab, true)
    act(() => ([...container.querySelectorAll("button")].find((button) => button.textContent === "Add alert")!).click())
    act(() => ([...document.body.querySelectorAll('[role="dialog"] button')].find((button) => button.textContent === "Compliance policy changes") as HTMLButtonElement).click())
    const dialog = document.body.querySelector('[role="dialog"]')!
    const radio = (label: string) => [...dialog.querySelectorAll('[role="radio"]')].find((entry) => entry.textContent === label) as HTMLButtonElement
    expect(radio("Contains").getAttribute("aria-checked")).toBe("true")
    expect(dialog.textContent).toContain("Choose Exact name for only that policy")
    act(() => radio("Exact name").click())
    expect(radio("Exact name").getAttribute("aria-checked")).toBe("true")
    expect(dialog.textContent).toContain("Renaming the policy stops its alerts")
  })

  it("reads a delivery again after it was closed, so a name left out since then is gone", async () => {
    state.status = { ...empty, deliveries: [{ id: "d1", eventType: "intune.change", title: "One change", channelTitle: "SIEM", state: "sent", attempts: 1, lastError: null, at: "2026-11-06T09:00:00Z" }] }
    const delivery = (actor?: string) => ({ id: "d1", channelTitle: "SIEM", channelKind: "webhook", state: "sent", attempts: 1, lastError: null, sentAt: "2026-11-06T09:00:00Z", envelope: { ...testEvent({ tenantId: "11111111-1111-4111-8111-111111111111", tenantName: "Contoso", occurredAt: "2026-11-06T09:00:00Z", channelTitle: "SIEM", source: "desktop" }), items: [{ title: "Baseline", ...(actor ? { actor } : {}) }] }, request: null })
    const container = await render(DeliveriesTab, true)
    const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)) })
    const view = async () => { act(() => [...container.querySelectorAll("button")].find((button) => button.textContent === "View")!.click()); const first = document.body.textContent; await settle(); return `${first}${document.body.textContent}` }
    state.delivery = delivery("ada@contoso.test")
    expect(await view()).toContain("ada@contoso.test")
    act(() => ([...document.querySelectorAll('[role="dialog"] button')].at(-1) as HTMLButtonElement).click())
    await settle()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    state.delivery = delivery()
    expect(await view()).not.toContain("ada@contoso.test")
    expect(state.deliveryReads).toBe(2)
  })

  it("shows a queue warning even when only the most recent deliveries are listed", async () => {
    state.status = { ...empty, deliveryQueueFull: true }
    const container = await render(DeliveriesTab, true)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("The notification queue is full")
    expect(container.textContent).toContain("Check again")
  })

  it("filters deliveries and offers Retry on failed ones", async () => {
    state.status = { ...empty, deliveries: [
      { id: "d1", eventType: "intune.change", title: "Sent one", channelTitle: "IT Ops", state: "sent", attempts: 1, lastError: null, at: "2026-11-06T09:00:00Z" },
      { id: "d2", eventType: "backup.failed", title: "Failed one", channelTitle: "IT Ops", state: "failed", attempts: 5, lastError: "HTTP 500", at: "2026-11-06T09:00:00Z" },
    ] }
    const container = await render(DeliveriesTab, true)
    const failedFilter = [...container.querySelectorAll("button")].find((button) => button.textContent === "Failed (1)")!
    act(() => failedFilter.click())
    expect(container.textContent).toContain("Failed one")
    expect(container.textContent).not.toContain("Sent one")
    expect([...container.querySelectorAll("button")].some((button) => button.textContent === "Retry")).toBe(true)
  })
})

describe("the Azure watcher card", () => {
  const watched = (watcherAlerts: Partial<NonNullable<NotificationsStatus["watcherAlerts"]>>, runbookVersion: string | null = "1.2.0"): NotificationsStatus => ({
    ...empty,
    channels: [teams],
    signedIn: true,
    auditWatch: { enabled: false, intervalMinutes: 15, categories: [], ignoreOwnChanges: true, includeActor: false, externalWatcher: true, lastPollAt: null, lastError: null, watermark: null, conditionalAccess: { enabled: false, watermark: null, lastPollAt: null, lastError: null }, watcherCheck: { checkedAt: new Date(Date.now() - 5 * 60_000).toISOString(), lastRunAt: new Date(Date.now() - 10 * 60_000).toISOString(), stale: false, error: null, alertsHash: "old", runbookVersion } },
    watcherAlerts: { current: "new", reported: "old", source: "storage", runbookVersion, readsAlertsFile: runbookVersion === null ? null : runbookVersion >= "1.2.0", auto: false, pushedAt: null, pushedHash: null, error: null, errorAt: null, ...watcherAlerts },
  })
  const card = (container: HTMLElement) => container.querySelector('[aria-labelledby="notifications-watcher-sync-heading"]') as HTMLElement

  it.each([
    { needsAdministrator: true, error: "An Administrator must update the Azure watcher. Until then, it will keep sending the previous alerts." },
    { accessUnverified: true, error: "TenuVault could not verify your access. The Azure watcher is still sending the previous alerts. Save again or update the watcher later to apply your changes." },
  ])("shows a watcher notice while returning the locally saved channel ($error)", async watcherSync => {
    const { notificationsApi } = await vi.importActual<typeof import("../../src/renderer/features/notifications/api")>("../../src/renderer/features/notifications/api")
    vi.stubGlobal("fetch", async () => Response.json({ channel: teams, watcherSync }))
    try {
      const result = await notificationsApi.revokeDisableChannel(tenant, teams.id)
      expect(result.channel).toEqual(teams)
      expect(notify).toHaveBeenCalledWith(watcherSync.error, "info")
    } finally { vi.unstubAllGlobals() }
  })

  it("keeps personal alerts editable when the watcher cannot be changed", async () => {
    access.denied = true
    state.status = watched({})
    const container = await render(AlertsTab, true)
    const button = (label: string) => [...container.querySelectorAll("button")].find(entry => entry.textContent === label)!
    expect(button("Update watcher").disabled).toBe(true)
    expect(button("Pause watcher").disabled).toBe(true)
    expect(button("Add alert").disabled).toBe(false)
    expect(card(container).querySelector<HTMLInputElement>("input")!.disabled).toBe(true)
  })

  it("updates the watcher from the app and can do so on every change", async () => {
    state.pushes = []
    state.status = watched({})
    const container = await render(AlertsTab, true)
    expect(card(container).textContent).toContain("Needs an update")
    const update = [...card(container).querySelectorAll("button")].find((button) => button.textContent === "Update watcher")!
    await act(async () => { update.click() })
    expect(state.pushes).toEqual([{}])
    const auto = card(container).querySelector('input[type="checkbox"]') as HTMLInputElement
    await act(async () => { auto.click() })
    expect(state.pushes).toEqual([{}, { auto: true, write: true }])
  })

  it("says when the update waits for the next run, failed, or needs a setup rerun first", async () => {
    state.status = watched({ pushedHash: "new", pushedAt: new Date(Date.now() - 60_000).toISOString() })
    let container = await render(AlertsTab, true)
    expect(card(container).textContent).toContain("Waiting for its next run")
    for (const root of roots.splice(0)) act(() => root.unmount())
    // The watcher ran after the update but still reports the old alerts: a warning, not waiting.
    const ran = watched({ pushedHash: "new", pushedAt: new Date(Date.now() - 60 * 60_000).toISOString(), source: "setup" })
    state.status = ran
    container = await render(AlertsTab, true)
    expect(card(container).textContent).toContain("Not using the update")
    expect(card(container).textContent).toContain("the alerts from its setup")
    for (const root of roots.splice(0)) act(() => root.unmount())
    state.status = watched({ error: "Your account cannot write to the watcher's state container.", errorAt: new Date().toISOString() })
    container = await render(AlertsTab, true)
    expect(card(container).querySelector('[role="alert"]')?.textContent).toContain("cannot write")
    for (const root of roots.splice(0)) act(() => root.unmount())
    state.status = watched({}, "1.1.0")
    container = await render(AlertsTab, true)
    expect(card(container).textContent).toContain("Needs a setup rerun")
    expect(card(container).textContent).toContain("runbook 1.1.0")
    for (const root of roots.splice(0)) act(() => root.unmount())
    // A stale heartbeat comes first: what it reported may no longer hold.
    const stale = watched({ reported: "new" })
    stale.auditWatch!.watcherCheck = { ...stale.auditWatch!.watcherCheck!, stale: true }
    state.status = stale
    container = await render(AlertsTab, true)
    expect(card(container).textContent).toContain("Not running")
    expect(card(container).textContent).not.toContain("Up to date")
    for (const root of roots.splice(0)) act(() => root.unmount())
    // Checks stopped (signed out) while the saved check still says fresh: the old run time decides.
    const old = watched({ reported: "new" })
    old.auditWatch!.watcherCheck = { ...old.auditWatch!.watcherCheck!, stale: false, lastRunAt: new Date(Date.now() - 4 * 3_600_000).toISOString() }
    state.status = old
    container = await render(AlertsTab, true)
    expect(card(container).textContent).toContain("Not running")
  })
})

describe("the Azure watcher card over time", () => {
  it("turns to Not running while it stays open and the last run ages past the threshold", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] })
    try {
      const lastRunAt = new Date(Date.now() - 2.99 * 3_600_000).toISOString()
      state.status = { ...empty, channels: [teams], signedIn: true, auditWatch: { enabled: false, intervalMinutes: 15, categories: [], ignoreOwnChanges: true, includeActor: false, externalWatcher: true, lastPollAt: null, lastError: null, watermark: null, conditionalAccess: { enabled: false, watermark: null, lastPollAt: null, lastError: null }, watcherCheck: { checkedAt: lastRunAt, lastRunAt, stale: false, error: null, alertsHash: "same", runbookVersion: "1.2.0" } }, watcherAlerts: { current: "same", reported: "same", source: "storage", runbookVersion: "1.2.0", readsAlertsFile: true, auto: false, pushedAt: null, pushedHash: null, error: null, errorAt: null } }
      const container = await render(AlertsTab, true)
      const card = () => container.querySelector('[aria-labelledby="notifications-watcher-sync-heading"]')!.textContent
      expect(card()).toContain("Up to date")
      act(() => { vi.advanceTimersByTime(2 * 60_000) })
      expect(card()).toContain("Not running")
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("the watcher's last run on the Change watching tab", () => {
  it("turns red once the last run is past the threshold, like the Alerts tab, even if the saved check said fresh", async () => {
    const lastRunAt = new Date(Date.now() - 4 * 3_600_000).toISOString()
    state.status = { ...empty, signedIn: true, auditWatch: { enabled: false, intervalMinutes: 15, categories: [], ignoreOwnChanges: true, includeActor: false, externalWatcher: true, lastPollAt: null, lastError: null, watermark: null, conditionalAccess: { enabled: false, watermark: null, lastPollAt: null, lastError: null }, watcherCheck: { checkedAt: lastRunAt, lastRunAt, stale: false, error: null } } }
    const container = await render(WatchingTab, true)
    const chip = [...container.querySelectorAll("span")].find((entry) => entry.textContent?.startsWith("Azure watcher last ran"))!
    expect(chip.className).toContain("text-red-700")
  })
})

describe("links to the Alerts guide", () => {
  it("point at sections that exist in the docs page", async () => {
    const { readFileSync } = await import("node:fs")
    const source = readFileSync(`${process.cwd()}/src/renderer/features/notifications/NotificationsPanel.tsx`, "utf8")
    const docs = readFileSync(`${process.cwd()}/docs-site/src/content/docs/notifications.md`, "utf8")
    // The heading ids Starlight gives the page: lower case, punctuation dropped, spaces to hyphens.
    const slugs = new Set([...docs.matchAll(/^#{2,3} (.+)$/gm)].map((match) => match[1]!.toLowerCase().replace(/[^a-z0-9 -]/g, "").trim().replace(/ /g, "-")))
    const sections = [...source.matchAll(/<DocsLink section="([^"]+)"/g)].map((match) => match[1]!)
    expect(sections.length).toBeGreaterThanOrEqual(7)
    for (const section of sections) expect(slugs, section).toContain(section)
  })

  it("opens the guide section in the browser", async () => {
    opened.length = 0
    state.status = { ...empty, channels: [teams], signedIn: true }
    const container = await render(AlertsTab, true)
    const link = [...container.querySelectorAll("a")].find((anchor) => anchor.textContent === "How alerts work")!
    expect(link.getAttribute("href")).toBe("https://docs.tenuvault.com/notifications/#alerts")
    await act(async () => { link.click() })
    expect(opened).toEqual(["https://docs.tenuvault.com/notifications/#alerts"])
  })
})

describe("alert me about this policy", () => {
  it("opens a Conditional Access alert from Drift detection labels and backup folders alike", async () => {
    const { alertForPolicyHref } = await import("../../src/renderer/lib/alert-links")
    for (const type of ["Conditional Access policies", "Named locations", "Authentication strengths", "ConditionalAccessPolicies"]) expect(alertForPolicyHref("X", type)).toContain("service=conditionalAccess")
    expect(alertForPolicyHref("X", "Compliance policies")).toContain("service=intune")
  })
})

it("announces configured alerts paused on Community", async () => {
  state.status = { ...empty, rules: [{ id: "r1", title: "Backup problems", enabled: true, eventTypes: ["backup.failed"], minSeverity: "info", channelIds: [], mode: "immediate", conditions: null, delivery: "digest" }] }
  const container = await render(AlertsTab, false)
  expect(container.textContent).toContain("Paused on Community")
  expect(container.querySelector('a[href="/license"]')).not.toBeNull()
})
it("keeps the preview for Community without configured alerts", async () => {
  state.status = empty
  expect((await render(AlertsTab, false)).textContent).not.toContain("Paused on Community")
})


it.each([AlertsTab, ChannelsTab, WatchingTab, DeliveriesTab])("announces stopped configuration on every alerts tab", async (tab) => {
  state.status = { ...empty, licensed: false, channels: [teams] }
  const container = await render(tab, false)
  expect(container.textContent).toContain("Paused on Community")
  expect(container.querySelector('a[href="/license"]')).not.toBeNull()
})

it.each([AlertsTab, ChannelsTab, WatchingTab, DeliveriesTab])("keeps the existing preview when alerts were never configured", async (tab) => {
  state.status = { ...empty, licensed: false }
  const container = await render(tab, false)
  expect(container.textContent).not.toContain("Paused on Community")
})
