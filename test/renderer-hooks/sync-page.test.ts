import { PACK_REQUIRED } from "../../src/shared/services/modules"
import { TENUVAULT_CLIENT_ID } from "../../src/shared/tenant-connection"
import { servicePack } from "../../src/shared/services/permission-packs"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { readFileSync } from "node:fs"
import { MemoryRouter } from "react-router-dom"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
const D = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
const P1 = "11111111-1111-4111-8111-111111111111"
const HASH = "a".repeat(64)
const FINGERPRINT = "b".repeat(64)

const tenant = (id: number, tenantId: string, name: string, domain: string, storage: boolean) => ({ id, name, domain, credentials: { tenantId, appId: "app" }, ...(storage ? { resources: { storageAccountName: `tvlocal-${id}` } } : {}) })
const TENANTS = [tenant(1, A, "Contoso Lab", "contosolab.onmicrosoft.com", true), tenant(2, B, "Contoso Germany", "contoso.de", true), tenant(3, C, "Contoso France", "contoso.fr", true), tenant(4, D, "Contoso Japan", "contoso.co.jp", false)]

const plan = vi.hoisted(() => ({ current: "msp" as "community" | "pro" | "msp" }))
const opened = vi.hoisted(() => [] as unknown[])
vi.mock("~/contexts/TenantContext", () => ({
  useTenants: () => TENANTS,
  useTenantById: () => undefined,
  useSelectedTenant: () => ({ selectedTenant: TENANTS[0], selectedTenantId: 1, setSelectedTenantId: () => undefined }),
}))
vi.mock("../../src/renderer/lib/license", async (original) => ({
  ...(await original<typeof import("../../src/renderer/lib/license")>()),
  useLicense: () => ({ status: { plan: plan.current, tenants: [] }, signedInTenantIds: new Set(), error: null, refresh: async () => undefined }),
  useTenantPlan: () => plan.current,
}))
const access = vi.hoisted(() => ({
  scopes: [] as string[], refresh: vi.fn(async (_tenant: string) => {}), consent: vi.fn(), failure: "",
}))
vi.mock("../../src/renderer/lib/bridge", () => ({
  bridge: {
    license: { open: async (...args: unknown[]) => { opened.push(args) } },
    app: { info: async () => ({}) },
    get health() {
      if (access.failure === "unavailable health bridge") return undefined
      return { check: async (tenantId: string) => {
        if (access.failure === "health check rejection") throw new Error("Health check failed")
        return {
          tenantId, clientId: TENANTS.find(tenant => tenant.credentials.tenantId === tenantId)?.credentials.appId,
          graph: access.failure === "reported sign-in failure" ? { class: "unreachable" } : undefined,
          granted: null, services: [{ id: "intune", enabled: true, areas: [] }],
        }
      } }
    },
    auth: {
      refreshRestoreAccess: access.refresh,
      connection: async (tenantId: string) => {
        if (access.failure === "connection read rejection") throw new Error("Connection read failed")
        if (access.failure === "missing connection") return null
        return { clientId: TENANTS.find(tenant => tenant.credentials.tenantId === tenantId)?.credentials.appId, graphScopes: access.scopes }
      },
      restorePackConsent: access.consent,
    },
  },
}))
vi.mock("../../src/renderer/lib/plan-dialog", () => ({ showFeaturePlanError: () => false }))

import SyncPage from "../../src/renderer/pages/SyncPage"

// ---------------------------------------------------------------------------------------------
// An in-memory /api/sync with the shapes the route answers with.

interface Scenario {
  targets: Array<{ tenantId: string; eligible: boolean; multiple: boolean; reason: string | null }>
  /** Per target: the item action, and findings by acknowledgement. */
  items: Record<string, { action: "create" | "update"; same?: boolean; inSync?: boolean; findings?: (acknowledged: boolean) => Array<{ code: string; severity: string; message: string }>; warnings?: string[] }>
  /** Group references of the source policy, planned when assignments are included. */
  references?: (confirmed: string[]) => Array<Record<string, unknown>>
  /** Lists the references also without assignments; an open one blocks nothing there, as a scope tag. */
  referencesAlways?: boolean
  /** Assignments of the linked policy, compared when assignments are included. */
  assignments?: { current: Array<Record<string, unknown>>; proposed: Array<Record<string, unknown>>; same: boolean }
  /** Targets whose first apply fails after writing nothing. */
  failFirstApply: string[]
  applyFailureMessage?: string
  /** Targets whose approval is refused; their change set stays in review. */
  failApprove?: string[]
  /** Targets whose first apply fails at the backup, before anything is captured or written. */
  failBackup?: string[]
  /** Targets whose status read fails, with the message the route answers with. */
  statusError?: Record<string, string>
  /** Targets whose first apply is refused before it claims the change set (a tenant write conflict). */
  conflictApply?: string[]
  /** Holds the next plan until the test releases it. */
  holdPlan?: Promise<void>
  failPlan?: boolean
  /** Holds the policy list until the test releases it. */
  holdPolicies?: Promise<void>
  /** Holds every preview of these targets until the test releases it. */
  holdPreview?: { tenantIds: string[]; released: Promise<void> }
  /** Holds the first apply of a target until the test releases it. */
  hold?: { tenantId: string; released: Promise<void> }
}

let scenario: Scenario
let calls: Array<{ tenantId: string; action: string; body: Record<string, unknown> }>
let runs: Map<string, { run: Record<string, unknown>; targets: Array<Record<string, unknown>> }>
let failed: Set<string>

const changeSetOf = (target: string, action: "create" | "update", status: string) => ({
  id: `cs-${target}`, tenantId: target, status, kind: "change", title: "Sync", origin: { workflow: "sync", recordId: `pr-${target}` }, targetTenantId: target, sourceTenantId: A, sourceVersion: null, ticket: null,
  operations: [{ key: "op-1", folder: "ConfigurationPolicies", action, targetId: action === "update" ? "linked-1" : null, name: "Windows Defender Antivirus", source: { tenantId: A, objectId: P1, version: null, label: "Windows Defender Antivirus" }, proposedHash: HASH, setsAssignments: false, assignmentsHash: null, diff: [], diffTruncated: false }],
  dependencies: [], proposalId: "p", contentHash: HASH, review: null, preChange: null, results: {}, rollbackOf: null, attempts: 0, lastError: null, createdAt: "2026-11-09T10:00:00Z", updatedAt: "2026-11-09T10:00:00Z", history: [],
})

