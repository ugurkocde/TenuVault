import { uiText } from "../../src/renderer/lib/i18n"
import { act, createElement, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router-dom"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ServicesSettings } from "../../src/renderer/components/ServicesSettings"
import { ServiceBackupNotice } from "../../src/renderer/components/ServiceBackupNotice"
import { TENUVAULT_CLIENT_ID } from "../../src/shared/tenant-connection"
import { healthDate, HEALTH_CAUSE_TEXT, READER_HEALTH_TEXT, SIGN_IN_HEALTH_TEXT, permissionRemediation } from "../../src/renderer/lib/connection-health-view"
import { healthFixture, healthScene, restoreGapFixture, HEALTH_TENANT, HEALTH_CLIENT } from "../fixtures/services-health"

const mocks = vi.hoisted(() => ({ check: vi.fn(), report: vi.fn(), acknowledge: vi.fn(), setEnabled: vi.fn(), setArea: vi.fn(), setAccess: vi.fn(), changed: null as null | ((tenantId: string) => void), tenants: [] as unknown[], selectedTenant: undefined as unknown }))
vi.mock("~/contexts/TenantContext", () => ({
  useTenants: () => mocks.tenants,
  useSelectedTenant: () => ({ selectedTenant: mocks.selectedTenant ?? mocks.tenants[0] }),
}))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: { auth: { onAccountsChanged: (listener: (tenantId: string) => void) => { mocks.changed = listener; return () => { mocks.changed = null } } }, health: { check: mocks.check, report: mocks.report, acknowledge: mocks.acknowledge, onChanged: () => () => {} }, services: { setEnabled: mocks.setEnabled, setArea: mocks.setArea, setAccess: mocks.setAccess } } }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root
let container: HTMLDivElement
let client: QueryClient
const tenant = (id: string, name: string) => ({ id, name, credentials: { tenantId: id, appId: HEALTH_CLIENT } })
beforeEach(() => {
  vi.clearAllMocks()
  mocks.tenants = [tenant(HEALTH_TENANT, "Contoso")]
  mocks.selectedTenant = undefined
  mocks.check.mockResolvedValue(healthFixture())
  mocks.report.mockResolvedValue(healthFixture())
  mocks.acknowledge.mockResolvedValue(healthFixture())
  mocks.setEnabled.mockResolvedValue({})
  mocks.setArea.mockResolvedValue(healthFixture())
  mocks.setAccess.mockResolvedValue(healthFixture())
  container = document.body.appendChild(document.createElement("div"))
  root = createRoot(container)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0))
  vi.stubGlobal("cancelAnimationFrame", clearTimeout)
})
afterEach(() => { act(() => root.unmount()); container.remove(); client.clear(); vi.unstubAllGlobals() })
async function render(element: ReactElement = createElement(ServicesSettings)) {
  await act(async () => { root.render(createElement(QueryClientProvider, { client }, createElement(MemoryRouter, null, element))) })
}
async function click(text: string) {
  const button = [...document.querySelectorAll("button")].find(button => button.textContent === text)
  expect(button, text).toBeDefined()
  await act(async () => { button!.click() })
}
async function toggle(label: string) {
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
  expect(input).not.toBeNull()
  await act(async () => input!.click())
}

async function expandService(service: string) {
  const button = container.querySelector<HTMLButtonElement>(`[data-service="${service}"] [data-service-expand]`)!
  const panel = document.getElementById(button.getAttribute("aria-controls")!)!
  expect(panel.hidden).toBe(true)
  await act(async () => button.click())
  expect(button.getAttribute("aria-expanded")).toBe("true")
  expect(panel.hidden).toBe(false)
  return panel
}

