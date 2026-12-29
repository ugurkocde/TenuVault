import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.hoisted(() => vi.stubGlobal("__TV_LAB_EXPANDED_ENTRA__", true))
const fixture = vi.hoisted(() => ({
  licenseOpen: vi.fn(async () => undefined), check: vi.fn(), connection: vi.fn(), consent: vi.fn(), plan: vi.fn(),
}))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: {
  license: { open: fixture.licenseOpen }, services: { cancelAddition: vi.fn(async () => undefined) }, health: { check: fixture.check },
  auth: { refreshRestoreAccess: vi.fn(async () => {}), connection: fixture.connection, restorePackConsent: fixture.consent, packConsentPlan: fixture.plan },
} }))
vi.mock("@desktop/lib/plan-dialog", () => ({ showFeaturePlanError: vi.fn() }))

import { CONNECTION_WRITE_REFUSED, TENUVAULT_CLIENT_ID } from "../../src/shared/tenant-connection"
import { typeForFolder } from "../../src/shared/intune/registry"
import { servicePack } from "../../src/shared/services/permission-packs"
import { COMPANION_DEADLINE_MS, RestoreWizard } from "../../src/portal/components/backup/restore-wizard"

const roots: Root[] = []
beforeEach(() => {
  fixture.check.mockReset().mockResolvedValue({ tenantId: "tenant", clientId: "app", granted: null, services: [] })
  fixture.connection.mockReset()
  fixture.consent.mockReset()
  fixture.plan.mockReset().mockResolvedValue({ packs: [] })
})
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// Two configuration profiles in one backup, so selecting several is possible on Pro.
const contents = { content: { groups: [{ folder: "DeviceConfigurations", label: "configuration profile", area: "Devices", policies: [{ path: "DeviceConfigurations/a.json", displayName: "Profile A" }, { path: "DeviceConfigurations/b.json", displayName: "Profile B" }] }] } }
const preview = { items: [{ path: "DeviceConfigurations/a.json", name: "Profile A" }, { path: "DeviceConfigurations/b.json", name: "Profile B" }] }

async function renderItems(community: boolean, appId = "app"): Promise<HTMLDivElement> {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => Response.json(String(input).endsWith("/api/list-backup-contents") ? contents : String(input).endsWith("/api/restore-preview") ? preview : {})))
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, createElement(MemoryRouter, null, createElement(RestoreWizard, {
    tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId, clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 2, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-1", community, canCopyToTenants: false, copyCandidates: [],
  })))))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  // Open the group so each item's checkbox shows.
  const group = [...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find((button) => button.textContent?.includes("Configuration profile"))!
  await act(async () => group.click())
  return container
}

const buttonNamed = (container: HTMLElement, text: string) => [...container.querySelectorAll<HTMLButtonElement>("button:not([role=tab])")].find((button) => button.textContent?.startsWith(text))
const itemBoxes = (container: HTMLElement) => [...container.querySelectorAll<HTMLButtonElement>('ul [role="checkbox"]')]
const selectedCount = (container: HTMLElement) => container.textContent?.match(/(\d+) of 2 selected/)?.[1]

it("offers the TenuVault app pack before confirmation and enables restore only after verification", async () => {
  const health = (access: "backup" | "restore") => ({ tenantId: "tenant", clientId: TENUVAULT_CLIENT_ID,
    granted: ["DeviceManagementConfiguration.Read.All"], services: [{ id: "intune", enabled: true, areas: [], access }] })
  fixture.check.mockResolvedValue(health("backup"))
  fixture.connection.mockResolvedValue({ clientId: TENUVAULT_CLIENT_ID, graphScopes: [] })
  fixture.consent.mockResolvedValueOnce({ status: "handoff", url: "https://example.test/approval", message: "Approve Intune restore" })
  fixture.consent.mockImplementationOnce(async () => {
    fixture.check.mockResolvedValue(health("restore"))
    fixture.connection.mockResolvedValue({ clientId: TENUVAULT_CLIENT_ID, graphScopes: servicePack("intune", "restore").scopes })
    return { status: "verified" }
  })
  const container = await renderItems(false, TENUVAULT_CLIENT_ID)
  expect(itemBoxes(container).every(box => box.disabled)).toBe(true)
  expect(buttonNamed(container, "Next")?.disabled).toBe(true)
  const method = container.querySelector<HTMLSelectElement>("select")!
  expect(method.value).toBe("copy")
  await act(async () => {
    method.value = "replace"
    method.dispatchEvent(new Event("change", { bubbles: true }))
  })
  expect(itemBoxes(container).every(box => box.disabled)).toBe(true)
  expect(buttonNamed(container, "Next")?.disabled).toBe(true)
  await act(async () => buttonNamed(container, "Add access")!.click())
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect([...dialog.querySelectorAll("option")].map(option => option.value)).toEqual(["intune-restore"])
  await act(async () => buttonNamed(dialog, "Send to my admin")!.click())
  expect(buttonNamed(dialog, "Copy link")).toBeDefined()
  expect(fixture.consent).toHaveBeenNthCalledWith(1, "tenant", "intune", "handoff")
  await act(async () => buttonNamed(dialog, "Check again")!.click())
  expect(fixture.consent).toHaveBeenNthCalledWith(2, "tenant", "intune", "check")
  expect(buttonNamed(container, "Add access")).toBeUndefined()
  await act(async () => buttonNamed(container, "Select all")!.click())
  expect(buttonNamed(container, "Next")?.disabled).toBe(false)
})

it("shows missing permissions and repairs the existing registration before checking again", async () => {
  fixture.check.mockResolvedValueOnce({ tenantId: "tenant", clientId: "app", granted: ["DeviceManagementConfiguration.Read.All"], services: [] })
    .mockResolvedValueOnce({ tenantId: "tenant", clientId: "app", granted: ["DeviceManagementConfiguration.ReadWrite.All"], services: [] })
  const container = await renderItems(false)
  expect(container.textContent).toContain("DeviceManagementConfiguration.ReadWrite.All")
  expect(container.querySelector("[data-permission-routes]")?.textContent).toContain("Registration in Entra")
  expect(itemBoxes(container).every(box => box.disabled)).toBe(true)
  await act(async () => buttonNamed(container, "Check again")!.click())
  expect(fixture.check).toHaveBeenLastCalledWith("tenant", true)
  expect(container.querySelector("[data-permission-routes]")).toBeNull()
})

it("uses the singular for one new copy", async () => {
  const container = await renderItems(false)
  await act(async () => itemBoxes(container)[0]!.click())
  await act(async () => buttonNamed(container, "Next")!.click())
  await act(async () => buttonNamed(container, "Review")!.click())
  expect(container.textContent).toContain("1 new copy")
})