function server(tenantId: string, action: string, body: Record<string, unknown>): { status: number; body: unknown } {
  calls.push({ tenantId, action, body })
  const findTarget = () => [...runs.values()].flatMap((entry) => entry.targets).find((target) => target.targetTenantId === tenantId && target.promotionId === body.id)!
  switch (action) {
    case "policies": return { status: 200, body: { source: body.folder === "ConfigurationPolicies" ? [{ id: P1, name: "Windows Defender Antivirus", folder: "ConfigurationPolicies", platforms: "windows10", lastModifiedDateTime: null }] : [] } }
    case "targets": return { status: 200, body: { multiple: plan.current === "msp", targets: scenario.targets } }
    case "status": return { status: 200, body: { targets: (body.targetTenants as Array<{ tenantId: string }>).map(({ tenantId: id }) => scenario.statusError?.[id] ? { targetTenantId: id, error: scenario.statusError[id], links: [] } : ({ targetTenantId: id, error: null, links: id === B ? [{ folder: "ConfigurationPolicies", sourceId: P1, sourceName: "Windows Defender Antivirus", targetPolicyId: "linked-1", targetName: "Windows Defender Antivirus", linkedAt: "2026-11-01T00:00:00Z", state: "in-sync", changedIn: null, identical: true, error: null }] : [] })) } }
    case "list-runs": return { status: 200, body: { runs: [...runs.values()].filter((entry) => entry.run.status !== "discarded").reverse().map((entry) => ({ ...entry.run, applied: entry.targets.some((target) => ((target.changeSet as { attempts?: number } | null)?.attempts ?? 0) > 0) })) } }
    case "discard-run": {
      const entry = runs.get(body.id as string)!
      // As the route: refused once a target was approved or applied.
      if (entry.targets.some((target) => (target.changeSet as { status?: string } | null)?.status !== undefined && (target.changeSet as { status: string }).status !== "in-review")) return { status: 409, body: { error: "A target of this copy was approved, so it cannot be discarded. Open it to see its result." } }
      entry.run = { ...entry.run, status: "discarded" }
      return { status: 200, body: { run: entry.run } }
    }
    case "plan": {
      if (scenario.failPlan) return { status: 500, body: { error: "Could not plan this copy." } }
      const id = `${runs.size + 1}`.padStart(8, "0") + "-0000-4000-8000-000000000000"
      const acknowledged = body.acknowledgeRedacted === true
      // Promotion IDs are unique per run, as the engine's records are.
      const pr = (target: string) => (runs.size ? `pr${runs.size + 1}-${target}` : `pr-${target}`)
      const targets = (body.targetTenants as Array<{ tenantId: string }>).map(({ tenantId: target }) => {
        const item = scenario.items[target]!
        // The engine leaves a policy out of a target where it is already in sync; with nothing left, no promotion.
        if (item.inSync) return { targetTenantId: target, promotionId: null, error: null, skipped: [{ folder: "ConfigurationPolicies", sourceId: P1, sourceName: "Windows Defender Antivirus", reason: "already in sync" }], promotion: null, changeSet: null, rollbackChangeSet: null }
        const confirmed = ((body.mappings as Record<string, Array<{ targetId: string }>> | undefined)?.[target] ?? []).map((mapping) => mapping.targetId)
        const references = body.includeAssignments || scenario.referencesAlways ? scenario.references?.(confirmed) ?? [] : []
        const findings = [...(item.findings?.(acknowledged) ?? []), ...(body.includeAssignments && references.some((reference) => reference.state === "missing") ? [{ code: "missing-mapping", severity: "blocking", message: "A group has no mapping." }] : [])]
        const blocked = findings.some((finding) => finding.severity === "blocking")
        return {
          targetTenantId: target, promotionId: pr(target), error: null,
          promotion: { id: pr(target), status: blocked ? "blocked" : "in-review", sourceTenantId: A, items: [{ folder: "ConfigurationPolicies", sourceId: P1, sourceName: "Windows Defender Antivirus", action: item.action, blocked, findings, references, destinationId: item.action === "update" ? "linked-1" : null }] },
          changeSet: blocked ? null : changeSetOf(target, item.action, "in-review"),
          rollbackChangeSet: null,
          skipped: [],
        }
      })
      const run = { id, title: body.title, status: "planned", summary: "Planned.", createdAt: "2026-11-09T10:00:00Z", updatedAt: "2026-11-09T10:00:00Z", sourceTenantId: A, ticket: null, options: { includeAssignments: body.includeAssignments, dropUnsupportedExclusions: false, acknowledgeRedacted: acknowledged }, items: body.items, targets: targets.map(({ targetTenantId, promotionId, error, skipped }) => ({ targetTenantId, promotionId, error, skipped })) }
      runs.set(id, { run, targets })
      return { status: 200, body: { run, targets } }
    }
    case "target-objects": return { status: 200, body: { readable: true, objects: [{ id: "filter-2", name: "Corporate devices" }, { id: "filter-3", name: "Kiosks" }] } }
    case "get-run": {
      const entry = runs.get(body.id as string)!
      return { status: 200, body: { run: entry.run, targets: entry.targets } }
    }
    case "preview": {
      const target = findTarget()
      const item = scenario.items[tenantId]!
      return { status: 200, body: { promotion: target.promotion, sourceChanges: [], changeSet: { id: `cs-${tenantId}`, status: "in-review", contentHash: HASH, targetFingerprint: FINGERPRINT, observedAt: "2026-11-09T10:01:00Z", operations: [{ key: "op-1", folder: "ConfigurationPolicies", action: item.action, name: "Windows Defender Antivirus", targetId: null, targetState: "present", fingerprint: FINGERPRINT, diff: item.same ? [] : [{ path: "settings", change: "changed" }], diffTruncated: false, blockers: [], warnings: item.warnings ?? [], irreversible: [], ...(scenario.assignments ? { assignments: scenario.assignments } : {}), result: { status: "pending" } }], affectedObjects: [], blockers: [], irreversible: [], unsupportedRecovery: [], approval: { valid: false, reason: null }, notice: "" } } }
    }
    case "approve": {
      const target = findTarget()
      if (scenario.failApprove?.includes(tenantId)) return { status: 409, body: { error: "The target changed since the review. Plan again." } }
      // As the route: a Sync approval names the backup choice, stored on the target record.
      if (body.backup !== "new" && body.backup !== "none") return { status: 400, body: { error: "Choose whether to back up before this copy: backup must be \"new\" or \"none\"." } }
      ;(target.promotion as Record<string, unknown>).sync = { runId: "r", backup: body.backup }
      ;(target.changeSet as Record<string, unknown>).status = "approved"
      return { status: 200, body: { promotion: target.promotion, changeSet: target.changeSet } }
    }
    case "apply":
    case "retry": {
      const target = findTarget()
      const changeSet = target.changeSet as Record<string, unknown>
      // As the route: the approved choice binds the apply; another one is refused before the claim.
      const approvedChoice = ((target.promotion as { sync?: { backup?: string } }).sync?.backup)
      if (approvedChoice && body.backup !== undefined && body.backup !== approvedChoice) return { status: 409, body: { error: `This copy was approved ${approvedChoice === "none" ? "without a backup" : "with a backup"}. Apply it with the same choice.` } }
      if (scenario.conflictApply?.includes(tenantId) && !failed.has(tenantId)) {
        failed.add(tenantId)
        Object.assign(changeSet, { lastError: "Another change to this tenant is running. Try again when it finishes." })
        return { status: 409, body: { error: "Another change to this tenant is running. Try again when it finishes." } }
      }
      // As the engine: the first claimed apply fixes the backup choice; another one is refused.
      const stored = (changeSet.backupChoice as string | undefined) ?? approvedChoice
      if (stored && body.backup !== undefined && body.backup !== stored) return { status: 409, body: { error: `This copy was first applied ${stored === "none" ? "without a backup" : "with a backup"}. Retry it with the same choice.` } }
      const choice = stored ?? (body.backup as string | undefined) ?? "new"
      Object.assign(changeSet, { backupChoice: choice, attempts: (changeSet.attempts as number) + 1 })
      if (scenario.failBackup?.includes(tenantId) && !failed.has(tenantId)) {
        failed.add(tenantId)
        Object.assign(changeSet, { status: "approved", lastError: "The pre-change backup could not start, so nothing was written." })
        return { status: 502, body: { error: "The pre-change backup could not start, so nothing was written." } }
      }
      changeSet.preChange = { capturedAt: "2026-11-09T10:02:00Z", backupFolder: choice === "none" ? null : "backup-1", captureId: "c", objects: [] }
      if (scenario.failFirstApply.includes(tenantId) && !failed.has(tenantId)) {
        failed.add(tenantId)
        const message = scenario.applyFailureMessage ?? "Intune answered 403: the account cannot create this policy type."
        Object.assign(changeSet, { status: "failed", lastError: message, results: { "op-1": { status: "failed", objectId: null, message, readBack: null, attempts: 1, at: "2026-11-09T10:03:00Z" } } })
        return { status: 502, body: { error: message } }
      }
      Object.assign(changeSet, { status: "applied", lastError: null, results: { "op-1": { status: "verified", objectId: `new-${tenantId.slice(0, 4)}`, message: null, readBack: "match", attempts: 1, at: "2026-11-09T10:03:00Z" } } })
      return { status: 200, body: { promotion: target.promotion, changeSet } }
    }
    default: return { status: 400, body: { error: "Unknown action" } }
  }
}

beforeEach(() => {
  plan.current = "msp"
  TENANTS[1]!.credentials.appId = "app"
  access.scopes = []
  access.failure = ""
  access.refresh.mockReset()
  access.consent.mockReset()
  opened.length = 0
  calls = []
  runs = new Map()
  failed = new Set()
  scenario = {
    targets: [B, C, D].map((tenantId) => ({ tenantId, eligible: true, multiple: true, reason: null })),
    items: {
      [B]: { action: "update", same: true },
      [C]: { action: "create", findings: () => [{ code: "sync-link-missing", severity: "warning", message: "\"Windows Defender Antivirus\", which an earlier copy wrote, no longer exists in this tenant. This copy creates a new policy." }], warnings: ["1 object(s) named \"Windows Defender Antivirus\" already exist; this creates another one."] },
      [D]: { action: "create" },
    },
    failFirstApply: [],
  }
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: { body: string }) => {
    expect(path).toBe("/api/sync")
    const { tenantId, action, ...body } = JSON.parse(init.body) as Record<string, unknown>
    if (action === "plan" && scenario.holdPlan) {
      const held = scenario.holdPlan
      scenario.holdPlan = undefined
      await held
    }
    if (action === "policies" && scenario.holdPolicies) await scenario.holdPolicies
    if (action === "preview" && scenario.holdPreview?.tenantIds.includes(tenantId as string)) await scenario.holdPreview.released
    const hold = scenario.hold
    if (hold && action === "apply" && tenantId === hold.tenantId) {
      scenario.hold = undefined
      await hold.released
    }
    const answer = server(tenantId as string, action as string, body)
    // A response is fresh JSON, never the server's own objects.
    return { ok: answer.status < 400, status: answer.status, json: async () => JSON.parse(JSON.stringify(answer.body)) as unknown }
  }))
})

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