it("keeps all service switches available while areas, healthy connections and feature permissions are folded", async () => {
  await render()
  const switches = [...container.querySelectorAll<HTMLInputElement>('[role="switch"]')].filter(input => !input.closest("[hidden]"))
  expect(switches.map(input => [input.getAttribute("aria-label"), input.checked])).toEqual([
    ["Include Entra ID in backups", false], ["Include Conditional Access in backups", true], ["Include Intune in backups", true],
  ])
  expect(container.querySelector<HTMLDetailsElement>("[data-connection-health]")!.open).toBe(false)
  const features = container.querySelector("#optional-permissions-heading")!.closest("details")!
  expect(features.open).toBe(false)
  expect(features.querySelector("summary")?.textContent).toContain("5 of 5 granted")
  const panel = await expandService("conditionalAccess")
  expect(panel.querySelectorAll("[data-area]")).toHaveLength(3)
  expect(container.querySelector('[data-service="entra"] [data-service-expand]')?.getAttribute("aria-expanded")).toBe("false")
  expect(mocks.setEnabled).not.toHaveBeenCalled()
})

it("opens connection issues on recheck without collapsing the service being edited", async () => {
  await render()
  const panel = await expandService("intune")
  mocks.check.mockResolvedValue(healthScene("reader-expired"))
  await click("Check again")
  expect(container.querySelector<HTMLDetailsElement>("[data-connection-health]")!.open).toBe(true)
  expect(panel.hidden).toBe(false)
})

it("shows the first check running without claiming permissions or acknowledging anything", async () => {
  mocks.check.mockReturnValue(new Promise(() => undefined))
  await render()
  expect(container.textContent).toContain("Checking connection health")
  expect(container.textContent).not.toContain("Permissions present")
  expect([...container.querySelectorAll("button")].find(button => button.textContent === "Check again")?.disabled).toBe(true)
  expect(mocks.acknowledge).not.toHaveBeenCalled()
})

for (const [state, text] of Object.entries(SIGN_IN_HEALTH_TEXT)) {
  it(`shows the Graph ${state} state and its next step`, async () => {
    mocks.check.mockResolvedValue(healthScene(`graph-${state}`))
    await render()
    expect(container.textContent).toContain(uiText(text))
    expect(mocks.check).toHaveBeenCalledWith(HEALTH_TENANT)
    expect([...container.querySelectorAll("button")].some(button => button.textContent === "Check again")).toBe(true)
    if (!["healthy", "local"].includes(state)) expect(container.querySelector('a[href="/portal/settings?section=signin"]')).not.toBeNull()
  })

}
for (const [state, text] of Object.entries(READER_HEALTH_TEXT)) {
  it(`shows the Backup Reader ${state} state and settings action`, async () => {
    mocks.check.mockResolvedValue(healthScene(`reader-${state}`))
    await render()
    expect(container.textContent).toContain(uiText(text))
    expect(container.querySelector('a[href="/portal/settings?section=background"]')).not.toBeNull()
  })
}
for (const [cause, text] of Object.entries(HEALTH_CAUSE_TEXT)) {
  it(`explains the ${cause} cause without inventing another diagnosis`, async () => {
    mocks.check.mockResolvedValue(healthScene(`cause-${cause}`))
    await render()
    expect(container.textContent).toContain(uiText(text))
  })
}
it("keeps an admin's verification visible alongside the Backup Reader's loss", async () => {
  mocks.check.mockResolvedValue(healthScene("reader-lost-access"))
  await render()
  expect(container.textContent).toContain(`Verified by the last backup on ${healthDate("2026-11-15T10:00:00Z")} with your sign-in`)
  expect(container.textContent).toContain("Scheduled backups with the Backup Reader cannot read ConfigurationPolicies")
  expect(container.textContent).toContain("Backup access was lost for 1 type.")
})
it("summarizes multiple unread types and keeps the full verification available", async () => {
  const report = healthScene("partly-verified")
  report.services.find(service => service.id === "intune")!.verified.notVerified = ["ConfigurationPolicies", "PolicySets"]
  mocks.check.mockResolvedValue(report)
  await render()
  const notice = container.querySelector('[data-service="intune"] > [data-notice-tone="warning"]')!
  expect(notice.querySelector('[role="status"]')?.textContent).toBe("The last backup could not read 2 types.")
  const details = notice.querySelector<HTMLElement>('[role="region"]')!
  expect(details.hidden).toBe(true)
  await act(async () => notice.querySelector("button")!.click())
  expect(details.hidden).toBe(false)
  expect(details.textContent).toContain("ConfigurationPolicies, PolicySets")
})
it("shows all services, Conditional Access separately and the personal data statement before opting in", async () => {
  mocks.check.mockResolvedValue(healthScene("personal-data"))
  await render()
  const cards = [...container.querySelectorAll('[data-service]')].filter(card => !card.parentElement?.closest('[data-service]'))
  const panel = await expandService("entra")
  expect([...panel.querySelectorAll("thead th:first-child")].map(cell => cell.textContent)).toEqual(["Optional areas", "Standard areas"])
  expect(cards.map(card => card.querySelector("h3")?.textContent)).toEqual(["Entra ID", "Intune"])
  expect(cards[0]?.querySelector('[data-service="conditionalAccess"] h3')?.textContent).toBe("Conditional Access")
  expect(container.textContent).not.toContain("no backup types for Entra ID yet")
  expect(container.querySelector('[data-area="externalIdentities"]')).toBeNull()
  expect(container.querySelector('[data-service="entra"] [data-area="roles"]')).toBeNull()
  expect(container.querySelector('[data-area="governance"]')?.textContent).not.toContain("no backup types for this area yet")
  expect(container.querySelector('[data-area="governance"]')?.textContent).toContain("Agreement settings and file metadata")
  expect(container.textContent).toContain("These identify people and their group memberships")
  await toggle("Include Groups in backups")
  expect(mocks.setArea).toHaveBeenCalledWith(HEALTH_TENANT, "entra", "groups", true)
  await toggle("Include Conditional Access in backups")
  expect(mocks.setEnabled).toHaveBeenCalledWith(HEALTH_TENANT, HEALTH_CLIENT, "conditionalAccess", false, undefined)
})
it("shows Cloud PKI as backup only without reporting a restore permission gap", async () => {
  const report = healthFixture()
  const intune = report.services.find(service => service.id === "intune")!
  intune.access = "restore"
  intune.areas.find(area => area.id === "cloudPki")!.enabled = true
  mocks.check.mockResolvedValue(report)
  await render()
  const service = container.querySelector('[data-service="intune"]')!
  expect(service.querySelector('[data-area="cloudPki"]')?.textContent).toContain("Cannot be restored")
  expect(service.textContent).not.toContain("Permissions missing")
  expect(service.textContent).not.toContain("Backup permissions are present")
})