it("names same-tenant copies with the prefix the admin chose", async () => {
  const container = await renderItems(false)
  await act(async () => itemBoxes(container)[0]!.click())
  await act(async () => buttonNamed(container, "Next")!.click())
  const input = container.querySelector<HTMLInputElement>("#restore-copy-prefix")!
  expect(input.value).toBe("[Restored]")
  const type = async (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await type("  ")
  expect(buttonNamed(container, "Review")!.disabled).toBe(true)
  expect(container.textContent).toContain("Enter a prefix")
  // The list of steps must not lead around the check.
  const reviewStep = [...container.querySelectorAll<HTMLButtonElement>('ol[aria-label="Restore steps"] button')].find(button => button.textContent?.includes("Review"))!
  expect(reviewStep.disabled).toBe(true)
  await type("[Prod restore]")
  expect(buttonNamed(container, "Review")!.disabled).toBe(false)
  await act(async () => buttonNamed(container, "Review")!.click())
  expect(container.textContent).toContain('Copies named "[Prod restore] ..."')
  const restoreButton = [...container.querySelectorAll("button")].find(button => button.textContent?.trim() === "Restore 1 item")!
  await act(async () => restoreButton.click())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  const restore = vi.mocked(fetch).mock.calls.map(([url, init]) => [String(url), JSON.parse(String(init?.body ?? "{}"))] as const)
    .find(([url, body]) => url === "/api/restore-backup" && !body.approvalAction)
  expect(restore?.[1]).toMatchObject({ mode: "copy", prefix: "[Prod restore]" })
})

it("sends no prefix when replacing in place", async () => {
  const container = await renderItems(false)
  await act(async () => itemBoxes(container)[0]!.click())
  await act(async () => buttonNamed(container, "Next")!.click())
  const replace = container.querySelector<HTMLInputElement>('input[name="restore-mode"]:not(:checked)')!
  await act(async () => replace.click())
  expect(container.querySelector("#restore-copy-prefix")).toBeNull()
})

it("reads access policies only at the review step", async () => {
  const container = await renderItems(false)
  const requests = () => vi.mocked(fetch).mock.calls.filter(([url, init]) => String(url) === "/api/restore-backup" && JSON.parse(String(init?.body)).approvalAction === "detect")
  expect(requests()).toHaveLength(0)
  await act(async () => buttonNamed(container, "Select all")!.click())
  await act(async () => buttonNamed(container, "Next")!.click())
  expect(requests()).toHaveLength(0)
  await act(async () => buttonNamed(container, "Review")!.click())
  expect(container.textContent).toContain("2 new copies")
  expect(requests()).toHaveLength(1)
  expect(JSON.parse(String(requests()[0]![1]?.body))).toMatchObject({ approvalAction: "detect" })
})

it.each([
  { action: undefined, partial: true, error: "Outcome unknown.", uncertain: true, blocked: false },
  { action: "skipped", partial: false, error: "Choose a sign-in method before restoring.", uncertain: false, blocked: false },
  { action: undefined, partial: false, error: "Choose a sign-in method before restoring.", uncertain: false, blocked: true },
])("shows uncertainty only after a possible write ($error, blocked at dispatch: $blocked)", async ({ action, partial, error, uncertain, blocked }) => {
  const path = "backup-1/NamedLocations/corporate.json"
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (url.endsWith("/api/list-backup-contents")) return Response.json({ content: { groups: [{ folder: "NamedLocations", label: "named location", area: "Conditional Access", policies: [{ path, displayName: "Corporate networks" }] }] } })
    if (url.endsWith("/api/restore-preview")) return Response.json({ items: [{ path, name: "Corporate networks" }] })
    if (body.approvalAction === "detect") return Response.json({ enabled: false })
    if (url.endsWith("/api/restore-backup")) {
      if (blocked) return Response.json({ error, code: CONNECTION_WRITE_REFUSED }, { status: 403 })
      return Response.json({ details: { results: [{ path, success: false, action, partial, retryable: false, policyId: uncertain ? "location-id" : undefined, error }] } })
    }
    return Response.json({})
  }))
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
    tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 1, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-1", community: false, canCopyToTenants: false, copyCandidates: [],
  }))))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  for (const label of ["Select all", "Next", "Review", "Restore 1 item"]) {
    const button = [...container.querySelectorAll("button")].find(button => button.textContent?.trim().startsWith(label))
    expect(button?.disabled, label).toBe(false)
    await act(async () => button!.click())
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  }
  expect(container.textContent).toContain(error)
  expect(container.textContent?.includes("Check and repair it in the Microsoft Entra admin center.")).toBe(uncertain)
  expect(container.textContent?.includes("A write may already have completed.")).toBe(uncertain)
  expect(container.textContent?.includes("Outcome unknown")).toBe(uncertain)
})

async function renderPartialBackup(
  service: "intune" | "entra",
  files: Array<{ folder: string; name: string; error?: true; blocker?: string }>,
) {
  const policies = files.map(item => ({ ...item, path: `backup-1/${item.folder}/contoso.json` }))
  const metadata = { Status: "CompletedWithWarnings", FailedTypes: ["MdmEnrollmentPolicies"], Outcomes: [{ Folder: "MdmEnrollmentPolicies", Outcome: "failed" }] }
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith("/api/list-backup-contents")) return Response.json({ content: { metadata, groups: policies.map(item => ({
      folder: item.folder, label: item.name, area: "Policies", policies: [{ path: item.path, displayName: item.name }],
    })) } })
    if (url.endsWith("/api/restore-preview")) return Response.json({ items: policies.map(item => ({
      path: item.path, name: item.name, blocker: item.blocker, ...(item.error && { live: "error", blocker: "The backup file could not be read." }),
    })) })
    return Response.json({})
  }))
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
    tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: metadata.Status, totalPolicies: files.length, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-1", service, community: false, canCopyToTenants: false, copyCandidates: [],
  }))))
  return container
}

it("shows a live enrollment group blocker and excludes the token from restore", async () => {
  const container = await renderPartialBackup("intune", [{ folder: "AppleAutomatedEnrollment", name: "Enrollment", blocker: "In place only" }])
  const method = container.querySelector<HTMLSelectElement>("select")!
  await act(async () => {
    method.value = "replace"
    method.dispatchEvent(new Event("change", { bubbles: true }))
  })
  await act(async () => buttonNamed(container, "Select all")!.click())
  await act(async () => buttonNamed(container, "Next")!.click())
  const replaceBlocker = 'Enrollment group "Pilot Devices" was not found. Restore it in Entra.'
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith("/api/restore-preview")) return Response.json({})
    const body = JSON.parse(String(init?.body))
    expect(body).toMatchObject({ live: true, assignments: false })
    return Response.json({ items: [{ path: body.paths[0], live: "changed", replaceBlocker }] })
  })
  await act(async () => buttonNamed(container, "Review")!.click())
  expect(container.textContent).toContain(replaceBlocker)
  expect([...container.querySelectorAll("button")].find(button => button.textContent?.trim() === "Restore 0 items")?.disabled).toBe(true)
  await act(async () => [...container.querySelectorAll("button")].find(button => button.textContent?.trim() === "Options")!.click())
  const assignments = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(input => input.closest("label")?.textContent?.includes("Restore assignments"))!
  await act(async () => assignments.click())
  expect(assignments.checked).toBe(true)
})