async function render(): Promise<HTMLDivElement> {
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  act(() => root.render(createElement(QueryClientProvider, { client }, createElement(MemoryRouter, { initialEntries: ["/portal/sync"] }, createElement(SyncPage)))))
  await settle()
  return container
}

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

async function until(check: () => boolean, label: string) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (check()) return
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

const button = (container: HTMLElement, text: string | RegExp) => [...container.querySelectorAll<HTMLButtonElement>("button")].find((entry) => (typeof text === "string" ? entry.textContent?.trim() === text : text.test(entry.textContent ?? "")))
const card = (container: HTMLElement, name: string) => [...container.querySelectorAll<HTMLButtonElement>('section[aria-label="Choose targets"] button[aria-pressed]')].find((entry) => entry.textContent?.includes(name))!
const node = (container: HTMLElement, name: string) => [...container.querySelectorAll<HTMLElement>('section[aria-label="Copy result"] [aria-label]')].find((entry) => entry.getAttribute("aria-label")?.startsWith(`${name}:`))!

async function click(element: HTMLElement | undefined) {
  expect(element).toBeDefined()
  act(() => element!.click())
  await settle()
}

/** Steps 1 and 2: the Defender policy, then the named targets. */
async function toReview(container: HTMLElement, names: string[]) {
  await until(() => !!container.querySelector('input[type="checkbox"]'), "policies")
  await click(container.querySelector<HTMLInputElement>('section[aria-label="Choose settings"] input[type="checkbox"]')!)
  await click(button(container, "Copy 1 policy"))
  await until(() => !!container.querySelector('section[aria-label="Choose targets"] button[aria-pressed]'), "target cards")
  for (const name of names) await click(card(container, name))
  await click(button(container, /^Review \d tenants?$/))
  await until(() => !!button(container, /^(Approve and copy|Continue: nothing to write)/) && !container.textContent?.includes("Checking"), "review")
}

describe("Copying assignments", () => {
  it("stays off until chosen, asks for a mapping per target and plans again with the confirmed one", async () => {
    scenario.references = (confirmed) => [{ kind: "filter", sourceId: "filter-1", sourceName: "Corporate devices", targetId: confirmed[0] ?? null, targetName: null, state: confirmed.length ? "mapped" : "missing", suggestion: null }]
    const container = await render()
    await until(() => !!container.querySelector('input[type="checkbox"]'), "policies")
    await click(container.querySelector<HTMLInputElement>('section[aria-label="Choose settings"] input[type="checkbox"]')!)
    await click(button(container, "Copy 1 policy"))
    await until(() => !!container.querySelector('section[aria-label="Choose targets"] button[aria-pressed]'), "target cards")
    await click(card(container, "Contoso France"))
    const include = [...container.querySelectorAll("label")].find((label) => label.textContent?.startsWith("Include assignments"))!.querySelector("input")!
    expect(include.checked).toBe(false)
    await click(include)
    await click(button(container, "Review 1 tenant"))
    await until(() => !!container.querySelector("select option[value='filter-2']"), "the mapping")
    const plans = () => calls.filter((call) => call.action === "plan").map((call) => call.body)
    expect(plans()).toEqual([expect.objectContaining({ includeAssignments: true, mappings: { [C]: [] } })])
    expect(button(container, /^Approve and copy/)?.disabled).toBe(true)

    const select = container.querySelector<HTMLSelectElement>("fieldset select")!
    act(() => { select.value = "filter-2"; select.dispatchEvent(new Event("change", { bubbles: true })) })
    await click(container.querySelector<HTMLInputElement>('input[aria-label^="Confirm mapping"]')!)
    // A mapping changed since the plan has to be reviewed first.
    expect(button(container, /^Approve and copy/)?.disabled).toBe(true)
    await click(button(container, "Review updated mappings"))
    await until(() => plans().length === 2 && button(container, /^Approve and copy/)?.disabled === false, "the second plan")
    expect(plans()[1]!.mappings).toEqual({ [C]: [{ kind: "filter", sourceId: "filter-1", targetId: "filter-2", confirmed: true }] })
  })

  it("shows what a copy with the same settings does to the assignments", async () => {
    scenario.assignments = { current: [{ target: { "@odata.type": "#microsoft.graph.allDevicesAssignmentTarget" } }], proposed: [], same: false }
    const container = await render()
    await toReview(container, ["Contoso Germany"])
    expect(container.textContent).toContain("Assignments now: All devices")
    expect(container.textContent).toContain("Assignments after the copy: none")
    expect(container.textContent).toContain("removes all assignments of this policy in this tenant")
  })

  /** Plans the policy to Germany and France, with or without its assignments, up to Review. */
  async function planBoth(include: boolean) {
    const container = await render()
    await until(() => !!container.querySelector('input[type="checkbox"]'), "policies")
    await click(container.querySelector<HTMLInputElement>('section[aria-label="Choose settings"] input[type="checkbox"]')!)
    await click(button(container, "Copy 1 policy"))
    await until(() => !!container.querySelector('section[aria-label="Choose targets"] button[aria-pressed]'), "target cards")
    await click(card(container, "Contoso Germany"))
    await click(card(container, "Contoso France"))
    if (include) await click([...container.querySelectorAll("label")].find((label) => label.textContent?.startsWith("Include assignments"))!.querySelector("input")!)
    await click(button(container, "Review 2 tenants"))
    await until(() => !!button(container, /^Approve and copy/) && !container.textContent?.includes("Checking"), "review")
    return container
  }
  /** Maps the reference of every target to `filter` and confirms it. */
  async function confirmAll(container: HTMLElement, filter: string) {
    await until(() => container.querySelectorAll(`select option[value='${filter}']`).length === 2, "the mappings")
    for (const index of [0, 1]) {
      const select = container.querySelectorAll<HTMLSelectElement>("fieldset select")[index]!
      act(() => { select.value = filter; select.dispatchEvent(new Event("change", { bubbles: true })) })
      await click(container.querySelectorAll<HTMLInputElement>('input[aria-label^="Confirm mapping"]')[index]!)
    }
  }
  /** Leaves the page and continues the run at this place of Recent copies, newest first. */
  async function reopen(place = 0) {
    for (const root of roots.splice(0)) act(() => root.unmount())
    document.body.replaceChildren()
    const container = await render()
    const recent = () => container.querySelectorAll<HTMLButtonElement>('section[aria-label="Recent copies"] li button')
    await until(() => !!recent()[place], "recent copies")
    await click(recent()[place])
    await until(() => !!button(container, /Continue to review/), "planned run")
    await click(button(container, /Continue to review/))
    await until(() => !!button(container, /^Approve and copy/) && !container.textContent?.includes("Checking"), "review again")
    return container
  }
  const filterReference = (sourceId: string) => (confirmed: string[]) => [{ kind: "filter", sourceId, sourceName: "Corporate devices", targetId: confirmed.at(-1) ?? null, targetName: null, state: confirmed.length ? "mapped" : "missing", suggestion: null }]

  it("asks for a new review when a mapping was confirmed or changed after the plan that is continued", async () => {
    scenario.references = filterReference("filter-9")
    await confirmAll(await planBoth(true), "filter-2")
    let container = await reopen()
    expect(button(container, "Review updated mappings")!.disabled).toBe(false)
    expect(button(container, /^Approve and copy/)!.disabled).toBe(true)

    await click(button(container, "Review updated mappings"))
    await until(() => button(container, /^Approve and copy/)?.disabled === false, "the second plan")
    // Continued as it was planned, it can be approved.
    container = await reopen()
    expect(button(container, /^Approve and copy/)!.disabled).toBe(false)
    // Another filter confirmed after that plan stays chosen and needs a new review.
    await confirmAll(container, "filter-3")
    container = await reopen()
    await until(() => !!container.querySelector("select option[value='filter-3']"), "the mapping")
    expect(container.querySelector<HTMLSelectElement>("fieldset select")!.value).toBe("filter-3")
    expect(button(container, /^Approve and copy/)!.disabled).toBe(true)
  })

  it("asks for a new review when a mapping of the plan that is continued was withdrawn", async () => {
    scenario.references = filterReference("filter-7")
    let container = await planBoth(true)
    await confirmAll(container, "filter-2")
    await click(button(container, "Review updated mappings"))
    await until(() => button(container, /^Approve and copy/)?.disabled === false, "the second plan")
    await until(() => !!container.querySelector("select option[value='filter-3']"), "the mapping")
    const select = container.querySelector<HTMLSelectElement>("fieldset select")!
    act(() => { select.value = ""; select.dispatchEvent(new Event("change", { bubbles: true })) })
    await settle()
    container = await reopen()
    await until(() => !!container.querySelector("select option[value='filter-3']"), "the mapping")
    expect(container.querySelector<HTMLSelectElement>("fieldset select")!.value).toBe("")
    expect(button(container, /^Approve and copy/)!.disabled).toBe(true)
    expect(button(container, "Review updated mappings")!.disabled).toBe(false)
  })

  it("never lets a mapping of another copy hold back a copy without assignments", async () => {
    scenario.references = filterReference("filter-8")
    scenario.referencesAlways = true
    await planBoth(false)
    await confirmAll(await planBoth(true), "filter-2")
    const container = await reopen(1)
    expect(container.textContent).not.toContain("Assignment and scope tag mappings")
    expect(button(container, /^Approve and copy/)!.disabled).toBe(false)
  })
})