it("offers eligible group restore and hides deferred areas", async () => {
  const report = healthScene("entra-all-areas")
  const entra = report.services.find(service => service.id === "entra")!
  entra.access = "restore"
  mocks.check.mockResolvedValue(report)
  await render()
  const access = container.querySelector('[aria-label="Entra ID access to request"]')
  expect(access?.textContent).toContain("Backup and restore")
  for (const id of ["applications", "roles"]) expect(container.querySelector(`[data-service="entra"] [data-area="${id}"]`)).toBeNull()
})

it("does not turn Intune off before confirmation and leaves it on after Cancel", async () => {
  await render()
  await toggle("Include Intune in backups")
  expect(document.body.textContent).toContain("scheduled backups will stop backing up Intune")
  expect(mocks.setEnabled).not.toHaveBeenCalled()
  await click("Cancel")
  expect(mocks.setEnabled).not.toHaveBeenCalled()
  await toggle("Include Intune in backups")
  await click("Turn off Intune")
  expect(mocks.setEnabled).toHaveBeenCalledExactlyOnceWith(HEALTH_TENANT, HEALTH_CLIENT, "intune", false, { confirmed: true })
})
it("saves the requested access without granting permissions", async () => {
  await render()
  const select = container.querySelector<HTMLSelectElement>('select[aria-label="Intune access to request"]')!
  await act(async () => { select.value = "backup"; select.dispatchEvent(new Event("change", { bubbles: true })) })
  expect(mocks.setAccess).toHaveBeenCalledWith(HEALTH_TENANT, "intune", "backup")
})
it("shows exactly the missing permissions alongside the in-app route", async () => {
  mocks.check.mockResolvedValue(healthScene("missing-permission"))
  await render()
  const panel = await expandService("intune")
  const routes = panel.querySelector("[data-permission-routes]")!
  expect(panel.querySelectorAll("[data-permission-routes]")).toHaveLength(1)
  expect(routes.querySelector("button")?.textContent).toBe("Add in the app")
  expect(routes.querySelector("details summary")?.textContent).toBe("More options")
  expect(routes.textContent).toContain("Azure CLI commands")
  expect(routes.textContent).toContain("Text for your administrator")
  const registration = routes.querySelector('a[href*="CallAnAPI"]')!.getAttribute("href")!
  expect(new URL(registration).pathname).toBe(`/${HEALTH_TENANT}`)
  expect(registration).toContain(`/appId/${HEALTH_CLIENT}/`)
  expect(routes.textContent).toContain("DeviceManagementConfiguration.ReadWrite.All")
  expect(routes.textContent).not.toContain("Policy.ReadWrite.ConditionalAccess")
  expect(routes.textContent).toContain("Add in the app")
})
it("names a replaced registration and its missing permissions", async () => {
  mocks.check.mockResolvedValue(healthScene("registration-replaced"))
  await render()
  expect(container.textContent).toContain("App registration replaced")
  expect(container.textContent).toContain("The replacement lacks: DeviceManagementConfiguration.ReadWrite.All")
})
it("acknowledges the displayed receipt only once after rendering dated changes", async () => {
  const report = healthScene("changes")
  mocks.check.mockResolvedValue(report)
  mocks.acknowledge.mockImplementation(async (_tenant, receipt) => {
    expect(receipt).toBe(report.acknowledgement)
    expect(container.querySelector("[data-notice-tone] [role=region]")?.closest("[hidden]")).toBeNull()
    expect(container.textContent).toContain(`Found under an earlier sign-in on ${healthDate("2026-11-13T10:00:00Z")}`)
    return { ...report, changes: [] }
  })
  await render()
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  expect(mocks.acknowledge).toHaveBeenCalledExactlyOnceWith(HEALTH_TENANT, report.acknowledgement)
  expect(container.textContent).toContain(`Added since ${healthDate("2026-11-12T10:00:00Z")}`)
  await click("Check again")
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  expect(mocks.check).toHaveBeenLastCalledWith(HEALTH_TENANT, true)
  expect(mocks.acknowledge).toHaveBeenCalledTimes(1)
})
it("never acknowledges a report while the Settings section is hidden", async () => {
  mocks.check.mockResolvedValue(healthScene("changes"))
  await render(createElement(ServicesSettings, { active: false }))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  expect(mocks.acknowledge).not.toHaveBeenCalled()
  await render(createElement(ServicesSettings, { active: true }))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  expect(mocks.acknowledge).toHaveBeenCalledExactlyOnceWith(HEALTH_TENANT, "fixture-receipt")
})

