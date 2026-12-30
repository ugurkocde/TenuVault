import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, describe, expect, it, vi } from "vitest"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const tenant = (id: number, tenantId: string) => ({
  id, name: `Tenant ${id}`,
  credentials: { tenantId, appId: "app", clientSecret: "secret" },
  resources: { storageAccountName: `storage${id}` },
})
const state = vi.hoisted(() => ({ loaded: true, missing: false, error: null as string | null, refresh: vi.fn(async () => {}), plan: "pro" as "pro" | "community" | "msp", auditLog: undefined as false | undefined, tenants: [] as ReturnType<typeof tenant>[], select: vi.fn(), selected: null as null | ReturnType<typeof tenant> }))
vi.mock("~/contexts/TenantContext", () => ({ useTenants: () => state.tenants, useSelectedTenant: () => ({ setSelectedTenantId: state.select, selectedTenant: state.selected }) }))
vi.mock("@desktop/lib/license", () => ({ useLicense: () => ({ status: state.loaded ? {} : null, error: state.error, refresh: state.refresh }),
  tenantLicense: () => state.loaded && !state.missing ? state : undefined,
  tenantPlan: () => state.loaded && !state.missing ? state.plan : null, }))
vi.mock("@desktop/lib/toast", () => ({ toast: vi.fn() }))
vi.mock("@desktop/components/PlanPromptButton", () => ({ PlanPromptButton: () => null }))

import AuditPage from "../../src/portal/app/portal/audit/page"

const entry = (index: number, tag = "") => ({
  id: `event-${tag}${index}`, timestamp: new Date(Date.UTC(2026, 9, 1, 0, 0, index)).toISOString(), eventType: "BACKUP_COMPLETED", severity: "INFO", result: "SUCCESS",
  action: `${tag}action ${index}`, user: { name: "Admin", email: "admin@example.test" }, resource: { type: "backup", name: `${tag}backup ${index}` },
})

type LogsCall = { tenantId: string; filter: { limit: number; offset: number; searchQuery?: string; eventTypes?: string[] } }

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.replaceChildren()
  state.loaded = true
  state.error = null
  state.missing = false
  state.refresh.mockClear()
  state.plan = "pro"
  state.auditLog = undefined
  state.tenants = []
  vi.unstubAllGlobals()
})

/** Answers each logs request with `count(call)` entries; stats are empty. */
function stubApi(count: (call: LogsCall) => number, details?: { permission: string }) {
  const calls: LogsCall[] = []
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    if (String(input) === "/api/audit/stats") return Response.json({ data: { summary: { totalEvents: 0, successRate: "0%" } } })
    if (String(input) === "/api/list-backups") return Response.json({ backups: [] })
    calls.push(body)
    return Response.json({ data: Array.from({ length: count(body) }, (_, index) => ({ ...entry(body.filter.offset + index), details })), pendingCount: 0 })
  }))
  return calls
}

async function render(path = "/") {
  const root = createRoot(document.body.appendChild(document.createElement("div")))
  roots.push(root)
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: [path] }, createElement(AuditPage))))
  return root
}

const text = () => document.body.textContent ?? ""
const button = (label: string) => [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label) as HTMLButtonElement

// Tests that render pages of 50 audit rows in jsdom do fixed CPU bound work that runs several
// times slower on a loaded machine, so they get more than the 5 second default.
const RENDER_TIMEOUT = { timeout: 30_000 }