it("keeps the separate enrollment review available when no items support bulk restore", async () => {
  fixture.check.mockResolvedValue({ tenantId: "tenant", clientId: "app", granted: ["Policy.Read.All"], services: [] })
  const container = await renderPartialBackup("entra", [{ folder: "MamEnrollmentPolicies", name: "Enrollment", blocker: "Review separately" }])
  await act(async () => buttonNamed(container, "Enrollment")!.click())
  expect(buttonNamed(container, "Review this configuration")).toBeDefined()
  expect(buttonNamed(container, "Next")?.disabled).toBe(true)
  expect(container.textContent).not.toContain("Nothing in this backup can be restored here yet.")
  expect(fixture.consent).not.toHaveBeenCalled()
})

it("explains backup-only readiness and why Next is disabled", async () => {
  const container = await renderPartialBackup("entra", [
    { folder: "DeviceRegistrationPolicy", name: "Contoso device registration policy" },
    { folder: "AuthenticationMethodsPolicy", name: "Contoso authentication methods policy" },
  ])
  expect(container.textContent).toContain("Backup only. Restore of this item type comes in a later version")
  expect(container.textContent).not.toContain("Retry loading the backup")
  expect(container.textContent).toContain("Nothing in this backup can be restored here yet.")
  expect(buttonNamed(container, "Next")?.disabled).toBe(true)
})

it("shows the recorded limitation for a metadata-only backup item", async () => {
  const folder = "ApplePushCertificate"
  const container = await renderPartialBackup("intune", [{ folder, name: "Apple MDM push certificate" }])
  expect(container.querySelector("details")?.textContent).toContain(`Backup only. ${typeForFolder(folder)!.limitation}`)
})

it.each([
  ["intune", "DeviceConfigurations"],
  ["entra", "ConditionalAccessPolicies"],
] as const)("continues with a saved %s item in a backup with a failed type", async (service, folder) => {
  const container = await renderPartialBackup(service, [
    { folder, name: "Contoso saved policy" },
    { folder: service === "intune" ? "CompliancePolicies" : "NamedLocations", name: "Contoso unreadable file", error: true },
  ])
  expect(container.textContent).toContain("The backup completed with warnings.")
  expect(container.textContent).toContain("Readiness unavailable. Retry loading the backup.")
  await act(async () => buttonNamed(container, "Select all")!.click())
  expect(container.textContent).toContain("1 of 2 selected")
  expect(buttonNamed(container, "Next")?.disabled).toBe(false)
  await act(async () => buttonNamed(container, "Next")!.click())
  expect(buttonNamed(container, "Review")).toBeDefined()
})

describe("restore wizard item selection", () => {
  it("shows Select all on Community as a marked plan option that explains the plan instead of selecting", async () => {
    const container = await renderItems(true)
    const selectAll = buttonNamed(container, "Select all")!
    expect(selectAll).toBeDefined()
    expect(selectAll.textContent).toBe("Select allPro")
    expect(selectAll.getAttribute("aria-disabled")).toBe("true")
    expect(selectAll.title).toBe("Restoring several items at once: included in TenuVault Pro and Enterprise. Upgrade on the License page.")
    await act(async () => selectAll.click())
    expect(selectedCount(container)).toBe("0")
    expect(document.body.textContent).toContain("Included in TenuVault Pro and Enterprise")
    // Per group selection stays a Pro control.
    expect(container.querySelector('[aria-label="Select all configuration profile"]')).toBeNull()
  })

  it("keeps single item restore on Community exactly as before: one item at a time, Next enabled", async () => {
    const container = await renderItems(true)
    expect(container.textContent).toContain("Community restores one item at a time.")
    const [first, second] = itemBoxes(container)
    expect(first!.disabled).toBe(false)
    expect(second!.disabled).toBe(false)
    await act(async () => first!.click())
    expect(selectedCount(container)).toBe("1")
    await act(async () => second!.click())
    // Selecting a second item replaces the first.
    expect(selectedCount(container)).toBe("1")
    expect(second!.getAttribute("aria-checked")).toBe("true")
    expect(first!.getAttribute("aria-checked")).toBe("false")
    expect(buttonNamed(container, "Next")!.disabled).toBe(false)
  })

  it("leaves Pro unchanged: Select all selects every item, with Clear and per group selection", async () => {
    const container = await renderItems(false)
    const selectAll = buttonNamed(container, "Select all")!
    expect(selectAll.textContent).toBe("Select all")
    expect(selectAll.getAttribute("aria-disabled")).toBeNull()
    expect(container.querySelector('[aria-label="Select all configuration profile"]')).not.toBeNull()
    await act(async () => selectAll.click())
    expect(selectedCount(container)).toBe("2")
    await act(async () => buttonNamed(container, "Clear")!.click())
    expect(selectedCount(container)).toBe("0")
  })
})

it("reloads the open approval list after consecutive restores with the same result count", async () => {
  const container = await renderItems(false)
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
  let runs = 0
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (url.endsWith("/api/list-backup-contents")) return Response.json(contents)
    if (url.endsWith("/api/restore-preview")) return Response.json(preview)
    if (body.approvalAction === "detect") return Response.json({ enabled: true })
    if (body.approvalAction === "list") return Response.json({ records: Array.from({ length: runs }, (_, index) => ({ id: String(index), label: `Request ${index + 1}`, operation: "create", status: "needsApproval", stepNumber: 1, totalSteps: 1, canComplete: true })) })
    if (url.endsWith("/api/restore-backup")) {
      runs++
      return Response.json({ success: true, details: { results: body.selectedPolicies.map((item: { path: string }) => ({ path: item.path, success: false, approval: { kind: "pending", code: String(runs) }, approvalState: "submitted", error: "Submitted for approval" })) } })
    }
    return Response.json({})
  })
  vi.stubGlobal("fetch", fetcher)
  for (let run = 1; run <= 2; run++) {
    await act(async () => buttonNamed(container, "Select all")!.click())
    await act(async () => buttonNamed(container, "Next")!.click())
    await act(async () => buttonNamed(container, "Review")!.click())
    if (run === 1) await act(async () => buttonNamed(container, "Waiting for approval")!.click())
    fetcher.mockClear()
    await act(async () => buttonNamed(container, " Restore 2 items")!.click())
    expect(runs).toBe(run)
    expect(container.textContent).toContain(`Request ${run}`)
    const lists = fetcher.mock.calls.filter(([, init]) => JSON.parse(String(init?.body ?? "{}")).approvalAction === "list")
    expect(lists).toHaveLength(1)
    expect(JSON.parse(String(lists[0]![1]?.body)).refresh).toBe(false)
    if (run === 1) await act(async () => buttonNamed(container, "Restore more items")!.click())
  }
})