it.each([false, true])("drops a late answer or error after selecting another tenant (error: %s)", async fail => {
  let resolve!: (value: ReturnType<typeof healthFixture>) => void
  let reject!: (error: Error) => void
  mocks.tenants.push(tenant("other", "Fabrikam"))
  mocks.check.mockImplementation((id: string) => id === HEALTH_TENANT ? new Promise((yes, no) => { resolve = yes; reject = no }) : Promise.resolve({ ...healthFixture(), tenantId: "other" }))
  await render()
  const select = container.querySelector<HTMLSelectElement>("select")!
  await act(async () => { select.value = "other"; select.dispatchEvent(new Event("change", { bubbles: true })) })
  await act(async () => { if (fail) reject(new Error("Old tenant failure")); else resolve(healthScene("changes")) })
  expect(container.textContent).toContain("Fabrikam")
  expect(container.textContent).not.toContain("Added since")
  expect(container.textContent).not.toContain("Old tenant failure")
  expect(mocks.acknowledge).not.toHaveBeenCalled()
})
it("shows a failed check and allows retry", async () => {
  mocks.check.mockRejectedValueOnce(new Error("No answer"))
  await render()
  expect(container.textContent).toContain("No answer")
  await click("Check again")
  expect(container.textContent).toContain("Permissions present")
})
it("explains Intune off where backups and schedules are listed", async () => {
  mocks.report.mockResolvedValue(healthScene("intune-off"))
  await render(createElement(ServiceBackupNotice, { tenantId: HEALTH_TENANT }))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  expect(container.textContent).toContain("Intune is off")
  expect(container.textContent).toContain("New manual and scheduled backups leave out Intune")
})
it("generates commands for only manifest gaps, with no duplicate or unknown permission", () => {
  const fix = permissionRemediation(healthFixture(), ["Policy.Read.All", "Policy.Read.All", "Not.A.Permission"])
  expect(fix.names).toEqual(["Policy.Read.All"])
  expect(fix.commands).toContain("oauth2PermissionScopes[?value=='Policy.Read.All']")
  expect(fix.commands).not.toContain("Not.A.Permission")
  expect(fix.request).toContain(HEALTH_TENANT)
})