describe("Audit log paging", () => {
  it("names both watcher permissions in the action column", async () => {
    state.selected = tenant(1, "one")
    stubApi(() => 1, { permission: "restore+config.edit" })
    await render()
    expect(text()).toContain("action 0 · Restore and edit configuration")
  })

  it("keeps the audit heading while the initial license check is pending", async () => {
    state.selected = tenant(1, "one")
    state.loaded = false
    stubApi(() => 0)
    await render()
    expect(document.querySelector("h1")?.textContent).toBe("Audit trail")
    expect(document.querySelector(".animate-spin")).toBeTruthy()
    expect(text()).not.toContain("Enterprise")
    expect(fetch).not.toHaveBeenCalled()
  })

  it("offers a retry when the initial license check fails", async () => {
    state.selected = tenant(1, "one")
    state.loaded = false
    state.error = "Check failed"
    stubApi(() => 0)
    await render()
    expect(text()).toContain("Could not load license status")
    expect(text()).toContain("Check failed")
    await act(async () => button("Retry").click())
    expect(state.refresh).toHaveBeenCalledOnce()
    expect(fetch).not.toHaveBeenCalled()
  })

  it("offers a retry for a tenant missing from a loaded status", async () => {
    state.selected = tenant(1, "one")
    state.missing = true
    stubApi(() => 0)
    await render()
    expect(text()).toContain("Could not load license status")
    expect(document.querySelector(".animate-spin")).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    ["pro", undefined, true],
    ["pro", false, false],
    ["msp", undefined, true],
    ["msp", false, true],
    ["community", undefined, false],
  ] as const)("uses the %s audit claim %s for the page and cleanup button", async (plan, auditLog, allowed) => {
    state.selected = tenant(1, "one")
    state.plan = plan
    state.auditLog = auditLog
    stubApi(() => 0)
    await render()
    if (allowed) {
      expect(fetch).toHaveBeenCalled()
      expect(text()).not.toContain("Enterprise")
      expect(button("Export evidence")).toBeDefined()
      expect(button("Remove entries older than 90 days").getAttribute("aria-disabled")).toBeNull()
    } else {
      expect(fetch).toHaveBeenCalledWith("/api/list-backups", expect.anything())
      expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining("/audit/"), expect.anything())
      expect(text()).toContain("Recent activity")
    }
  })

  it("offers setup when empty and lets an admin select a connected tenant", async () => {
    state.selected = null
    const root = await render()
    expect(document.querySelector('a[href="/portal/onboarding"]')?.textContent).toBe("Connect a tenant")
    expect(button("Export evidence")).toBeUndefined()
    state.tenants = [tenant(1, "one"), tenant(2, "two")]
    await act(async () => root.render(createElement(MemoryRouter, null, createElement(AuditPage))))
    const picker = document.querySelector("select")!
    await act(async () => {
      picker.value = "2"
      picker.dispatchEvent(new Event("change", { bubbles: true }))
    })
    expect(state.select).toHaveBeenCalledWith(2)
  })

  it("shows linked and selected audit filters when the panel reopens", async () => {
    state.selected = tenant(1, "fixture")
    stubApi(() => 0)
    await render("/?event=BACKUP_FAILED")
    expect(button("Export evidence").disabled).toBe(true)
    await act(async () => button("Filters").click())
    const selects = document.querySelectorAll<HTMLSelectElement>("select[multiple]")
    const severity = selects[1]!
    const result = selects[2]!
    expect(selects[0]?.value).toBe("BACKUP_FAILED")
    for (const select of [severity, result]) {
      await act(async () => {
        select.options[1]!.selected = true
        select.dispatchEvent(new Event("change", { bubbles: true }))
      })
    }
    await act(async () => button("Filters").click())
    await act(async () => button("Filters").click())
    expect([...document.querySelectorAll<HTMLSelectElement>("select[multiple]")].map(select => select.value))
      .toEqual(["BACKUP_FAILED", severity.options[1]!.value, result.options[1]!.value])
  })

  it("shows more available instead of a made-up total while another page exists", RENDER_TIMEOUT, async () => {
    state.selected = tenant(1, "11111111-1111-1111-1111-111111111111")
    const calls = stubApi((call) => Math.min(call.filter.limit, 51 - call.filter.offset))
    await render()
    expect(calls.at(-1)!.filter).toMatchObject({ limit: 51, offset: 0 })
    expect(text()).toContain("Showing 1 to 50, more available")
    expect(text()).not.toContain("1000")
    expect(button("Next").disabled).toBe(false)

    await act(async () => button("Next").click())
    expect(calls.at(-1)!.filter).toMatchObject({ offset: 50 })
    expect(text()).toContain("Showing 51 to 51 of 51 entries")
    expect(button("Next").disabled).toBe(true)
  })

  it("fetches only page 1 after a filter changes on a later page", RENDER_TIMEOUT, async () => {
    state.selected = tenant(1, "11111111-1111-1111-1111-111111111111")
    const calls = stubApi((call) => Math.min(call.filter.limit, 200 - call.filter.offset))
    await render()
    await act(async () => button("Next").click())
    await act(async () => button("Next").click())
    expect(calls.at(-1)!.filter.offset).toBe(100)

    await act(async () => button("Filters").click())
    const before = calls.length
    const select = document.querySelector("select")!
    await act(async () => {
      ;[...select.options].find((option) => option.value === "BACKUP_FAILED")!.selected = true
      select.dispatchEvent(new Event("change", { bubbles: true }))
    })
    expect(calls.slice(before).map((call) => call.filter)).toEqual([expect.objectContaining({ offset: 0, eventTypes: ["BACKUP_FAILED"] })])
    expect(text()).toContain("Showing 1 to 50")
  })

  it("starts a search at page 1", RENDER_TIMEOUT, async () => {
    state.selected = tenant(1, "11111111-1111-1111-1111-111111111111")
    const calls = stubApi((call) => Math.min(call.filter.limit, 200 - call.filter.offset))
    await render()
    await act(async () => button("Next").click())
    const input = document.querySelector<HTMLInputElement>('input[type="search"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "firewall")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    const before = calls.length
    await act(async () => input.form!.requestSubmit())
    expect(calls.slice(before).map((call) => call.filter)).toEqual([expect.objectContaining({ offset: 0, searchQuery: "firewall" })])
    expect(text()).toContain("Showing 1 to 50")
  })

  it("exports with the submitted search, not the text typed after it", async () => {
    state.selected = tenant(1, "11111111-1111-1111-1111-111111111111")
    const exported: Array<{ searchQuery?: string }> = []
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      if (String(input) === "/api/audit/stats") return Response.json({ data: { summary: { totalEvents: 0, successRate: "0%" } } })
      if (String(input) === "/api/audit/export") {
        exported.push(body.exportOptions.filter)
        return new Response("[]", { headers: { "content-type": "application/json" } })
      }
      return Response.json({ data: [entry(0)], pendingCount: 0 })
    }))
    Object.assign(URL, { createObjectURL: vi.fn(() => "blob:export"), revokeObjectURL: vi.fn() })
    await render()
    const input = document.querySelector<HTMLInputElement>('input[type="search"]')!
    const type = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
        input.dispatchEvent(new Event("input", { bubbles: true }))
      })
    }
    await type("alpha")
    await act(async () => input.form!.requestSubmit())
    await type("beta")

    const trigger = [...document.querySelectorAll("button")].find((item) => item.textContent?.includes("Export"))!
    await act(async () => { trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); trigger.click() })
    const item = [...document.querySelectorAll("[role=menuitem]")].find((entry) => entry.textContent?.includes("Export as JSON")) as HTMLElement
    await act(async () => { item.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })); item.click() })
    expect(exported.length).toBeGreaterThan(0)
    for (const filter of exported) expect(filter).toMatchObject({ searchQuery: "alpha" })
  })

  it("keeps the page when the selected tenant object is replaced by a background update", RENDER_TIMEOUT, async () => {
    state.selected = tenant(1, "11111111-1111-1111-1111-111111111111")
    const calls = stubApi((call) => Math.min(call.filter.limit, 200 - call.filter.offset))
    const root = await render()
    await act(async () => button("Next").click())
    const before = calls.length
    state.selected = { ...state.selected, name: "Tenant 1 after backup" }
    await act(async () => root.render(createElement(MemoryRouter, null, createElement(AuditPage))))
    expect(calls.length).toBe(before)
    expect(text()).toContain("Showing 51 to 100")
  })

  it("shows the real count when everything fits on one page", async () => {
    state.selected = tenant(1, "11111111-1111-1111-1111-111111111111")
    stubApi(() => 3)
    await render()
    expect(text()).toContain("Showing 1 to 3 of 3 entries")
    expect(button("Next").disabled).toBe(true)
  })
})