it("disables a backup-only Entra row even when preview provides no blocker", async () => {
  const path = "backup-1/DeviceRegistrationPolicy/registration.json"
  const fetcher = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/api/list-backup-contents")) return Response.json({ content: { groups: [
      { folder: "DeviceRegistrationPolicy", label: "Device registration policy", area: "Tenant settings", policies: [{ path }] },
    ] } })
    if (String(input).endsWith("/api/restore-preview")) return Response.json({ items: [{ path, name: "Contoso device registration" }] })
    return Response.json({})
  })
  vi.stubGlobal("fetch", fetcher)
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
    service: "entra", tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 1, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-1", community: false, canCopyToTenants: false, copyCandidates: [],
  }))))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  await act(async () => buttonNamed(container, "Device registration policy")!.click())
  expect(itemBoxes(container).at(0)?.disabled).toBe(true)
  expect(container.textContent).toContain("Restore of this item type comes in a later version")
  expect(buttonNamed(container, "Review this configuration")).toBeUndefined()
  expect(buttonNamed(container, "Next")?.disabled).toBe(true)
  expect(fetcher.mock.calls.some(([url]) => String(url).endsWith("/api/restore-configuration"))).toBe(false)
})

it("limits restore lists and preview reads to the selected service", async () => {
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/api/list-backup-contents")) return Response.json({ content: { groups: [
      ...contents.content.groups,
      { folder: "Organization", label: "Organization", area: "Tenant settings", policies: [{ path: "Organization/o.json", displayName: "Tenant organization" }] },
    ] } })
    if (String(input).endsWith("/api/restore-preview")) {
      expect(JSON.parse(String(init?.body)).paths).toEqual(["Organization/o.json"])
      return Response.json({ items: [{ path: "Organization/o.json", name: "Tenant organization" }] })
    }
    return Response.json({})
  })
  vi.stubGlobal("fetch", fetcher)
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container); roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
    service: "entra", tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-1", timestamp: "2026-11-15T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 3, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-1", community: false, canCopyToTenants: false, copyCandidates: [],
  }))))
  expect(container.textContent).toContain("Organization")
  expect(container.textContent).not.toContain("Configuration profile")
  const group = container.querySelector<HTMLButtonElement>('button[aria-expanded]')!
  await act(async () => group.click())
  expect(container.textContent).toContain("Tenant organization")
  expect(container.textContent).not.toContain("Profile A")
})

it("lists and previews a mixed backup's verified large companion under its own backup ID", async () => {
  const path = "backup-large-1/Groups/g.json"
  const limitation = typeForFolder("Groups")!.limitation
  const companion = { content: { groups: [{ folder: "Groups", label: "group", area: "Entra ID", limitation, policies: [{ path, displayName: "Team" }] }] } }
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (String(input).endsWith("/api/list-backup-contents")) return Response.json(body.backupId === "backup-large-1" ? companion : contents)
    if (String(input).endsWith("/api/restore-preview")) return Response.json(body.backupId === "backup-large-1" ? { items: [{ path, blocker: limitation }] } : preview)
    return Response.json({})
  })
  vi.stubGlobal("fetch", fetcher)
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
    tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-1", companionId: "backup-large-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 3, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-1", community: false, canCopyToTenants: false, copyCandidates: [],
  }))))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  const calls = (route: string) => fetcher.mock.calls.filter(([url]) => String(url).endsWith(route)).map(([, init]) => JSON.parse(String(init?.body)))
  expect(calls("/api/list-backup-contents").map(body => body.backupId).sort()).toEqual(["backup-1", "backup-large-1"])
  expect(calls("/api/restore-preview").find(body => body.paths.includes(path))?.backupId).toBe("backup-large-1")
  await act(async () => buttonNamed(container, "Group")!.click())
  const row = buttonNamed(container, "Review this group")!.closest("li")
  expect(row?.textContent).toContain("Team")
  expect(row?.textContent).toContain("Groups are restored one at a time in a review step.")
})

it("keeps the ordinary items restorable when the linked large backup cannot be read", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (String(input).endsWith("/api/list-backup-contents")) return body.backupId === "backup-large-1" ? Response.json({ error: "This large backup has no readable inventory yet." }, { status: 409 }) : Response.json(contents)
    if (String(input).endsWith("/api/restore-preview")) return Response.json(preview)
    return Response.json({})
  }))
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
    tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-1", companionId: "backup-large-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 3, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-1", community: false, canCopyToTenants: false, copyCandidates: [],
  }))))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(container.textContent).toContain("Configuration profile")
  expect(container.textContent).toContain("The linked large backup with this run's directory objects could not be read")
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Linked backup items could not be loaded.")
})

it("keeps the ordinary items when the linked large backup lists but cannot be previewed", async () => {
  const companion = { content: { groups: [{ folder: "Groups", label: "group", area: "Entra ID", policies: [{ path: "backup-large-1/Groups/g.json", displayName: "Team" }] }] } }
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (String(input).endsWith("/api/list-backup-contents")) return Response.json(body.backupId === "backup-large-1" ? companion : contents)
    if (String(input).endsWith("/api/restore-preview")) return body.backupId === "backup-large-1" ? Response.json({ error: "Storage access denied." }, { status: 403 }) : Response.json(preview)
    return Response.json({})
  }))
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
    tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-1", companionId: "backup-large-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 3, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-1", community: false, canCopyToTenants: false, copyCandidates: [],
  }))))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(container.textContent).toContain("Configuration profile")
  expect(container.textContent).not.toContain("Team")
  expect(container.textContent).toContain("The linked large backup with this run's directory objects could not be read")
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Linked backup items could not be loaded.")
})

it("shows no inventory paging for a companion whose items the service filter hides", async () => {
  const companion = { largePage: 0, hasMore: true, content: { groups: [{ folder: "Groups", label: "group", area: "Entra ID", count: 5000, policies: [{ path: "backup-large-1/Groups/g.json", displayName: "Team" }] }] } }
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (String(input).endsWith("/api/list-backup-contents")) return Response.json(body.backupId === "backup-large-1" ? companion : contents)
    if (String(input).endsWith("/api/restore-preview")) return Response.json(preview)
    return Response.json({})
  }))
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
    tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-1", companionId: "backup-large-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 3, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-1", community: false, canCopyToTenants: false, copyCandidates: [], service: "intune",
  }))))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(container.textContent).toContain("Configuration profile")
  expect(container.textContent).not.toContain("Inventory page")
})