describe("Sync page plans", () => {
  it("B2: shows Community only the locked preview", async () => {
    plan.current = "community"
    const container = await render()
    expect(container.querySelector('section[aria-label="Copy to Tenants preview"]')).not.toBeNull()
    expect(container.textContent).toContain("Each copy goes to one tenant on Pro, a Pro trial or Enterprise. Copying to several tenants at once needs Enterprise on every tenant in the run.")
    expect(container.querySelector('ol[aria-label="Steps"]')).toBeNull()
    expect(container.querySelector('section[aria-label="Recent copies"]')).toBeNull()
    expect(container.querySelector('section[aria-label="Choose settings"]')).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })

  it("B3: shows plan and availability reasons separately from the multi-target MSP requirement", async () => {
    plan.current = "pro"
    scenario.targets = [{ tenantId: B, eligible: true, multiple: false, reason: null }, { tenantId: C, eligible: false, multiple: false, reason: "plan" }, { tenantId: D, eligible: false, multiple: false, reason: "unavailable" }]
    const container = await render()
    await until(() => !!container.querySelector('section[aria-label="Choose settings"] input[type="checkbox"]'), "policies")
    await click(container.querySelector<HTMLInputElement>('section[aria-label="Choose settings"] input[type="checkbox"]')!)
    await click(button(container, "Copy 1 policy"))
    await until(() => !!container.querySelector('section[aria-label="Choose targets"] button[aria-pressed]'), "target cards")
    expect(card(container, "Contoso Germany").textContent).toContain("Available on Pro")
    expect(card(container, "Contoso Germany").textContent).toContain("1 policy linked")
    for (const [name, reason] of [["Contoso France", "Not in plan"], ["Contoso Japan", "Not available"]] as const) {
      expect(card(container, name).textContent).toContain(reason)
      expect(card(container, name).getAttribute("aria-disabled")).toBe("true")
      await click(card(container, name))
      expect(card(container, name).getAttribute("aria-pressed")).toBe("false")
    }
    await click(card(container, "Contoso Germany"))
    expect(card(container, "Contoso Germany").getAttribute("aria-pressed")).toBe("true")
    expect(container.textContent).toContain("Each copy goes to one tenant on Pro, a Pro trial or Enterprise. Copying to several tenants at once needs Enterprise on every tenant in the run.")
    expect(container.textContent).not.toMatch(/upsell|upgrade now|unlock/i)
    await click(button(container, "See plans"))
    expect(opened).toEqual([["buy", { source: "sync-targets" }]])
    expect(button(container, "Review 1 tenant")?.disabled).toBe(false)
  })

  it("B4: on Pro with two other eligible tenants, reads each target's status on its own and lets only one be chosen", async () => {
    plan.current = "pro"
    scenario.targets = [{ tenantId: B, eligible: true, multiple: false, reason: null }, { tenantId: C, eligible: true, multiple: false, reason: null }, { tenantId: D, eligible: false, multiple: false, reason: "plan" }]
    const container = await render()
    await until(() => !!container.querySelector('section[aria-label="Choose settings"] input[type="checkbox"]'), "policies")
    await until(() => calls.filter((call) => call.action === "status").length === 2, "status reads")
    const reads = calls.filter((call) => call.action === "status").map((call) => (call.body.targetTenants as Array<{ tenantId: string }>).map((target) => target.tenantId))
    expect(reads.every((targets) => targets.length === 1)).toBe(true)
    expect(reads.flat().sort()).toEqual([B, C].sort())
    await click(container.querySelector<HTMLInputElement>('section[aria-label="Choose settings"] input[type="checkbox"]')!)
    await click(button(container, "Copy 1 policy"))
    await until(() => !!container.querySelector('section[aria-label="Choose targets"] button[aria-pressed]'), "target cards")
    expect(card(container, "Contoso Germany").textContent).toContain("1 policy linked")
    expect(card(container, "Contoso France").textContent).toContain("Available on Pro")
    await click(card(container, "Contoso Germany"))
    await click(card(container, "Contoso France"))
    expect(card(container, "Contoso France").getAttribute("aria-pressed")).toBe("true")
    expect(card(container, "Contoso Germany").getAttribute("aria-pressed")).toBe("false")
  })
  it("on MSP with a Pro target among MSP targets, reads the MSP targets together and the Pro target on its own", async () => {
    plan.current = "msp"
    scenario.targets = [{ tenantId: B, eligible: true, multiple: true, reason: null }, { tenantId: C, eligible: true, multiple: true, reason: null }, { tenantId: D, eligible: true, multiple: false, reason: null }]
    const container = await render()
    await until(() => !!container.querySelector('section[aria-label="Choose settings"] input[type="checkbox"]'), "policies")
    await until(() => calls.filter((call) => call.action === "status").length === 2, "status reads")
    const reads = calls.filter((call) => call.action === "status").map((call) => (call.body.targetTenants as Array<{ tenantId: string }>).map((target) => target.tenantId).sort())
    expect(reads).toEqual(expect.arrayContaining([[B, C].sort(), [D]]))
    expect(reads).toHaveLength(2)
  })
})