it("distinguishes backup permission from restore-only gaps using real evaluator output", async () => {
  const report = restoreGapFixture()
  const intune = report.services.find(service => service.id === "intune")!
  expect(intune.permissions).toBe("present")
  expect(intune.areas.some(area => area.restore === "missing")).toBe(true)
  mocks.check.mockResolvedValue(report)
  await render()
  const card = container.querySelector('[data-service="intune"]')!
  expect(card.textContent).toContain("Restore permissions missing")
  await expandService("intune")
  expect(card.textContent).toContain("Backup: Permissions present. Restore: Permissions missing.")
  expect(card.textContent).toContain("Backup permissions are present. Restore needs: DeviceManagementConfiguration.ReadWrite.All.")
  expect(card.textContent).not.toContain("Backups work")
  expect(card.textContent).toContain("Not verified by a recent backup")
  const area = card.querySelector('[data-area="configuration"]')!
  expect([...area.querySelectorAll("tr:first-child td")].map(cell => cell.textContent)).toEqual(["Granted", "Not granted"])
  expect(card.textContent.match(/The Backup and restore access level asks for these permissions. Choose Backup under Areas and access/g)).toHaveLength(1)
})

it("does not describe a missing sign-in permission as a restore requirement", async () => {
  const report = healthFixture()
  const intune = report.services.find(service => service.id === "intune")!
  intune.access = "restore"
  intune.missing = ["Organization.Read.All"]
  mocks.check.mockResolvedValue(report)
  await render()
  const card = container.querySelector('[data-service="intune"]')!
  expect(card.textContent).toContain("Sign-in permissions missing")
  expect(card.textContent).not.toContain("Restore permissions missing")
  expect(card.textContent).not.toContain("Restore needs:")
  expect((await expandService("intune")).querySelector("[data-permission-routes]")?.textContent).toContain("Organization.Read.All")
})

it("shows a Conditional Access problem on its own row when Entra ID is off", async () => {
  const report = healthFixture()
  report.coverage = [{ service: "entra", folders: ["ConditionalAccessPolicies"], readable: [] }]
  mocks.check.mockResolvedValue(report)
  await render()
  expect(container.querySelector('[data-service="conditionalAccess"]')?.textContent).toContain("Needs access")
  expect(container.querySelector('[data-service="entra"] > div:first-child')?.textContent).not.toContain("Needs access")
})

it("offers the tenant's shared permission packs once per service when multiple areas lack access", async () => {
  const report = restoreGapFixture()
  report.clientId = TENUVAULT_CLIENT_ID
  report.services.find(service => service.id === "intune")!.missing.push("User.Read")
  mocks.tenants = [{ id: 1, name: "Contoso", credentials: { tenantId: HEALTH_TENANT, appId: TENUVAULT_CLIENT_ID } }]
  mocks.check.mockResolvedValue(report)
  await render()
  const panel = await expandService("intune")
  expect(panel.querySelectorAll(`a[href="/portal/settings?section=signin#sign-in-${HEALTH_TENANT}"]`)).toHaveLength(1)
  expect(panel.textContent).toContain("User.Read")
  expect(panel.textContent).not.toContain("Add in the app")
})