describe("Audit log after switching tenants", () => {
  it("ignores a slower response for the previous tenant", async () => {
    const a = tenant(1, "11111111-1111-1111-1111-111111111111")
    const b = tenant(2, "22222222-2222-2222-2222-222222222222")
    state.selected = a
    const pending: Array<{ tenantId: string; resolve: () => void }> = []
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve) => {
      const body = JSON.parse(String(init?.body))
      const tag = body.tenantId === a.credentials.tenantId ? "a-" : "b-"
      const stats = String(input) === "/api/audit/stats"
      pending.push({ tenantId: body.tenantId, resolve: () => resolve(stats
        ? Response.json({ data: { summary: { totalEvents: tag === "a-" ? 111 : 222, successRate: "100%" } } })
        : Response.json({ data: [entry(1, tag)], pendingCount: 0 })) })
    })))
    const root = await render()
    state.selected = b
    await act(async () => root.render(createElement(MemoryRouter, null, createElement(AuditPage))))
    // Tenant B answers first, then tenant A's slow query arrives.
    for (const request of pending.filter((item) => item.tenantId === b.credentials.tenantId)) await act(async () => request.resolve())
    for (const request of pending.filter((item) => item.tenantId === a.credentials.tenantId)) await act(async () => request.resolve())
    expect(text()).toContain("b-action 1")
    expect(text()).not.toContain("a-action 1")
    expect(text()).toContain("222")
    expect(text()).not.toContain("111")
  })
})