describe("Sync review", () => {
  it.each([
    "health check rejection", "reported sign-in failure", "connection read rejection", "missing connection", "unavailable health bridge",
  ])("blocks a TenuVault-app target after %s and lets the reviewer check again", async failure => {
    const target = TENANTS[1]!
    target.credentials.appId = TENUVAULT_CLIENT_ID
    access.scopes = servicePack("intune", "restore").scopes
    access.failure = failure
    const container = await render()
    await toReview(container, [target.name])
    const approve = () => button(container, /^Approve and copy/)!
    await until(() => !!button(container, "Check again"), "restore access check failure")
    expect(container.textContent).toContain("Could not check restore access. Try again.")
    expect(approve().disabled).toBe(true)
    expect(button(container, "Check again")?.disabled).toBe(false)
    access.failure = ""
    await click(button(container, "Check again"))
    await until(() => !approve().disabled, "restore access verified")
    expect(container.textContent).not.toContain("Could not check restore access.")
  })

  it("allows an own-app target to proceed when the health bridge is unavailable", async () => {
    access.failure = "unavailable health bridge"
    const container = await render()
    await toReview(container, ["Contoso Germany"])
    await until(() => button(container, /^Approve and copy/)?.disabled === false, "own-app review ready")
    expect(button(container, "Check again")).toBeUndefined()
  })

  it("blocks approval until a target has restore access and opens its restore consent from Add access", async () => {
    TENANTS[1]!.credentials.appId = TENUVAULT_CLIENT_ID
    const target = TENANTS[1]!
    access.consent.mockResolvedValue({ status: "verified" })
    const container = await render()
    await toReview(container, [target.name])
    const approve = () => button(container, /^Approve and copy/)!
    expect(approve().disabled).toBe(true)
    expect(access.refresh).toHaveBeenCalledWith(B)
    expect(container.querySelector("a[href*='sign-in']")).toBeNull()
    await click(button(container, "Add access"))
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog.textContent).toContain("Allow restore for Intune")
    expect(dialog.querySelector("select")?.value).toBe("intune-restore")
    access.refresh.mockImplementation(async () => { access.scopes = servicePack("intune", "restore").scopes })
    await click(button(dialog, "Check again"))
    await until(() => !approve().disabled, "restore access verified")
    expect(access.consent).toHaveBeenCalledExactlyOnceWith(B, "intune", "check")
    expect(container.textContent).not.toContain("Needs restore access")
  })

  it("B1 status chip and B4: per-target rows and warnings, no reviewer or note, OIB backup wording", async () => {
    const container = await render()
    await until(() => container.textContent?.includes("Up to date in Contoso Germany") === true, "status chip")
    await toReview(container, ["Contoso Germany", "Contoso France"])
    const plans = calls.filter((call) => call.action === "plan")
    expect(plans).toHaveLength(1)
    expect(plans[0]!.body).toMatchObject({ targetTenants: [{ tenantId: B }, { tenantId: C }], includeAssignments: false, acknowledgeRedacted: false, items: [{ folder: "ConfigurationPolicies", sourceId: P1 }] })
    const review = container.querySelector('section[aria-label="Review"]')!
    expect(review.textContent).toContain("No change")
    expect(review.textContent).toContain("It is written again unchanged.")
    expect(review.textContent).toContain("Create")
    expect(review.textContent).toContain("no longer exists in this tenant. This copy creates a new policy.")
    expect(review.textContent).toContain("already exist; this creates another one.")
    expect(review.textContent).not.toMatch(/Reviewer|Decision note/)
    expect(review.querySelectorAll("input:not([type])")).toHaveLength(0)
    expect(review.querySelector("legend")?.textContent).toBe("Backup before changes")
    expect(review.textContent).toContain("Back up first")
    expect(review.textContent).toContain("Each target is backed up first, using that tenant's backup settings. If the backup does not cover every policy type this copy changes, or fails, nothing is changed in that tenant.")
    expect(review.textContent).toContain("Skip the backup")
    expect(review.querySelector<HTMLInputElement>('input[value="new"]')!.checked).toBe(true)
    expect(button(container, "Approve and copy to 2 tenants")?.disabled).toBe(false)
    // Nothing was approved or written by the review.
    expect(calls.map((call) => call.action)).not.toContain("approve")
  })

  it("B4: secrets gate Approve until acknowledgement succeeds and can be retried", async () => {
    scenario.items[B] = { action: "create", findings: (acknowledged) => [{ code: "secret-values", severity: acknowledged ? "warning" : "blocking", message: "The source policy holds values Intune masks." }] }
    const container = await render()
    await toReview(container, ["Contoso Germany"])
    expect(container.textContent).toContain("Left out")
    const approve = () => button(container, /^Approve and copy/)!
    expect(approve().disabled).toBe(true)
    const ack = [...container.querySelectorAll<HTMLInputElement>('section[aria-label="Review"] input[type="checkbox"]')].find((input) => input.parentElement?.textContent?.includes("secrets in these policies are not copied"))!
    scenario.failPlan = true
    await click(ack)
    await until(() => container.textContent!.includes("Could not plan this copy."), "plan error")
    expect(ack.checked).toBe(false)
    expect(approve().disabled).toBe(true)
    scenario.failPlan = false
    await click(ack)
    await until(() => calls.filter((call) => call.action === "plan").length === 3 && approve().textContent === "Approve and copy to 1 tenant" && !approve().disabled, "plan with acknowledgement")
    expect(calls.filter((call) => call.action === "plan").at(-1)!.body.acknowledgeRedacted).toBe(true)
    await click(ack)
    expect(approve().disabled).toBe(true)
  })

  it("shows a target already in sync as skipped, writes nothing there and shows it green in the result", async () => {
    TENANTS[1]!.credentials.appId = TENUVAULT_CLIENT_ID
    scenario.items[B] = { action: "update", inSync: true }
    const container = await render()
    await toReview(container, ["Contoso Germany", "Contoso France"])
    const review = container.querySelector('section[aria-label="Review"]')!
    expect(review.textContent).toContain("Skip: already up to date")
    expect(review.textContent).toContain("Nothing is written.")
    expect(review.textContent).toContain("Already up to date")
    expect(calls.filter((call) => call.action === "preview").map((call) => call.tenantId)).toEqual([C])
    expect(access.refresh).not.toHaveBeenCalledWith(B)
    await click(button(container, "Approve and copy to 1 tenant"))
    await until(() => node(container, "Contoso France")?.className.includes("border-green-600") === true, "result")
    const germany = node(container, "Contoso Germany")
    expect(germany.getAttribute("aria-label")).toBe("Contoso Germany: Already up to date, nothing written. No backup taken.")
    expect(germany.className).toContain("border-green-600")
    expect(germany.querySelector("a")).toBeNull()
    for (const action of ["approve", "apply", "retry"]) expect(calls.filter((call) => call.action === action).map((call) => call.tenantId)).not.toContain(B)
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Copied to 1 tenant, 1 already up to date")
  })

  it("lets the admin finish when every target is already in sync, without writing", async () => {
    TENANTS[1]!.credentials.appId = TENUVAULT_CLIENT_ID
    scenario.items[B] = { action: "update", inSync: true }
    const container = await render()
    await toReview(container, ["Contoso Germany"])
    // Nothing is written, so the backup choice and its hint are not shown.
    const review = container.querySelector('section[aria-label="Review"]')!
    expect(review.querySelector("legend")).toBeNull()
    expect(review.textContent).not.toContain("Each target is backed up before anything is written.")
    expect(review.textContent).toContain("Nothing is written.")
    expect(button(container, "Continue: nothing to write")?.disabled).toBe(false)
    expect(access.refresh).not.toHaveBeenCalled()
    await click(button(container, "Continue: nothing to write"))
    await until(() => !!node(container, "Contoso Germany"), "result")
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Already up to date. Nothing was written.")
    expect(calls.map((call) => call.action)).not.toContain("approve")
    expect(container.textContent).not.toContain("Backup taken in each tenant")
  })

  it("leaves out a target without backup storage unless the backup is skipped", async () => {
    const container = await render()
    await toReview(container, ["Contoso Germany", "Contoso Japan"])
    expect(container.textContent).toContain("This tenant has no backup storage, so no backup can be taken. It is left out unless you choose Skip the backup.")
    expect(button(container, /^Approve and copy/)!.textContent).toBe("Approve and copy to 1 tenant")
    await click(container.querySelector<HTMLInputElement>('section[aria-label="Review"] input[value="none"]')!)
    expect(button(container, /^Approve and copy/)!.textContent).toBe("Approve and copy to 2 tenants")
  })
})

describe("Sync apply and result", () => {
  it("offers restore access and keeps Retry failed after a target write is refused before dispatch", async () => {
    const target = TENANTS[1]!
    target.credentials.appId = TENUVAULT_CLIENT_ID
    access.scopes = servicePack("intune", "restore").scopes
    scenario.failFirstApply = [B]
    scenario.applyFailureMessage = `Not sent, nothing was changed. ${PACK_REQUIRED}`
    const container = await render()
    await toReview(container, [target.name])
    access.scopes = []
    await click(button(container, "Approve and copy to 1 tenant"))
    await until(() => !!button(container, "Add access"), "restore access on the result")
    expect(button(container, "Retry failed")).toBeDefined()
    await click(button(container, "Add access"))
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog.querySelector("select")?.value).toBe("intune-restore")
  })

  it("B5 and B6: approves and applies each target on its own; a failed target offers Retry failed and never affects the other", async () => {
    scenario.failFirstApply = [C]
    const container = await render()
    await toReview(container, ["Contoso Germany", "Contoso France"])
    await click(button(container, "Approve and copy to 2 tenants"))
    await until(() => !!button(container, "Retry failed"), "result")
    const byTarget = (action: string) => calls.filter((call) => call.action === action).map((call) => ({ tenantId: call.tenantId, ...call.body }))
    expect(byTarget("approve")).toEqual([{ tenantId: B, id: `pr-${B}`, contentHash: HASH, targetFingerprint: FINGERPRINT, backup: "new" }, { tenantId: C, id: `pr-${C}`, contentHash: HASH, targetFingerprint: FINGERPRINT, backup: "new" }])
    expect(byTarget("apply")).toEqual([{ tenantId: B, id: `pr-${B}`, contentHash: HASH, confirm: true, backup: "new" }, { tenantId: C, id: `pr-${C}`, contentHash: HASH, confirm: true, backup: "new" }])
    for (const call of calls.filter((entry) => entry.action === "approve")) expect(call.body).not.toHaveProperty("reviewer")

    const germany = node(container, "Contoso Germany")
    expect(germany.getAttribute("aria-label")).toBe("Contoso Germany: 1 change verified. Backup taken first.")
    expect(germany.className).toContain("border-green-600")
    expect(button(germany, "Retry failed")).toBeUndefined()
    const intune = germany.querySelector<HTMLAnchorElement>("a")!
    expect(intune.textContent).toBe("Open Intune")
    expect(intune.href).toBe(`https://intune.microsoft.com/#@${B}/view/Microsoft_Intune_Workflows/PolicySummaryBlade/policyId/new-bbbb/isAssigned~/false/technology/mdm/templateId//platformName/windows10`)
    expect(intune.target).toBe("_blank")

    const france = node(container, "Contoso France")
    expect(france.className).toContain("border-red-500")
    expect(france.textContent).toContain("Nothing was copied.")
    expect(france.textContent).toContain("Intune answered 403")
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Copied to 1 of 2 tenants. 1 needs attention.")
    expect(container.textContent).toContain("Links saved for the next copy")
    expect(container.textContent).toContain("Backup taken in each tenant")
    expect(container.textContent).toContain("Recorded in the audit log")

    await click(button(france, "Retry failed"))
    await until(() => node(container, "Contoso France").className.includes("border-green-600"), "retried")
    // The change set's first apply stored the choice, so the retry names none and the route applies it.
    expect(byTarget("retry")).toEqual([{ tenantId: C, id: `pr-${C}`, contentHash: HASH, confirm: true }])
    expect(byTarget("apply")).toHaveLength(2)
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Copied to 2 tenants")
  })

  it("offers no retry for a target whose approval was refused, and applies the other", async () => {
    scenario.failApprove = [C]
    const container = await render()
    await toReview(container, ["Contoso Germany", "Contoso France"])
    await click(button(container, "Approve and copy to 2 tenants"))
    await until(() => node(container, "Contoso Germany")?.className.includes("border-green-600") === true && node(container, "Contoso France")?.className.includes("border-red-500") === true, "result")
    const france = node(container, "Contoso France")
    expect(france.textContent).toContain("Nothing was copied. Start a new copy to review it again.")
    expect(france.textContent).toContain("The target changed since the review. Plan again.")
    expect(button(france, "Retry failed")).toBeUndefined()
    expect(calls.filter((call) => call.action === "apply").map((call) => call.tenantId)).toEqual([B])
  })

  it("B6: applies with the skipped backup and says so on every target", async () => {
    const container = await render()
    await toReview(container, ["Contoso Germany"])
    await click(container.querySelector<HTMLInputElement>('section[aria-label="Review"] input[value="none"]')!)
    await click(button(container, "Approve and copy to 1 tenant"))
    await until(() => node(container, "Contoso Germany")?.className.includes("border-green-600") === true, "result")
    expect(calls.find((call) => call.action === "apply")!.body.backup).toBe("none")
    expect(node(container, "Contoso Germany").getAttribute("aria-label")).toBe("Contoso Germany: 1 change verified. No backup taken.")
    expect(container.textContent).toContain("Backup skipped")
  })

  it("opens a recent run in the result view from the stored records", async () => {
    const container = await render()
    await toReview(container, ["Contoso Germany"])
    await click(button(container, "Approve and copy to 1 tenant"))
    await until(() => node(container, "Contoso Germany")?.className.includes("border-green-600") === true, "result")
    await click(button(container, "Start a new copy"))
    await until(() => !!container.querySelector('section[aria-label="Recent copies"] button'), "recent syncs")
    await click(container.querySelector<HTMLButtonElement>('section[aria-label="Recent copies"] button')!)
    await until(() => node(container, "Contoso Germany")?.className.includes("border-green-600") === true, "reopened run")
  })
})