it("shows the chosen backup's items while its linked large backup is still loading", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (String(input).endsWith("/api/list-backup-contents")) return body.backupId === "backup-large-1" ? new Promise<Response>(() => {}) : Response.json(contents)
    if (String(input).endsWith("/api/restore-preview")) return Response.json(preview)
    return Response.json({})
  }))
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
    tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-1", companionId: "backup-large-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 3, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-1", community: false, canCopyToTenants: false, copyCandidates: [],
  }))))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(container.textContent).toContain("Configuration profile")
})

it("finds directory objects on every page and lists them for review, not selection", async () => {
  const companion = { largePage: 0, hasMore: true, content: { groups: [{ folder: "Groups", label: "group", area: "Entra ID", count: 5000, policies: [{ path: "backup-large-1/Groups/g.json", displayName: "Team" }] }] } }
  const searches: any[] = []
  let failing = false
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (String(input).endsWith("/api/list-backup-contents")) {
      if (body.largeFolder) {
        searches.push(body)
        if (failing) return Response.json({ error: "Storage unavailable." }, { status: 500 })
        return Response.json({ count: 5000, next: null, items: [{ id: "g", name: "Team" }, { id: "far", name: "Team Berlin" }] })
      }
      return Response.json(body.backupId === "backup-large-1" ? companion : contents)
    }
    if (String(input).endsWith("/api/restore-preview")) return Response.json(body.backupId === "backup-large-1" ? { items: [{ path: "backup-large-1/Groups/g.json", name: "Team" }] } : preview)
    return Response.json({})
  }))
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
    tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-1", companionId: "backup-large-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 3, counts: { Groups: 5000 }, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-1", community: false, canCopyToTenants: false, copyCandidates: [],
  }))))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  const search = async (value: string) => {
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)) })
  }
  await search("team")
  expect(searches).toMatchObject([{ backupId: "backup-large-1", largeFolder: "Groups", largePage: 0, largeSearch: "team" }])
  // The match already on this page is listed once.
  expect(itemBoxes(container).map(box => box.closest("label")!.querySelector("span span")!.textContent)).toEqual(["Team", "Team Berlin"])
  expect(itemBoxes(container).at(-1)!.disabled).toBe(true)
  await search("")
  expect(container.textContent).not.toContain("Team Berlin")
  failing = true
  await search("team")
  expect(container.textContent).toContain("Not every inventory page could be searched.")
  expect(container.textContent).toContain("Team")
})

it("keeps the chosen backup's items and selections when a later page of its linked large backup fails", async () => {
  const companion = { largePage: 0, hasMore: true, content: { groups: [{ folder: "Groups", label: "group", area: "Entra ID", count: 5000, policies: [{ path: "backup-large-1/Groups/g.json", displayName: "Team" }] }] } }
  let failSecond!: () => void
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (String(input).endsWith("/api/list-backup-contents")) {
      if (body.backupId !== "backup-large-1") return Response.json(contents)
      if (body.largePage === 0) return Response.json(companion)
      return new Promise<Response>((resolve) => { failSecond = () => resolve(Response.json({ error: "Storage access denied." }, { status: 403 })) })
    }
    if (String(input).endsWith("/api/restore-preview")) return Response.json(body.backupId === "backup-large-1" ? { items: [{ path: "backup-large-1/Groups/g.json", name: "Team" }] } : preview)
    return Response.json({})
  }))
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
    tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-1", companionId: "backup-large-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 3, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-1", community: false, canCopyToTenants: false, copyCandidates: [],
  }))))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(container.textContent).toContain(`Inventory page 1. Directory inventory in this backup: ${(5000).toLocaleString()} objects. Search covers all pages. Selection applies to the 3 items on this page.`)
  expect(container.textContent).toContain("Recovery readiness for 3 items on this page")
  expect(container.textContent).toContain("0 of 3 items on this page selected")
  await act(async () => buttonNamed(container, "Next page")!.click())
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  // The chosen backup's items show on page 2 while the linked large backup's page loads.
  const group = [...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find((button) => button.textContent?.includes("Configuration profile"))!
  await act(async () => group.click())
  await act(async () => itemBoxes(container)[0]!.click())
  expect(container.textContent).toContain("1 of 2 items on this page selected")
  // No page can be skipped while page 2 is loading.
  expect(buttonNamed(container, "Next page")!.disabled).toBe(true)
  expect(buttonNamed(container, "Previous page")!.disabled).toBe(true)
  await act(async () => { failSecond(); await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(container.textContent).toContain("The linked large backup with this run's directory objects could not be read")
  expect(container.textContent).toContain("Inventory page 2")
  expect(container.textContent).toContain("1 of 2 items on this page selected")
  // A page that cannot be read keeps Next page, so a readable later page stays reachable.
  expect(buttonNamed(container, "Next page")!.disabled).toBe(false)
  expect(buttonNamed(container, "Previous page")!.disabled).toBe(false)
})

it("counts a later page of its linked large backup that never answers as unreadable, so paging is not locked", async () => {
  const companion = { largePage: 0, hasMore: true, content: { groups: [{ folder: "Groups", label: "group", area: "Entra ID", count: 5000, policies: [{ path: "backup-large-1/Groups/g.json", displayName: "Team" }] }] } }
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (String(input).endsWith("/api/list-backup-contents")) {
      if (body.backupId !== "backup-large-1") return Response.json(contents)
      if (body.largePage === 0) return Response.json(companion)
      // The second page never answers; only an abort ends the request.
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))))
    }
    if (String(input).endsWith("/api/restore-preview")) return Response.json(body.backupId === "backup-large-1" ? { items: [{ path: "backup-large-1/Groups/g.json", name: "Team" }] } : preview)
    return Response.json({})
  }))
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
    tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-1", companionId: "backup-large-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 3, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-1", community: false, canCopyToTenants: false, copyCandidates: [],
  }))))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    await act(async () => buttonNamed(container, "Next page")!.click())
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(buttonNamed(container, "Previous page")!.disabled).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(COMPANION_DEADLINE_MS) })
  } finally { vi.useRealTimers() }
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(container.textContent).toContain("The linked large backup with this run's directory objects could not be read")
  expect(container.textContent).toContain("Configuration profile")
  expect(buttonNamed(container, "Previous page")!.disabled).toBe(false)
})