it.each(["tenant", "storage", "access"])("discards a pending export and cleanup after a change of %s", async change => {
  state.selected = tenant(1, "one")
  const pending: Array<() => void> = []
  const reads: string[] = []
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit) => {
    if (input.endsWith("/list-backups")) return Response.json({ backups: [] })
    if (JSON.parse(String(init.body)).preview) return Response.json({ count: 3, cutoff: new Date().toISOString() })
    if (input.endsWith("/export") || input.endsWith("/cleanup")) {
      return new Promise<Response>(resolve => pending.push(() => resolve(Response.json({ success: true }))))
    }
    reads.push(input)
    return Response.json({ data: input.endsWith("/stats") ? null : [entry(0)] })
  }))
  Object.assign(URL, { createObjectURL: vi.fn(), revokeObjectURL: vi.fn() })
  const root = await render()
  const trigger = button("Export evidence")
  await act(async () => { trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); trigger.click() })
  const item = document.querySelector<HTMLElement>("[role=menuitem]")!
  await act(async () => { item.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })); item.click() })
  await act(async () => button("Remove entries older than 90 days").click())
  await act(async () => button("Remove entries").click())
  expect(pending.length).toBeGreaterThanOrEqual(2)
  if (change === "tenant") state.selected = tenant(2, "two")
  if (change === "storage") state.selected.resources.storageAccountName = "newstore"
  if (change === "access") state.auditLog = false
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(AuditPage))))
  const before = reads.length
  await act(async () => pending.forEach(resolve => resolve()))
  expect(reads).toHaveLength(before)
  expect(URL.createObjectURL).not.toHaveBeenCalled()
})

it("applies review before paging and opens related events for the same operation", async () => {
  state.selected = tenant(1, "one")
  const filters: Array<{ needsReview?: boolean; operationId?: string }> = []
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit) => {
    if (input.endsWith("/stats")) return Response.json({ data: null })
    const { filter } = JSON.parse(String(init.body))
    filters.push(filter)
    return Response.json({ data: [{ ...entry(filter.operationId ? 2 : 1), context: { correlationId: "op" } }] })
  }))
  await render()
  await act(async () => button("Needs review").click())
  expect(filters.at(-1)).toMatchObject({ needsReview: true, offset: 0 })
  await act(async () => document.querySelector<HTMLButtonElement>("tbody button")!.click())
  expect(filters.at(-1)?.operationId).toBe("op")
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("action 2")
})