describe("Sync review round 1", () => {
  it("retries with the choice stored on the change set, never the backup choice of a newer draft", async () => {
    scenario.failBackup = [B]
    const container = await render()
    await toReview(container, ["Contoso Germany"])
    await click(button(container, "Approve and copy to 1 tenant"))
    await until(() => !!button(container, "Retry failed"), "failed backup")
    expect(node(container, "Contoso Germany").textContent).toContain("Retry backs up first.")
    // A newer draft chooses to skip the backup, then the first run is opened again.
    await click(button(container, "Start a new copy"))
    await toReview(container, ["Contoso Germany"])
    await click(container.querySelector<HTMLInputElement>('section[aria-label="Review"] input[value="none"]')!)
    const first = [...container.querySelectorAll<HTMLButtonElement>('section[aria-label="Recent copies"] button')].at(-1)!
    await click(first)
    await until(() => !!button(container, "Retry failed"), "reopened run")
    await click(button(container, "Retry failed"))
    await until(() => node(container, "Contoso Germany")?.className.includes("border-green-600") === true, "retried")
    const retry = calls.find((call) => call.action === "retry")!
    expect(retry.body).not.toHaveProperty("backup")
    expect(node(container, "Contoso Germany").getAttribute("aria-label")).toBe("Contoso Germany: 1 change verified. Backup taken first.")
  })

  it("counts only backups that completed, from the stored pre-change evidence", async () => {
    scenario.failBackup = [C]
    const container = await render()
    await toReview(container, ["Contoso Germany", "Contoso France"])
    await click(button(container, "Approve and copy to 2 tenants"))
    await until(() => !!button(container, "Retry failed") && node(container, "Contoso Germany")?.className.includes("border-green-600") === true, "result")
    const summary = container.querySelector('[aria-label="Summary"]')!.textContent
    expect(summary).toContain("Backup taken in 1 of 2 tenants")
    expect(summary).not.toContain("Backup taken in each tenant")
    expect(node(container, "Contoso Germany").getAttribute("aria-label")).toBe("Contoso Germany: 1 change verified. Backup taken first.")
  })

  it("shows no backup chip when the only requested backup never completed", async () => {
    scenario.failBackup = [B]
    const container = await render()
    await toReview(container, ["Contoso Germany"])
    await click(button(container, "Approve and copy to 1 tenant"))
    await until(() => !!button(container, "Retry failed"), "result")
    expect(container.textContent).not.toMatch(/Backup taken in|Backup skipped/)
  })

  it("keeps a pending apply and its late error in its own run", async () => {
    let release!: () => void
    scenario.hold = { tenantId: B, released: new Promise<void>((resolve) => { release = resolve }) }
    scenario.failFirstApply = [B]
    const container = await render()
    await toReview(container, ["Contoso Germany"])
    await click(button(container, "Approve and copy to 1 tenant"))
    await until(() => node(container, "Contoso Germany")?.className.includes("border-coral-500") === true, "first run writing")
    await click(button(container, "Start a new copy"))
    await toReview(container, ["Contoso Germany"])
    // The pending apply of the first run does not hold up the second.
    expect(button(container, "Approve and copy to 1 tenant")!.disabled).toBe(false)
    scenario.failFirstApply = []
    await click(button(container, "Approve and copy to 1 tenant"))
    await until(() => node(container, "Contoso Germany")?.className.includes("border-green-600") === true, "second run verified while the first is pending")
    release()
    await until(() => calls.filter((call) => call.action === "apply").length === 2 && !container.querySelector('[role="status"] .motion-safe\\:animate-spin'), "first run settled")
    await settle()
    const germany = node(container, "Contoso Germany")
    expect(germany.className).toContain("border-green-600")
    expect(germany.textContent).not.toContain("Intune answered 403")
  })

  it("shows Unknown with the reason when a target's status could not be read", async () => {
    scenario.statusError = { [C]: "The target tenant could not be read: Sign in again." }
    const container = await render()
    await until(() => !!container.querySelector('section[aria-label="Choose settings"] label span[title]'), "status chip")
    const chip = container.querySelector<HTMLElement>('section[aria-label="Choose settings"] label span[title]')!
    expect(chip.textContent).toBe("Unknown")
    expect(chip.title).toContain("Contoso France: The target tenant could not be read: Sign in again.")
  })

  it("matches the source tenant whatever the casing of its stored ID", async () => {
    const credentials = TENANTS[0]!.credentials
    credentials.tenantId = A.toUpperCase()
    try {
      const container = await render()
      const select = container.querySelector<HTMLSelectElement>('section[aria-label="Choose settings"] select')!
      expect(select.selectedOptions[0]?.textContent).toContain("Contoso Lab")
      // The option of the source itself is selected, not the first option React falls back to.
      expect(select.value).toBe(A)
    } finally {
      credentials.tenantId = A
    }
  })

  it("lists every run and marks the runs never applied", async () => {
    const container = await render()
    await toReview(container, ["Contoso Germany"])
    await click(button(container, "Back"))
    await click(button(container, "Review 1 tenant"))
    await until(() => calls.filter((call) => call.action === "plan").length === 2 && !!button(container, /^Approve and copy/) && !container.textContent?.includes("Checking"), "second review")
    await until(() => container.querySelectorAll('section[aria-label="Recent copies"] li').length > 0, "recent syncs")
    const rows = () => [...container.querySelectorAll('section[aria-label="Recent copies"] li')]
    // The draft the second review replaced stays listed; both were never applied.
    await until(() => rows().length === 2, "both runs")
    expect(rows().map((row) => row.textContent?.includes("Not applied"))).toEqual([true, true])
    await click(button(container, "Approve and copy to 1 tenant"))
    await until(() => node(container, "Contoso Germany")?.className.includes("border-green-600") === true, "applied")
    await until(() => !rows()[0]!.textContent?.includes("Not applied"), "applied run")
    expect(rows()[1]!.textContent).toContain("Not applied")
  })
})