it("keeps later pages of its linked large backup reachable when the first page never answers", async () => {
  const second = { largePage: 1, hasMore: false, content: { groups: [{ folder: "Groups", label: "group", area: "Entra ID", count: 5001, policies: [{ path: "backup-large-1/Groups/g2.json", displayName: "Later team" }] }] } }
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (String(input).endsWith("/api/list-backup-contents")) {
      if (body.backupId !== "backup-large-1") return Response.json(contents)
      if (body.largePage === 1) return Response.json(second)
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))))
    }
    if (String(input).endsWith("/api/restore-preview")) return Response.json(body.backupId === "backup-large-1" ? { items: [{ path: "backup-large-1/Groups/g2.json", name: "Later team" }] } : preview)
    return Response.json({})
  }))
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
      tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
      backups: [{ id: "backup-1", companionId: "backup-large-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 3, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
      initialBackupId: "backup-1", community: false, canCopyToTenants: false, copyCandidates: [],
    }))))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    await act(async () => { await vi.advanceTimersByTimeAsync(COMPANION_DEADLINE_MS) })
  } finally { vi.useRealTimers() }
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(container.textContent).toContain("The linked large backup with this run's directory objects could not be read")
  expect(container.textContent).toContain("Inventory page 1.")
  await act(async () => buttonNamed(container, "Next page")!.click())
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(container.textContent).toContain("Inventory page 2")
  expect(container.textContent).toContain("Later team")
})

it("keeps Next page on an unreadable page reached by going back from the last page", async () => {
  const page = (largePage: number, hasMore: boolean) => ({ largePage, hasMore, content: { groups: [{ folder: "Groups", label: "group", area: "Entra ID", count: 12000, policies: [{ path: `backup-large-1/Groups/g${largePage}.json`, displayName: `Team ${largePage}` }] }] } })
  let secondPageReads = 0
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (String(input).endsWith("/api/list-backup-contents")) {
      if (body.backupId !== "backup-large-1") return Response.json(contents)
      // Page 2 reads once, then fails when the admin comes back to it.
      if (body.largePage === 1 && ++secondPageReads > 1) return Response.json({ error: "Storage access denied." }, { status: 403 })
      return Response.json(page(body.largePage, body.largePage < 2))
    }
    if (String(input).endsWith("/api/restore-preview")) return Response.json(body.backupId === "backup-large-1" ? { items: body.paths.map((path: string) => ({ path, name: path })) } : preview)
    return Response.json({})
  }))
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
    tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-1", companionId: "backup-large-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 3, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-1", community: false, canCopyToTenants: false, copyCandidates: [],
  }))))
  const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
  await settle()
  for (let step = 0; step < 2; step++) { await act(async () => buttonNamed(container, "Next page")!.click()); await settle() }
  expect(container.textContent).toContain("Inventory page 3")
  expect(buttonNamed(container, "Next page")!.disabled).toBe(true)
  await act(async () => buttonNamed(container, "Previous page")!.click())
  await settle()
  expect(container.textContent).toContain("Inventory page 2")
  expect(container.textContent).toContain("The linked large backup with this run's directory objects could not be read")
  expect(buttonNamed(container, "Next page")!.disabled).toBe(false)
})

it("offers no inventory paging after an unreadable companion page in a service view that hides every large type", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (String(input).endsWith("/api/list-backup-contents")) return body.backupId === "backup-large-1" ? Response.json({ error: "Storage unavailable." }, { status: 500 }) : Response.json(contents)
    if (String(input).endsWith("/api/restore-preview")) return Response.json(preview)
    return Response.json({})
  }))
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
    tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-1", companionId: "backup-large-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 3, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-1", community: false, canCopyToTenants: false, copyCandidates: [], service: "intune",
  }))))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(container.textContent).toContain("Configuration profile")
  expect(container.textContent).not.toContain("Inventory page")
})

it("keeps later pages of a chosen large backup reachable when its first page cannot be read", async () => {
  const second = { largePage: 1, hasMore: false, content: { groups: [{ folder: "Groups", label: "group", area: "Entra ID", count: 5001, policies: [{ path: "backup-large-1/Groups/g2.json", displayName: "Later team" }] }] } }
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (String(input).endsWith("/api/list-backup-contents")) return body.largePage === 1 ? Response.json(second) : Response.json({ error: "Inventory shard 0 is missing." }, { status: 500 })
    if (String(input).endsWith("/api/restore-preview")) return Response.json({ items: [{ path: "backup-large-1/Groups/g2.json", name: "Later team" }] })
    return Response.json({})
  }))
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
    tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-large-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 5001, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-large-1", community: false, canCopyToTenants: false, copyCandidates: [],
  }))))
  const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
  await settle()
  expect(container.textContent).toContain("Inventory shard 0 is missing.")
  expect(container.textContent).toContain("Inventory page 1. Search covers all pages. Selection applies to the 0 items on this page.")
  await act(async () => buttonNamed(container, "Next page")!.click())
  await settle()
  expect(container.textContent).toContain(`Inventory page 2. Directory inventory in this backup: ${(5001).toLocaleString()} objects. Search covers all pages. Selection applies to the 1 item on this page.`)
  expect(container.textContent).toContain("Recovery readiness for 1 item on this page")
  expect(container.textContent).toContain("0 of 1 item on this page selected")
  expect(container.textContent).toContain("Later team")
  expect(container.textContent).not.toContain("Inventory shard 0 is missing.")
})

it("keeps Previous page on an empty page after an unreadable last page of a chosen large backup", async () => {
  const page = (largePage: number) => ({ largePage, hasMore: true, content: { groups: [{ folder: "Groups", label: "group", area: "Entra ID", count: 10000, policies: [{ path: `backup-large-1/Groups/g${largePage}.json`, displayName: `Team ${largePage}` }] }] } })
  const empty = { largePage: 2, hasMore: false, content: { groups: [{ folder: "Groups", label: "group", area: "Entra ID", count: 10000, policies: [] }] } }
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (String(input).endsWith("/api/list-backup-contents")) return body.largePage === 1 ? Response.json({ error: "Inventory shard 1 is damaged." }, { status: 500 }) : Response.json(body.largePage === 2 ? empty : page(0))
    if (String(input).endsWith("/api/restore-preview")) return Response.json({ items: body.paths.map((path: string) => ({ path, name: path })) })
    return Response.json({})
  }))
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
    tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-large-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 10000, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-large-1", community: false, canCopyToTenants: false, copyCandidates: [],
  }))))
  const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
  await settle()
  for (let step = 0; step < 2; step++) { await act(async () => buttonNamed(container, "Next page")!.click()); await settle() }
  expect(container.textContent).toContain("Inventory page 3")
  expect(buttonNamed(container, "Next page")!.disabled).toBe(true)
  expect(buttonNamed(container, "Previous page")!.disabled).toBe(false)
})

