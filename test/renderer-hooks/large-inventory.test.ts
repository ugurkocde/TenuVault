import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { ACCESS_ERRORS } from "../../src/shared/managed-access"
import { InventoryDialog, LargeComparison } from "../../src/portal/components/backup/large-inventory"
const reason = vi.hoisted(() => vi.fn<() => string | undefined>())
const access = vi.hoisted(() => ({ available: true, message: "" }))
vi.mock("@desktop/lib/tenant-access", () => ({ useTenantAccess: () => ({ reason, access }) }))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: {} }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root | undefined
let container: HTMLDivElement
const credentials = { tenantId: "tenant", storageAccountName: "store", appId: "client", clientSecret: "placeholder" }
afterEach(() => { access.available = true; access.message = ""; reason.mockReset(); if (root) act(() => root!.unmount()); root = undefined; document.body.innerHTML = ""; vi.unstubAllGlobals() })
async function render(element: ReturnType<typeof createElement>) {
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container)
  await act(async () => { root!.render(element) })
}
it("names each change and replaces bounded comparison windows", async () => {
  const calls: any[] = []
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body); calls.push(body)
    return Response.json({ changes: [{ id: body.cursor[0] ? "second" : "first", name: "Sales", change: "modified" }], examined: 1000, unchanged: 999, next: body.cursor[0] ? null : [1000, 1000] })
  }))
  await render(createElement(LargeComparison, { credentials, backupId: "new", baseline: "old", folders: ["DeviceConfigurations"] }))
  expect(container.textContent).toContain("ChangedSalesfirst")
  await act(async () => { [...container.querySelectorAll("button")].find(button => button.textContent === "Next page")!.click() })
  expect(container.textContent).toContain("ChangedSalessecond")
  expect(container.textContent).not.toContain("first")
  expect(calls[1].cursor).toEqual([1000, 1000])
})
it("drops stale results after a tenant switch", async () => {
  let finish!: (response: Response) => void
  vi.stubGlobal("fetch", vi.fn((_url, init) => JSON.parse(init.body).tenantId === "tenant" ? new Promise(resolve => { finish = resolve }) : Promise.resolve(Response.json({ changes: [{ id: "current", change: "added" }], examined: 1, unchanged: 0, next: null }))))
  await render(createElement(LargeComparison, { credentials, backupId: "new", baseline: "old", folders: ["DeviceConfigurations"] }))
  await act(async () => { root!.render(createElement(LargeComparison, { credentials: { ...credentials, tenantId: "other" }, backupId: "new", baseline: "old", folders: ["DeviceConfigurations"] })) })
  await act(async () => { finish(Response.json({ changes: [{ id: "stale", change: "removed" }], examined: 1, unchanged: 0, next: null })) })
  expect(container.textContent).toContain("Addedcurrent")
  expect(container.textContent).not.toContain("stale")
})