it.each(["notVerified", "partly"] as const)("names exactly what the %s backup could not read", async state => {
  const report = healthScene("cause-notRead")
  report.services[0]!.verified.state = state
  mocks.check.mockResolvedValue(report)
  await render()
  expect(container.textContent).toContain(`The backup on ${healthDate("2026-11-15T10:00:00Z")} with your sign-in could not read: ConfigurationPolicies.`)
  expect(container.textContent).not.toContain("Not verified by the last backup")
})

it("reloads on activation after the same tenant switches account and hides the previous verification while loading", async () => {
  await render()
  expect(container.textContent).toContain("with your sign-in")
  await render(createElement(ServicesSettings, { active: false }))
  let resolve!: (report: ReturnType<typeof healthFixture>) => void
  mocks.check.mockReturnValue(new Promise(done => { resolve = done }))
  await render(createElement(ServicesSettings, { active: true }))
  expect(mocks.check).toHaveBeenCalledTimes(2)
  expect(container.textContent).not.toContain("with your sign-in")
  const next = restoreGapFixture()
  await act(async () => resolve(next))
  expect(container.textContent).not.toContain("with your sign-in")
  expect(container.textContent).toContain("Not verified by a recent backup")
})

it("refreshes a changed account while active and drops the pending previous account answer", async () => {
  let resolve!: (report: ReturnType<typeof healthFixture>) => void
  mocks.check.mockReturnValue(new Promise(done => { resolve = done }))
  await render()
  const next = healthScene("graph-signInNeeded")
  next.services.forEach(service => { service.verified = { state: "noBackup", notVerified: [] }; service.areas.forEach(area => { area.verified = service.verified }) })
  mocks.check.mockResolvedValue(next)
  await act(async () => mocks.changed!(HEALTH_TENANT))
  await act(async () => resolve(healthFixture()))
  expect(mocks.check).toHaveBeenCalledTimes(2)
  expect(container.textContent).toContain("Sign-in needed")
  expect(container.textContent).not.toContain("Verified by the last backup")
})

it("reloads when the connected client ID changes within a tenant", async () => {
  await render()
  const next = { ...healthFixture(), clientId: "replacement" }
  mocks.tenants = [{ id: 1, name: "Contoso", credentials: { tenantId: HEALTH_TENANT, appId: "replacement" } }]
  mocks.check.mockResolvedValue(next)
  await render()
  expect(mocks.check).toHaveBeenCalledTimes(2)
})

const storageExpectations = {
  healthy: "Storage token acquired. This does not verify write access to your storage account. Run a backup to prove files can be written.",
  local: "Backups stay on this computer. No storage token is needed. A backup proves files can be written to the selected folder.",
  notChecked: "Storage token not checked yet.",
  unknown: "Microsoft refused the storage token check for an unknown reason.",
  signInNeeded: "Storage sign-in needed.",
  mfaRequired: "Microsoft requires MFA or another challenge for the storage token.",
  blockedByConditionalAccess: "Conditional Access blocked the storage token.",
  consentMissing: "Permission or admin consent for the storage token is missing.",
  registrationNotFoundInTenant: "App registration not found in this tenant during the storage token check.",
  registrationMisconfigured: "The app registration is not configured for the storage sign-in.",
  applicationDisabled: "The enterprise application is disabled for the storage sign-in.",
  servicePrincipalMissing: "The enterprise application is missing for the storage sign-in.",
  notAssigned: "Your account is not assigned to the storage sign-in application.",
  accountDisabled: "Your account is disabled for the storage sign-in.",
  accountLockedOrBlocked: "Your account is locked or Microsoft blocked the storage sign-in address.",
  wrongTenantOrAccount: "The tenant or account for the storage token does not match.",
  throttled: "Microsoft asked TenuVault to slow down the storage token check.",
  unreachable: "Microsoft did not answer the storage token check.",
}
it.each(Object.entries(storageExpectations))("explains storage %s independently of Graph read access", async (state, expected) => {
  mocks.check.mockResolvedValue(healthScene(`storage-${state}`))
  await render()
  const storage = [...container.querySelectorAll("h3")].find(h => h.textContent === "Backup storage")!.parentElement!
  expect(storage.textContent).toContain(expected)
  expect(storage.textContent).not.toContain("what can be read")
  if (!["healthy", "local"].includes(state)) expect(storage.querySelector('a[href="/portal/settings?section=storage"]')).not.toBeNull()
})