it("returns a chosen ordinary backup to page 1 when it cannot be read on a later page of its linked large backup", async () => {
  const companion = (largePage: number) => ({ largePage, hasMore: true, content: { groups: [{ folder: "Groups", label: "group", area: "Entra ID", count: 10000, policies: [{ path: `backup-large-1/Groups/g${largePage}.json`, displayName: `Team ${largePage}` }] }] } })
  let ordinaryReads = 0
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (String(input).endsWith("/api/list-backup-contents")) {
      if (body.backupId === "backup-large-1") return Response.json(companion(body.largePage))
      // The chosen backup reads, fails once on page 2, then reads again.
      return ++ordinaryReads === 2 ? Response.json({ error: "Storage is busy." }, { status: 503 }) : Response.json(contents)
    }
    if (String(input).endsWith("/api/restore-preview")) return Response.json(body.backupId === "backup-large-1" ? { items: body.paths.map((path: string) => ({ path, name: path })) } : preview)
    return Response.json({})
  }))
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
    tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
    backups: [{ id: "backup-1", companionId: "backup-large-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 3, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
    initialBackupId: "backup-1", community: false, canCopyToTenants: false, copyCandidates: [],
  }))))
  const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
  await settle()
  await act(async () => buttonNamed(container, "Next page")!.click())
  await settle()
  await settle()
  expect(container.textContent).toContain("Inventory page 1")
  expect(container.textContent).toContain("Configuration profile")
})

it("counts a page of a chosen large backup that never answers as unreadable, so its later pages stay reachable", async () => {
  const second = { largePage: 1, hasMore: false, content: { groups: [{ folder: "Groups", label: "group", area: "Entra ID", count: 5001, policies: [{ path: "backup-large-1/Groups/g2.json", displayName: "Later team" }] }] } }
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (String(input).endsWith("/api/list-backup-contents")) {
      if (body.largePage === 1) return Response.json(second)
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))))
    }
    if (String(input).endsWith("/api/restore-preview")) return Response.json({ items: [{ path: "backup-large-1/Groups/g2.json", name: "Later team" }] })
    return Response.json({})
  }))
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    await act(async () => root.render(createElement(MemoryRouter, null, createElement(RestoreWizard, {
      tenant: { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "" }, storageAccountName: "tvlocal-tenant" },
      backups: [{ id: "backup-large-1", timestamp: "2026-10-16T02:00:00Z", type: "manual", status: "Completed", totalPolicies: 5001, scope: null, size: 1, duration: 4, changes: null, comparedWith: null }],
      initialBackupId: "backup-large-1", community: false, canCopyToTenants: false, copyCandidates: [],
    }))))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    await act(async () => { await vi.advanceTimersByTimeAsync(COMPANION_DEADLINE_MS) })
  } finally { vi.useRealTimers() }
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(container.textContent).toContain("This inventory page did not answer in time.")
  await act(async () => buttonNamed(container, "Next page")!.click())
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(container.textContent).toContain("Later team")
})

it.each([false, true])("reviews confirmed group remaps, including after a disclaimer refusal (%s)", async refused => {
  const container = await renderItems(false)
  const sourceGroupId = "11111111-0000-0000-0000-000000000001"
  const targetGroupId = "22222222-0000-0000-0000-000000000002"
  const snapshot = { assignments: [{ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: sourceGroupId } }] }
  const run = vi.fn()
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (url.endsWith("/api/restore-preview")) {
      expect(body).toMatchObject({ live: true, assignments: true })
      return Response.json({
        items: preview.items.map(item => ({ ...item, live: "same", snapshot })),
        groupPreview: {
          groups: [{ sourceGroupId, status: "remap", displayName: "Pilot Devices", matches: [{ id: targetGroupId, displayName: "Pilot Devices", kind: "security", dynamic: false }], canRecreate: true }],
          canReadGroups: true, canWriteGroups: true, hasBackupSnapshots: true,
        },
      })
    }
    if (body.approvalAction === "detect") return Response.json({ enabled: false })
    if (url.endsWith("/api/restore-backup")) {
      if (body.approvalAction) return Response.json({ records: [] })
      run(body)
      if (refused && run.mock.calls.length === 1) return Response.json({ error: "Not accepted" }, { status: 428 })
      return Response.json({ details: {
        results: [{ path: preview.items[0]!.path, success: true, action: "updated" }],
        groupResults: [{ sourceGroupId, targetGroupId, action: "remapped", displayName: "Pilot Devices" }],
      } })
    }
    return Response.json({})
  }))
  await act(async () => buttonNamed(container, "Select all")!.click())
  await act(async () => buttonNamed(container, "Next")!.click())
  const replace = [...container.querySelectorAll<HTMLInputElement>('input[name="restore-mode"]')].find(input => input.closest("label")?.textContent?.includes("Replace in place"))!
  await act(async () => replace.click())
  const checkbox = (text: string) => [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(input => input.closest("label")?.textContent?.includes(text))!
  await act(async () => checkbox("Restore assignments").click())
  await act(async () => buttonNamed(container, "Review")!.click())
  expect(container.textContent).toContain("Assigned Entra groups")
  expect(container.textContent).toContain("1 to remap")
  expect(container.textContent).not.toContain("0 to recreate")
  expect(container.textContent).toMatch(/assignments for 1 missing Entra group will be remapped/i)
  const restore = [...container.querySelectorAll("button")].find(button => button.textContent?.trim() === "Restore 2 items")!
  expect(restore.disabled).toBe(true)
  expect(run).not.toHaveBeenCalled()
  await act(async () => checkbox("I understand").click())
  await act(async () => restore.click())
  if (refused) {
    await act(async () => [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === "Retry failed items")!.click())
    expect(run).toHaveBeenCalledTimes(2)
  }
  expect(run).toHaveBeenLastCalledWith(expect.objectContaining({
    groupResolutions: [{ sourceGroupId, targetGroupId, action: "remap" }], confirmGroupChanges: true,
  }))
  expect(container.textContent).toContain("Assigned Entra groups")
  expect(container.textContent).toContain(targetGroupId)
})