const groups = [{ folder: "Groups", count: 84 }]
const dialog = (props = {}) => createElement(InventoryDialog, { credentials, backupId: "backup", timestamp: "2026-12-23T10:26:00Z", types: groups, folder: "Groups", onFolderChange: vi.fn(), onClose: vi.fn(), ...props })
const shown = () => document.querySelector('[role="dialog"]')?.textContent ?? ""
const button = (label: string) => [...document.querySelectorAll("button")].find(entry => entry.textContent === label)
it.each([true, false])("preserves review during an outage and closes it on denial (service reachable=%s)", async reachable => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ changes: [{ id: "team", change: "modified" }], examined: 1, unchanged: 0, next: null })))
  const comparison = () => createElement(LargeComparison, { credentials, plan: "pro", backupId: "new", baseline: "old", folders: ["Groups"] })
  reason.mockReturnValue("Entra restore required")
  await render(comparison())
  expect(reason).toHaveBeenCalledWith("restore", ["entra"])
  const review = button("Review this group")!
  expect(review.disabled).toBe(true)
  expect(document.getElementById(review.getAttribute("aria-describedby")!)?.textContent).toBe("Entra restore required")
  await act(async () => button("Review this group")!.click())
  expect(button("Preview directory changes")).toBeUndefined()
  reason.mockReturnValue(undefined)
  await act(async () => root!.render(comparison()))
  await act(async () => button("Review this group")!.click())
  const preview = button("Preview directory changes")!
  let finish!: (response: Response) => void
  vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await act(async () => preview.click())
  access.available = false
  reason.mockReturnValue("Service unavailable")
  await act(async () => root!.render(comparison()))
  expect(button("Preview directory changes")).toBe(preview)
  expect(preview.disabled).toBe(true)
  await act(async () => finish(Response.json({ runId: "review", rows: [], more: false })))
  expect(preview.matches(":disabled")).toBe(true)
  access.available = reachable
  access.message = reachable ? "" : ACCESS_ERRORS.denied
  reason.mockReturnValue(access.message || "Entra restore required")
  await act(async () => root!.render(comparison()))
  expect(button("Preview directory changes")).toBeUndefined()
  expect(button("Review this group")!.disabled).toBe(true)
  access.available = false
  access.message = ""
  await act(async () => root!.render(comparison()))
  expect(button("Preview directory changes")).toBeUndefined()
})
it.each([
  [{ cancelled: true }, "Directory restore cancelled"],
  [{ status: "partial", outcomes: [{ key: "member", state: "applied", targetId: "member-id" }] }, "member-id"],
] as const)("keeps Cancel and then a read-only result after losing group restore access (%j)", async (result, expected) => {
  let finish!: (response: Response) => void
  let acknowledge!: (response: Response) => void
  const actions: string[] = []
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    const { action } = JSON.parse(init.body)
    if (!action) return Response.json({ changes: [{ id: "team", change: "modified" }], examined: 1, unchanged: 0 })
    actions.push(action)
    if (action === "restore") return new Promise<Response>(resolve => { finish = resolve })
    if (action === "cancel") return new Promise<Response>(resolve => { acknowledge = resolve })
    return Response.json({ runId: "run", fingerprint: "bound", rows: [{ key: "member", review: {
      principal: { id: "p", name: "Member", type: "user" }, resource: { id: "team", name: "Team", type: "group" },
      privilege: "member", scope: "tenant/group/team", approvals: [], notices: [], changes: [{ property: "present", before: false, after: true }],
    } }] })
  }))
  const comparison = () => createElement(LargeComparison, { credentials, plan: "pro", backupId: "new", baseline: "old", folders: ["Groups"] })
  await render(comparison())
  await act(async () => button("Review this group")!.click())
  await act(async () => button("Preview directory changes")!.click())
  await act(async () => button("Execute approved changes or resume page")!.click())
  reason.mockReturnValue("Entra restore required")
  await act(async () => root!.render(comparison()))
  await act(async () => button("Cancel directory restore")!.click())
  expect(actions).toEqual(["preview", "restore", "cancel"])
  await act(async () => finish(Response.json(result)))
  await act(async () => acknowledge(Response.json({ cancelled: true })))
  expect(button("Cancel directory restore")).toBeUndefined()
  expect(container.textContent).toContain(expected)
  expect(button("Preview directory changes")).toBeUndefined()
  expect(button("Execute approved changes or resume page")).toBeUndefined()
  expect(button("Review this group")).toBeUndefined()
  await act(async () => button("Close")!.click())
  expect(container.textContent).not.toContain(expected)
  expect(button("Review this group")!.disabled).toBe(true)
})
it("reads members on request and reviews the same group from its own category baseline", async () => {
  const calls: any[] = []
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url, ...body })
    if (url === "/api/restore-directory") return Response.json({ runId: "review", rows: [], more: false })
    if (body.groupId) return Response.json({ addedCount: 0, removedCount: 1, added: [], removed: ["old-id"] })
    return Response.json({ changes: [{ id: "team", name: "Team", change: "modified" }, { id: "gone", change: "removed" }], examined: 2, unchanged: 0, next: null })
  }))
  await render(createElement(LargeComparison, { credentials, plan: "pro", backupId: "new", baseline: "old", baselineByFolder: { Groups: "older" }, folders: ["Groups"] }))
  expect(calls).toHaveLength(1)
  await act(async () => button("Compare members")!.click())
  expect(calls[1]).toMatchObject({ baseline: "older", backupId: "new", groupId: "team" })
  expect(container.textContent).toContain("Removed member IDsold-id")
  await act(async () => button("Compare members")!.click())
  expect(container.textContent).not.toContain("old-id")
  const reviews = [...container.querySelectorAll("button")].filter(entry => entry.textContent === "Review this group")
  expect(reviews).toHaveLength(2)
  await act(async () => reviews[1]!.click())
  await act(async () => button("Preview directory changes")!.click())
  expect(calls).toHaveLength(3)
  expect(calls[2]).toMatchObject({ url: "/api/restore-directory", action: "preview", path: "older/Groups/gone.json", backupId: "older", approvals: {} })
})
async function search(value: string) {
  const input = document.querySelector<HTMLInputElement>('input[type="search"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await act(async () => { await vi.advanceTimersByTimeAsync(300) })
}

it("reads nothing until a type is browsed", async () => {
  vi.stubGlobal("fetch", vi.fn())
  await render(dialog({ folder: null }))
  expect(shown()).toBe("")
  expect(fetch).not.toHaveBeenCalled()
})

it("lists the saved objects of one type by name with their IDs", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ count: 3, next: null, items: [{ id: "id-1", name: "Sales 10" }, { id: "id-2" }, { id: "id-3", name: "Sales 2" }] })))
  await render(dialog())
  expect([...document.querySelectorAll("li")].map(row => row.textContent)).toEqual(["Sales 2id-3", "Sales 10id-1", "id-2"])
  expect(shown()).toContain("3 objects")
  expect(button("Next page")).toBeUndefined()
  expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]![1]?.body))).toMatchObject({ largeFolder: "Groups", largePage: 0 })
})