it("shows the plain status when the Backup Reader covers a service and notes when the sign-in lacks access", async () => {
  const report = healthScene("entra-all-areas")
  const folder = "Entra IDSecureScoreControlStates"
  mocks.check.mockResolvedValue({
    ...report,
    readerReadableServices: ["entra", "intune"],
    coverage: [
      { service: "entra", folders: [folder], readable: [] },
      { service: "intune", folders: ["DeviceConfigurations"], readable: ["DeviceConfigurations"] },
    ],
  })
  await render()
  const entra = container.querySelector('[data-service="entra"]')!
  const intune = container.querySelector('[data-service="intune"]')!
  expect(entra.textContent).not.toContain("Needs access")
  expect(entra.textContent).toContain("Scheduled backups can read this service with the Backup Reader. Your sign-in can't read it.")
  expect(intune.textContent).not.toContain("Needs access")
  expect(intune.textContent).not.toContain("Your sign-in can't read it.")
})

it("clears Needs access from Settings after permissions are added and checked again", async () => {
  const report = healthScene("entra-all-areas")
  const folder = "Entra IDSecureScoreControlStates"
  mocks.check.mockResolvedValue({ ...report, coverage: [{ service: "entra", folders: [folder], readable: [] }] })
  await render()
  const entra = container.querySelector('[data-service="entra"]')!
  expect(entra.textContent).toContain("Needs access")
  mocks.check.mockResolvedValue({ ...report, coverage: [{ service: "entra", folders: [folder], readable: [folder] }] })
  await click("Check again")
  expect(mocks.check).toHaveBeenLastCalledWith(HEALTH_TENANT, true)
  expect(entra.textContent).not.toContain("Needs access")
})

it("defaults Services and permissions to the selected sidebar tenant when no query tenant is passed", async () => {
  const second = "22222222-2222-2222-2222-222222222222"
  mocks.tenants = [tenant(HEALTH_TENANT, "Contoso"), tenant(second, "Fabrikam")]
  mocks.selectedTenant = mocks.tenants[1]
  mocks.check.mockResolvedValue({ ...healthFixture(), tenantId: second })
  await render()
  expect(mocks.check).toHaveBeenCalledWith(second)
  expect(container.textContent).toContain("Fabrikam")
  expect(container.querySelector<HTMLSelectElement>("select")?.value).toBe(second)
})

it("reapplies an explicit tenant query when reopening the same service link after a dropdown override", async () => {
  const second = "22222222-2222-2222-2222-222222222222"
  mocks.tenants = [tenant(HEALTH_TENANT, "Contoso"), tenant(second, "Fabrikam")]
  mocks.selectedTenant = mocks.tenants[0]
  mocks.check.mockImplementation(async (tenantId: string) => ({ ...healthFixture(), tenantId }))
  const link = `/portal/settings?section=services&tenant=${HEALTH_TENANT}#service-entra`
  const router = createMemoryRouter([{ path: "/portal/settings", element: createElement(ServicesSettings) }], { initialEntries: [link] })
  await act(async () => { root.render(createElement(QueryClientProvider, { client }, createElement(RouterProvider, { router }))) })
  const select = () => container.querySelector<HTMLSelectElement>("select")!
  expect(select().value).toBe(HEALTH_TENANT)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select(), second)
    select().dispatchEvent(new Event("change", { bubbles: true }))
  })
  expect(select().value).toBe(second)
  await act(async () => { await router.navigate(link) })
  expect(select().value).toBe(HEALTH_TENANT)
  expect(mocks.check).toHaveBeenLastCalledWith(HEALTH_TENANT)
})