describe("Sync review round 3", () => {
  /** Approves without a backup, has the apply refused before it claims the change set, then opens the run again in a fresh page. */
  async function refusedThenReopened() {
    scenario.conflictApply = [B]
    let container = await render()
    await toReview(container, ["Contoso Germany"])
    await click(container.querySelector<HTMLInputElement>('section[aria-label="Review"] input[value="none"]')!)
    await click(button(container, "Approve and copy to 1 tenant"))
    await until(() => !!button(container, "Retry failed"), "refused apply")
    for (const root of roots.splice(0)) act(() => root.unmount())
    document.body.replaceChildren()
    container = await render()
    await until(() => !!container.querySelector('section[aria-label="Recent copies"] button'), "recent syncs")
    await click(container.querySelector<HTMLButtonElement>('section[aria-label="Recent copies"] button')!)
    await until(() => !!button(container, "Retry failed"), "reopened run")
    return container
  }

  it("retries with the choice approved, after a refused apply and a fresh page", async () => {
    const container = await refusedThenReopened()
    expect(node(container, "Contoso Germany").textContent).toContain("Retry applies without a backup")
    await click(button(container, "Retry failed"))
    await until(() => node(container, "Contoso Germany")?.className.includes("border-green-600") === true, "retried")
    expect(calls.find((call) => call.action === "retry")!.body).not.toHaveProperty("backup")
    expect(node(container, "Contoso Germany").getAttribute("aria-label")).toBe("Contoso Germany: 1 change verified. No backup taken.")
  })

  it("applies from Details with the choice approved", async () => {
    const container = await refusedThenReopened()
    await click(button(node(container, "Contoso Germany"), "Details"))
    expect(container.textContent).toContain("Backup choice of this copy: applied without a backup.")
    await click(button(container, "Apply to tenant"))
    await until(() => !!button(document.body, "Apply without a backup"), "confirmation")
    expect(document.body.textContent).toContain("No backup runs: the current state of every affected object is captured first")
    await click(document.body.querySelector<HTMLInputElement>('[role="dialog"] input[type="checkbox"]')!)
    await click(button(document.body, "Apply without a backup"))
    await until(() => node(container, "Contoso Germany")?.className.includes("border-green-600") === true, "applied from details")
    const applies = calls.filter((call) => call.action === "apply")
    expect(applies.at(-1)!.body).not.toHaveProperty("backup")
    expect(node(container, "Contoso Germany").getAttribute("aria-label")).toBe("Contoso Germany: 1 change verified. No backup taken.")
  })
})

describe("CodeRabbit comments", () => {
  it("says on a target without backup storage that skipping the backup leaves no rollback", async () => {
    const container = await render()
    await toReview(container, ["Contoso Germany", "Contoso Japan"])
    const NOTE = "Rollback needs backup storage in this tenant. Without it, this copy cannot be rolled back from TenuVault."
    expect(container.textContent).not.toContain(NOTE)
    await click(container.querySelector<HTMLInputElement>('section[aria-label="Review"] input[value="none"]')!)
    const blocks = [...container.querySelectorAll('section[aria-label="Review"] .rounded-2xl.bg-gray-50')]
    expect(blocks.find((block) => block.textContent?.includes("Contoso Japan"))!.textContent).toContain(NOTE)
    expect(blocks.find((block) => block.textContent?.includes("Contoso Germany"))!.textContent).not.toContain(NOTE)
    expect(container.textContent).toContain("A rollback always backs up first, so it needs backup storage in the target tenant.")
  })

  it("counts rollback only where the target has backup storage", async () => {
    const container = await render()
    await toReview(container, ["Contoso Germany", "Contoso Japan"])
    await click(container.querySelector<HTMLInputElement>('section[aria-label="Review"] input[value="none"]')!)
    await click(button(container, "Approve and copy to 2 tenants"))
    await until(() => ["Contoso Germany", "Contoso Japan"].every((name) => node(container, name)?.className.includes("border-green-600")), "result")
    const summary = container.querySelector('[aria-label="Summary"]')!.textContent
    expect(summary).toContain("Rollback available in 1 of 2 tenants")
    expect(summary).not.toContain("Rollback available per tenant")
    expect(node(container, "Contoso Japan").textContent).toContain("Rollback needs backup storage in this tenant.")
    expect(node(container, "Contoso Germany").textContent).not.toContain("Rollback needs backup storage")
    await click(button(node(container, "Contoso Japan"), "Details"))
    expect(container.querySelector('section[aria-label="Details for Contoso Japan"]')!.textContent).toContain("Rollback needs backup storage in this tenant.")
  })

  it("keeps an opened recent sync when an abandoned plan finishes later", async () => {
    const container = await render()
    await toReview(container, ["Contoso Germany"])
    await click(button(container, "Approve and copy to 1 tenant"))
    await until(() => node(container, "Contoso Germany")?.className.includes("border-green-600") === true, "first run applied")
    await click(button(container, "Start a new copy"))
    await until(() => !!container.querySelector('section[aria-label="Choose settings"] input[type="checkbox"]'), "policies")
    await click(container.querySelector<HTMLInputElement>('section[aria-label="Choose settings"] input[type="checkbox"]')!)
    await click(button(container, "Copy 1 policy"))
    await until(() => !!container.querySelector('section[aria-label="Choose targets"] button[aria-pressed]'), "target cards")
    await click(card(container, "Contoso Germany"))
    let release!: () => void
    scenario.holdPlan = new Promise<void>((resolve) => { release = resolve })
    await click(button(container, "Review 1 tenant"))
    // While a plan runs, a recent sync cannot be opened.
    expect(container.querySelector<HTMLButtonElement>('section[aria-label="Recent copies"] button')!.disabled).toBe(true)
    await click(button(container, "Back"))
    await click(container.querySelector<HTMLButtonElement>('section[aria-label="Recent copies"] button')!)
    await until(() => node(container, "Contoso Germany")?.className.includes("border-green-600") === true, "opened run")
    release()
    await until(() => calls.filter((call) => call.action === "plan").length === 2, "late plan")
    await settle()
    await settle()
    expect(container.querySelector('section[aria-label="Copy result"]')).not.toBeNull()
    expect(node(container, "Contoso Germany").className).toContain("border-green-600")
    expect(container.querySelector('section[aria-label="Review"]')).toBeNull()
  })
})