it.each(["community", "pro"] as const)("opens only the newest five backups on restricted %s", async plan => {
  state.selected = tenant(3, "recent-" + plan)
  state.plan = plan
  state.auditLog = false
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    expect(path).toBe("/api/list-backups")
    return Response.json({ backups: Array.from({ length: 7 }, (_, index) => ({
      id: "run-" + index, timestamp: new Date(1700000000000 + index * 1000).toISOString(), status: index === 6 ? "Failed" : "Success", type: "scheduled",
    })) })
  }))
  await render()
  expect([...document.querySelectorAll('a[href*="?backup="]')].map(a => a.getAttribute("href"))).toEqual(
    [6, 6, 5, 4, 3, 2].map(index => "/portal/backup?backup=run-" + index))
  expect(text()).not.toContain("Export evidence")
})

it("shows the scheduled trigger for a documentation export without a job", async () => {
  state.selected = tenant(1, "one")
  const log = { ...entry(1), eventType: "CONFIG_EXPORTED", action: "Export scheduled documentation", details: { trigger: "scheduled" } }
  vi.stubGlobal("fetch", vi.fn(async (path: string) => Response.json(path.endsWith("stats") ? {} : { data: [log] })))
  await render()
  expect(document.querySelector("tbody td:nth-child(4) span")?.textContent).toBe("scheduled")
})

it("shows coverage lists, neutral starts and copyable raw event details", async () => {
  state.selected = tenant(1, "one")
  vi.stubGlobal("fetch", vi.fn(async (path: string) => path.endsWith("stats") ? Response.json({}) :
    Response.json({ data: [{ ...entry(1), details: { outcome: "started" } }] })))
  await render()
  expect(text()).toContain("Not recorded")
  expect(document.querySelector("tbody .lucide-circle-check-big")).toBeNull()
  await act(async () => document.querySelector<HTMLButtonElement>("tbody button")!.click())
  expect(document.querySelector('[role="dialog"] details')?.textContent).toContain("event-1")
  expect(button("Copy")).toBeTruthy()
})

it("places the closed whole-history inventory after activity and reports the total and unreadable files", async () => {
  state.selected = tenant(1, "one")
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    if (path.endsWith("stats")) return Response.json({})
    const body = JSON.parse(String(init.body))
    return Response.json(body.unassigned ? { total: 130, unreadable: 2, data: [entry(2)] } : { canReadUnassigned: true, data: [entry(1)] })
  }))
  await render()
  const panel = [...document.querySelectorAll("details")].find(el => el.querySelector("summary")?.textContent?.includes("Not assigned to a tenant"))
  expect(panel?.open).toBe(false)
  expect(panel?.querySelector("summary")?.textContent).not.toContain("(130)")
  expect(vi.mocked(fetch).mock.calls.some(([, init]) => JSON.parse(String(init?.body)).unassigned)).toBe(false)
  await act(async () => { panel!.open = true; panel!.dispatchEvent(new Event("toggle")) })
  expect(panel?.querySelector("summary")?.textContent).toContain("(130)")
  expect(panel?.textContent).toContain("Files that could not be read: 2")
  expect(panel?.querySelector("table")?.textContent).toContain("action 2")
  expect(document.querySelector("table")?.textContent).not.toContain("action 2")
  expect(text().indexOf("Recorded activity")).toBeLessThan(text().indexOf("Not assigned to a tenant"))
})

it("accepts only the displayed gap and keeps the accepted fact in storage details", async () => {
  state.selected = tenant(1, "one")
  const time = "2026-10-01T01:00:00Z"
  let accepted: { at: string; by: string } | undefined
  let finish!: () => void
  const reload = new Promise<void>(resolve => { finish = resolve })
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    if (path.endsWith("stats")) return Response.json({})
    const input = JSON.parse(String(init.body))
    if (input.acceptGaps) {
      expect(input.acceptGaps).toEqual([{ id: "gap", count: 2 }])
      accepted = { at: time, by: "Alex" }
    } else if (accepted) await reload
    return Response.json({ Coverage: { knownGaps: [{ id: "gap", source: "desktop", noticed: time, range: null, count: 2, accepted }] }, data: [entry(1)] })
  }))
  await render()
  expect(document.querySelector("[data-audit-notice]")?.textContent).toContain("Recording failed")
  await act(async () => button("Accept").click())
  expect(button("Accept").disabled).toBe(true)
  await act(async () => finish())
  expect(document.querySelector("[data-audit-notice]")).toBeNull()
  expect(text()).toContain("Accepted by Alex")
})