it("remaps a missing group without a snapshot to any group the admin finds", async () => {
  const container = await renderItems(false)
  const sourceGroupId = "11111111-0000-0000-0000-000000000001"
  const chosen = "22222222-0000-0000-0000-000000000009"
  const snapshot = { assignments: [{ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: sourceGroupId } }] }
  const run = vi.fn()
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (url.endsWith("/api/restore-preview")) return Response.json({
      items: preview.items.map(item => ({ ...item, live: "same", snapshot })),
      // Another group could not be checked; that takes nothing away from this one.
      groupPreview: { groups: [{ sourceGroupId, status: "missing-no-snapshot" }], canReadGroups: true, canWriteGroups: true, hasBackupSnapshots: false,
        readPermissionWarning: "Microsoft Graph could not finish checking some assigned groups. Their original assignment IDs will be kept." },
    })
    if (body.action === "oib-groups") return Response.json({ readable: true, groups: [
      { id: chosen, displayName: "New pilot", kind: "security", dynamic: false },
      { id: "22222222-0000-0000-0000-000000000008", displayName: "New staff list", kind: "other", dynamic: false },
    ] })
    if (body.action === "oib-group-counts") return Response.json({ counts: {} })
    if (body.approvalAction === "detect") return Response.json({ enabled: false })
    if (url.endsWith("/api/restore-backup")) {
      if (body.approvalAction) return Response.json({ records: [] })
      run(body)
      return Response.json({ details: { results: [{ path: preview.items[0]!.path, success: true, action: "updated" }], groupResults: [] } })
    }
    return Response.json({})
  }))
  await act(async () => buttonNamed(container, "Select all")!.click())
  await act(async () => buttonNamed(container, "Next")!.click())
  await act(async () => [...container.querySelectorAll<HTMLInputElement>('input[name="restore-mode"]')].find(input => input.closest("label")?.textContent?.includes("Replace in place"))!.click())
  const checkbox = (text: string) => [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(input => input.closest("label")?.textContent?.includes(text))!
  await act(async () => checkbox("Restore assignments").click())
  await act(async () => buttonNamed(container, "Review")!.click())
  const search = container.querySelector<HTMLInputElement>('input[aria-label^="Use another group for"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "New")
    search.dispatchEvent(new Event("input", { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 350))
  })
  const result = (name: string) => [...container.querySelectorAll<HTMLButtonElement>("li button")].find(button => button.textContent?.includes(name))!
  // Intune cannot assign a distribution list.
  expect(result("New staff list").disabled).toBe(true)
  expect(container.textContent).toContain("The assignment keeps its original ID.")
  await act(async () => result("New pilot").click())
  expect(container.textContent).not.toContain("The assignment keeps its original ID.")
  expect(container.querySelector<HTMLSelectElement>('select[aria-label^="Resolution for"]')?.value).toBe(chosen)
  await act(async () => checkbox("I understand").click())
  await act(async () => [...container.querySelectorAll("button")].find(button => /^Restore \d+ items?$/.test(button.textContent?.trim() ?? ""))!.click())
  expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ groupResolutions: [{ sourceGroupId, targetGroupId: chosen, action: "remap" }], confirmGroupChanges: true }))
})

it("tells the admin what to recover first and shows why each group member is missing", async () => {
  const container = await renderItems(false)
  const sourceGroupId = "11111111-0000-0000-0000-000000000001"
  const member = (n: number, type: string, reason?: string) => ({ id: `33333333-0000-0000-0000-00000000000${n}`, type, ...(reason ? { reason } : {}) })
  const snapshot = { assignments: [{ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: sourceGroupId } }] }
  const groupPreview = (withReasons: boolean) => ({
    groups: [{
      sourceGroupId, status: "recreate", displayName: "Contoso Sales Devices", canRecreate: true, memberCheckStatus: "checked", existingMemberCount: 2,
      snapshot: { id: sourceGroupId, displayName: "Contoso Sales Devices", members: [] },
      missingMembers: withReasons
        ? [member(1, "user", "recycle"), member(2, "user", "recycle"), member(3, "user", "recreate"), member(4, "device", "device")]
        : [member(1, "user"), member(4, "device")],
    }],
    canReadGroups: true, canWriteGroups: true, hasBackupSnapshots: true,
    ...(withReasons ? { identityWarning: "Finish or discard the unfinished user and device restores first, so group members come back under their restored IDs." } : {}),
  })
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/api/restore-preview")) return Response.json({ items: preview.items.map(item => ({ ...item, live: "same", snapshot })), groupPreview: groupPreview(true) })
    return Response.json({ enabled: false })
  }))
  const open = async () => {
    await act(async () => buttonNamed(container, "Select all")!.click())
    await act(async () => buttonNamed(container, "Next")!.click())
    const replace = [...container.querySelectorAll<HTMLInputElement>('input[name="restore-mode"]')].find(input => input.closest("label")?.textContent?.includes("Replace in place"))!
    await act(async () => replace.click())
    const assignments = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(input => input.closest("label")?.textContent?.includes("Restore assignments"))!
    await act(async () => assignments.click())
    await act(async () => buttonNamed(container, "Review")!.click())
  }
  await open()
  expect(container.textContent).toContain("Recover identities first")
  expect(container.textContent).toContain("2 users to restore from the recycle bin · 1 user to recreate · 1 device to match")
  expect(container.textContent).toContain("Finish or discard the unfinished user and device restores first")
  const text = container.textContent ?? ""
  expect(text.indexOf("Recover identities first")).toBeLessThan(text.indexOf("Contoso Sales Devices"))
  expect(text).toContain("In the Entra recycle bin. Restore the user first.")
  expect(text).toContain("Deleted. Recreate the user from this backup first.")
  expect(text).toContain("Not matched yet. Confirm the re-registered device first.")
})

it("shows no callout or reasons when the preview carries none", async () => {
  const container = await renderItems(false)
  const sourceGroupId = "11111111-0000-0000-0000-000000000001"
  const snapshot = { assignments: [{ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: sourceGroupId } }] }
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).endsWith("/api/restore-preview")
    ? Response.json({ items: preview.items.map(item => ({ ...item, live: "same", snapshot })), groupPreview: {
      groups: [{ sourceGroupId, status: "recreate", displayName: "Contoso Sales Devices", canRecreate: true, memberCheckStatus: "checked", existingMemberCount: 2,
        snapshot: { id: sourceGroupId, displayName: "Contoso Sales Devices", members: [] }, missingMembers: [{ id: "33333333-0000-0000-0000-000000000001", type: "user" }] }],
      canReadGroups: true, canWriteGroups: true, hasBackupSnapshots: true,
    } })
    : Response.json({ enabled: false })))
  await act(async () => buttonNamed(container, "Select all")!.click())
  await act(async () => buttonNamed(container, "Next")!.click())
  const replace = [...container.querySelectorAll<HTMLInputElement>('input[name="restore-mode"]')].find(input => input.closest("label")?.textContent?.includes("Replace in place"))!
  await act(async () => replace.click())
  const assignments = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(input => input.closest("label")?.textContent?.includes("Restore assignments"))!
  await act(async () => assignments.click())
  await act(async () => buttonNamed(container, "Review")!.click())
  expect(container.textContent).toContain("Assigned Entra groups")
  expect(container.textContent).toContain("1 missing member")
  expect(container.textContent).not.toContain("Recover identities first")
  expect(container.textContent).not.toContain("Restore the user first")
})