it("pages a larger inventory without accumulating prior rows", async () => {
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    const page = JSON.parse(init.body).largePage
    return Response.json({ count: 1001, next: page === 0 ? 1 : null, items: [{ id: `object${page}` }] })
  }))
  await render(dialog({ types: [{ folder: "Groups", count: 1001 }] }))
  await act(async () => { button("Next page")!.click() })
  expect(shown()).toContain("object1")
  expect(shown()).not.toContain("object0")
  expect(shown()).toContain("1,001 to 1,001 of 1,001 objects")
  expect(button("Next page")!.disabled).toBe(true)
})

it("searches past windows without a match and appends more matches on request", async () => {
  vi.useFakeTimers()
  try {
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      const { largeSearch, largePage } = JSON.parse(init.body)
      if (!largeSearch) return Response.json({ count: 150_000, next: 1, items: [{ id: "unrelated" }] })
      return Response.json({ count: 150_000, next: { 0: 48, 48: 96, 96: null }[largePage as number], items: Array.from({ length: { 0: 0, 48: 200, 96: 1 }[largePage as number]! }, (_, at) => ({ id: `match${largePage}-${at}` })) })
    }))
    await render(dialog({ types: [{ folder: "Groups", count: 150_000 }] }))
    await search("  match ")
    expect(shown()).toContain("match48-199")
    expect(shown()).not.toContain("unrelated")
    expect(shown()).toContain("First 200 matches")
    await act(async () => { button("Show more matches")!.click() })
    expect(shown()).toContain("match48-199")
    expect(shown()).toContain("match96-0")
    expect(shown()).toContain("201 matches")
    expect(button("Show more matches")).toBeUndefined()
  } finally { vi.useRealTimers() }
})

it("keeps earlier matches without duplicating partial results when retrying Show more matches", async () => {
  vi.useFakeTimers()
  try {
    let failing = true
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      const { largePage } = JSON.parse(init.body)
      if (largePage === 0) return Response.json({ count: 3000, next: 1, items: Array.from({ length: 200 }, (_, i) => ({ id: `match-${i}` })) })
      if (largePage === 1) return Response.json({ count: 3000, next: 2, items: [{ id: "match-partial" }] })
      if (failing) return Response.json({ error: "Storage unavailable." }, { status: 500 })
      return Response.json({ count: 3000, next: null, items: [{ id: "match-last" }] })
    }))
    await render(dialog({ types: [{ folder: "Groups", count: 3000 }] }))
    await search("match")
    await act(async () => { button("Show more matches")!.click() })
    expect(shown()).toContain("match-partial")
    failing = false
    await act(async () => { button("Try again")!.click() })
    expect(shown()).toContain("202 matches")
    expect(shown()).toContain("match-last")
    expect(new Set([...document.querySelectorAll("li")].map(row => row.textContent)).size).toBe(202)
  } finally { vi.useRealTimers() }
})

it("names a failed read and reads again on request", async () => {
  let failing = true
  vi.stubGlobal("fetch", vi.fn(async () => failing ? Response.json({ error: "Storage unavailable." }, { status: 500 }) : Response.json({ count: 1, next: null, items: [{ id: "id-1", name: "Sales" }] })))
  await render(dialog())
  expect(shown()).toContain("Storage unavailable.")
  failing = false
  await act(async () => { button("Try again")!.click() })
  expect(shown()).toContain("Sales")
  expect(shown()).not.toContain("Storage unavailable.")
})