describe("Sync flowchart motion", () => {
  const css = readFileSync("src/renderer/desktop.css", "utf8")
  const reduced = css.slice(css.lastIndexOf("@media (prefers-reduced-motion: reduce)"))

  it("B6: turns every Sync animation and transition off under reduced motion, so only end states show", () => {
    // Every Sync class that animates or transitions is listed in the reduced-motion block.
    const animated = new Set([...css.matchAll(/\.(sync-[a-z-]+)[^{]*\{[^}]*(animation|transition):/g)].map((match) => match[1]!))
    expect(animated.size).toBeGreaterThan(8)
    for (const name of animated) expect(reduced, name).toMatch(new RegExp(`\\.${name}\\b`))
    expect(reduced).toContain(".sync-link, .sync-ring, .sync-pop, .sync-check, .sync-node, .sync-step, .sync-fade, .sync-chip, .sync-beat { animation: none; transition: none; }")
    expect(reduced).toContain(".sync-pulse, .sync-ring, .sync-skeleton::after { display: none; }")
    // A link or check without its draw animation is drawn in full: its resting dash offset is 0.
    expect(css).toContain(".sync-link { stroke-dasharray: 1; stroke-dashoffset: 0;")
    expect(css).toContain(".sync-check { stroke-dasharray: 1; stroke-dashoffset: 0;")
  })

  it("keeps writing nodes and step content fully opaque: their entrances move and never fade", () => {
    const keyframes = (name: string) => css.slice(css.indexOf(`@keyframes ${name} {`), css.indexOf("}\n}", css.indexOf(`@keyframes ${name} {`)))
    for (const name of ["sync-enter", "sync-step"]) {
      expect(keyframes(name)).toContain("transform")
      expect(keyframes(name)).not.toContain("opacity")
    }
    expect(css).toMatch(/\.sync-node \{[^}]*animation: sync-enter/)
    expect(css).toMatch(/\.sync-step \{[^}]*animation: sync-step/)
  })
})

describe("Sync loading progression", () => {
  it("names what the plan reads, then shows each target checking until its own preview arrives", async () => {
    let releasePlan!: () => void
    let releasePreview!: () => void
    scenario.holdPlan = new Promise<void>((resolve) => { releasePlan = resolve })
    scenario.holdPreview = { tenantIds: [C], released: new Promise<void>((resolve) => { releasePreview = resolve }) }
    const container = await render()
    await until(() => !!container.querySelector('input[type="checkbox"]'), "policies")
    await click(container.querySelector<HTMLInputElement>('section[aria-label="Choose settings"] input[type="checkbox"]')!)
    await click(button(container, "Copy 1 policy"))
    await until(() => !!container.querySelector('section[aria-label="Choose targets"] button[aria-pressed]'), "target cards")
    for (const name of ["Contoso Germany", "Contoso France"]) await click(card(container, name))
    await click(button(container, "Review 2 tenants"))
    const review = () => container.querySelector('section[aria-label="Review"]')!
    // The plan request is running: the panel names the source and the number of targets.
    expect(review().querySelector('[role="status"]')?.textContent).toContain("Reading Contoso Lab and 2 target tenants")
    expect(review().querySelector(".run-indeterminate")).not.toBeNull()
    expect(review().textContent).not.toContain("Contoso Germany")
    // Nothing is ready yet, so the button names no count and stays disabled.
    expect(button(container, /^Approve and copy/)!.textContent).toBe("Approve and copy")
    expect(button(container, /^Approve and copy/)!.disabled).toBe(true)
    releasePlan()
    // Germany's preview arrives; France's is still being read.
    await until(() => review().textContent?.includes("Ready: 0 changes") === true, "Germany checked")
    const blocks = () => [...review().querySelectorAll(".rounded-2xl.bg-gray-50")]
    const france = () => blocks().find((block) => block.textContent?.includes("Contoso France"))!
    const germany = () => blocks().find((block) => block.textContent?.includes("Contoso Germany"))!
    expect(france().textContent).toContain("Checking against the live tenant")
    expect(germany().textContent).not.toContain("Checking against the live tenant")
    expect(button(container, /^Approve and copy/)!.disabled).toBe(true)
    releasePreview()
    await until(() => !france().textContent?.includes("Checking against the live tenant"), "France checked")
    expect(france().textContent).toContain("Ready: 1 change")
    expect(button(container, /^Approve and copy/)!.disabled).toBe(false)
  })

  it("shows the policies loading as skeleton rows, then the rows and their status chips", async () => {
    let release!: () => void
    scenario.holdPolicies = new Promise<void>((resolve) => { release = resolve })
    const container = await render()
    // Before the policies answer, placeholder rows stand in for them.
    expect(container.querySelector('section[aria-label="Choose settings"] [aria-label="Loading policies"]')).not.toBeNull()
    release()
    await until(() => !!container.querySelector('section[aria-label="Choose settings"] input[type="checkbox"]'), "policies")
    expect(container.querySelector('[aria-label="Loading policies"]')).toBeNull()
    await until(() => container.textContent?.includes("Up to date in Contoso Germany") === true, "status chip")
    expect(container.querySelector('section[aria-label="Choose settings"] .sync-fade')).not.toBeNull()
  })

  it("reads the sync status again on Start a new sync, so a chip never keeps a state from before", async () => {
    const container = await render()
    await toReview(container, ["Contoso Germany"])
    await click(button(container, "Approve and copy to 1 tenant"))
    await until(() => node(container, "Contoso Germany")?.className.includes("border-green-600") === true, "result")
    const before = calls.filter((call) => call.action === "status").length
    await click(button(container, "Start a new copy"))
    await until(() => calls.filter((call) => call.action === "status").length > before, "status read again")
  })
})

describe("Sync runs planned and never approved", () => {
  /** Plans a run to Germany and France, then opens it again in a fresh page from Recent syncs. */
  async function plannedThenReopened() {
    let container = await render()
    await toReview(container, ["Contoso Germany", "Contoso France"])
    for (const root of roots.splice(0)) act(() => root.unmount())
    document.body.replaceChildren()
    container = await render()
    await until(() => !!container.querySelector('section[aria-label="Recent copies"] li button'), "recent syncs")
    await click(container.querySelector<HTMLButtonElement>('section[aria-label="Recent copies"] li button')!)
    await until(() => !!button(container, /Continue to review/), "planned run")
    return container
  }

  it("shows the run as planned, not approved yet, and continues it at Review with its stored plan", async () => {
    const container = await plannedThenReopened()
    const result = container.querySelector<HTMLElement>('section[aria-label="Copy result"]')!
    expect(result.querySelector('[role="status"]')?.textContent).toBe("Planned, not approved yet")
    expect(button(result, "Discard")).toBeDefined()
    expect(result.textContent).not.toContain("Nothing was copied. No target was approved.")
    const previews = calls.filter((call) => call.action === "preview").length
    await click(button(container, /Continue to review/))
    await until(() => !!button(container, /^Approve and copy/) && !container.textContent?.includes("Checking"), "review again")
    // The same run, read against each live tenant again; nothing was planned anew.
    expect(calls.filter((call) => call.action === "plan")).toHaveLength(1)
    expect(calls.filter((call) => call.action === "preview").length).toBe(previews + 2)
    expect(container.querySelector('ol[aria-label="Steps"] [aria-current="step"]')?.textContent).toContain("Review")
    expect(button(container, "Approve and copy to 2 tenants")!.disabled).toBe(false)
    await click(button(container, "Approve and copy to 2 tenants"))
    await until(() => ["Contoso Germany", "Contoso France"].every((name) => node(container, name)?.className.includes("border-green-600")), "applied")
    expect(calls.filter((call) => call.action === "approve").map((call) => call.body.id)).toEqual([`pr-${B}`, `pr-${C}`])
  })

  it("discards the run: it leaves Recent syncs and the page starts a new sync", async () => {
    const container = await plannedThenReopened()
    await click(button(container, "Discard"))
    await until(() => !!container.querySelector('section[aria-label="Choose settings"]'), "new sync")
    expect(calls.filter((call) => call.action === "discard-run").map((call) => call.body.id)).toEqual(["00000001-0000-4000-8000-000000000000"])
    await until(() => container.querySelector('section[aria-label="Recent copies"]')?.textContent?.includes("No copies from Contoso Lab yet.") === true, "list without the run")
  })

  it("shows the refusal when the run can no longer be discarded", async () => {
    const container = await plannedThenReopened()
    // Another window approved a target in the meantime.
    const entry = [...runs.values()][0]!
    ;(entry.targets[0]!.changeSet as { status: string }).status = "approved"
    await click(button(container, "Discard"))
    await until(() => !!container.querySelector('section[aria-label="Copy result"] [role="alert"]'), "refusal")
    expect(container.querySelector('section[aria-label="Copy result"] [role="alert"]')!.textContent).toBe("A target of this copy was approved, so it cannot be discarded. Open it to see its result.")
  })

  it("lists runs with an outcome chip, the source and targets, and a relative time with the full date", async () => {
    const container = await render()
    await toReview(container, ["Contoso Germany", "Contoso France"])
    await until(() => container.querySelectorAll('section[aria-label="Recent copies"] li').length === 1, "recent syncs")
    const row = container.querySelector('section[aria-label="Recent copies"] li')!
    expect(row.textContent).toContain("Not applied")
    expect(row.querySelector("svg")).not.toBeNull()
    expect(row.textContent).toContain("Contoso Lab")
    expect(row.textContent).toContain("2 targets")
    expect(row.textContent).not.toContain("->")
    const time = row.querySelector("time")!
    expect(time.getAttribute("title")).toMatch(/2026/)
    expect(time.textContent).toMatch(/ago|yesterday|just now|last|in /)
  })
})

function windowsAccess(governed: Set<string>) {
  vi.stubGlobal("navigator", { platform: "Win32" })
  vi.stubGlobal("tenuvault", { backups: {
    effectiveAccess: async (id: string) => ({ governed: governed.has(id), available: true, rights: { restore: ["intune"] } }),
    onAccessChanged: () => () => {},
  } })
}

it("requires a backup if any selected target becomes governed, even one without storage", async () => {
  const governed = new Set([A])
  windowsAccess(governed)
  const container = await render()
  await toReview(container, ["Contoso Germany", "Contoso Japan"])
  const skip = container.querySelector<HTMLInputElement>('input[value="none"]')!
  await click(skip)
  expect(skip.checked).toBe(true)
  governed.add(D)
  await act(async () => { window.dispatchEvent(new Event("focus")) })
  expect(skip.disabled).toBe(true)
  expect(skip.checked).toBe(false)
  expect(container.textContent).toContain("The Windows service requires a pre-change backup.")
  expect(container.textContent).not.toContain("unless you choose Skip the backup")
  await click(button(container, "Approve and copy to 1 tenant"))
  await until(() => calls.some(call => call.action === "apply"), "backed-up copy")
  expect(calls.filter(call => call.action === "approve").map(call => [call.tenantId, call.body.backup])).toEqual([[B, "new"]])
})

it.each(["approved", "failed"])("offers a new backed-up copy when a target with a stored skip becomes governed (%s)", async status => {
  const governed = new Set<string>()
  windowsAccess(governed)
  if (status === "approved") scenario.conflictApply = [B]
  else scenario.failFirstApply = [B]
  const container = await render()
  await toReview(container, ["Contoso Germany"])
  await click(container.querySelector<HTMLInputElement>('input[value="none"]')!)
  await click(button(container, "Approve and copy to 1 tenant"))
  await until(() => !!button(container, "Retry failed"), "failed copy")
  governed.add(B)
  await act(async () => { window.dispatchEvent(new Event("focus")) })
  expect(button(container, "Retry failed")?.disabled).toBe(true)
  expect(node(container, "Contoso Germany").textContent).toContain("Start a new copy")
  await click(button(container, "Details"))
  expect(button(container, "Apply to tenant")).toBeUndefined()
  expect(button(container, "Reconcile and retry")).toBeUndefined()
  await click(button(container, "Start a new copy"))
  await toReview(container, ["Contoso Germany"])
  expect(container.querySelector<HTMLInputElement>('input[value="new"]')!.checked).toBe(true)
  await click(button(container, "Approve and copy to 1 tenant"))
  await until(() => node(container, "Contoso Germany")?.textContent?.includes("Backup taken first") === true, "new copy")
  expect(calls.filter(call => call.action === "approve").map(call => call.body.backup)).toEqual(["none", "new"])
})