it.each([51, 52, 500])("healthy paging has no coverage warning (%i)", async total => {
  state.selected = tenant(1, "one")
  stubApi(() => total)
  await render()
  expect(document.querySelector("[data-audit-notice]")).toBeNull()
}, 30000)

it("only offers cloud recovery for a current confirmed backlog", async () => {
  state.selected = tenant(1, "one")
  vi.stubGlobal("fetch", vi.fn(async (path: string) => path.endsWith("stats") ? Response.json({}) :
    Response.json({ data: [], Coverage: { knownGaps: [], cloud: { linked: true, readable: true, waiting: 4 } } })))
  await render()
  expect(document.querySelector("[data-audit-notice] a")?.getAttribute("href")).toContain("runner=azure")
})

it("shows unavailable and read facts in storage without a notice", async () => {
  state.selected = tenant(1, "one")
  vi.stubGlobal("fetch", vi.fn(async (path: string) => path.endsWith("stats") ? Response.json({}) :
    Response.json({ data: [], Coverage: { knownGaps: [], desktopWaiting: 3, unreadableFiles: 1, unassignedExcluded: 2, incompleteDetails: 1,
      service: { connected: true, readable: false, waiting: 4, lastCopy: null }, cloud: { linked: true, readable: false, waiting: null } } })))
  await render()
  expect(document.querySelector("[data-audit-notice]")).toBeNull()
  expect(document.querySelector("details")?.textContent).toContain("Status unavailable")
  expect(text()).toContain("Files that could not be read: 1")
})

it.each(["history", "recoverAudit"])("clears service gaps after %s succeeds", async action => {
  state.selected = tenant(1, "one")
  let healthy = false
  const managed = vi.fn(async () => { healthy = true })
  vi.doMock("@desktop/lib/bridge", () => ({ bridge: { backups: { managed } } }))
  vi.stubGlobal("fetch", vi.fn(async (path: string) => path.endsWith("stats") ? Response.json({}) :
    Response.json({ data: [], Coverage: { knownGaps: [], service: { connected: true, readable: true,
      waiting: !healthy && action === "recoverAudit" ? 2 : 0, lastCopy: !healthy && action === "history" ? null : new Date().toISOString() } } })))
  try {
    await render()
    const first = document.querySelector<HTMLButtonElement>("[data-audit-notice] button")!
    await act(async () => first.click())
    if (action === "recoverAudit") {
      expect(managed).not.toHaveBeenCalled()
      const accept = [...document.querySelectorAll("button")].find(button => button !== first && button.textContent === "Recover waiting entries")!
      await act(async () => accept.click())
    }
    await vi.waitFor(() => expect(managed).toHaveBeenCalledWith("one", { action }))
    expect(document.querySelector("[data-audit-notice]")).toBeNull()
  } finally { vi.doUnmock("@desktop/lib/bridge") }
})

it("describes different service storage and partial scans without offering a local copy", async () => {
  state.selected = tenant(1, "one")
  vi.stubGlobal("fetch", vi.fn(async (path: string) => path.endsWith("stats") ? Response.json({}) :
    Response.json({ data: [], Coverage: { knownGaps: [], service: { connected: true, readable: true, storage: "tvlocal-one",
      storageDiffers: true, waiting: 0, lastCopy: null }, cloud: { linked: true, readable: true, waiting: 3, scanPartial: true, olderUnchecked: true } } })))
  await render()
  expect(text()).toContain("Service storage differs from this trail")
  expect(text()).toContain("Scan partial")
  expect(text()).toContain("Older receipts not checked")
  expect(document.querySelector("[data-audit-notice]")?.textContent).toContain("at least 3 entries waiting")
  expect(document.querySelector("[data-audit-notice] button")).toBeNull()
})
