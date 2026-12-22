import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { DirectoryRestore, PendingDirectoryRestores } from "../../src/portal/components/backup/directory-restore"
const ownerRemoval = vi.hoisted(() => ({ admitted: false }))
vi.mock("../../src/shared/intune/restore-matrix", async importOriginal => ({ ...await importOriginal<typeof import("../../src/shared/intune/restore-matrix")>(), groupOwnerRemovalAdmitted: () => ownerRemoval.admitted }))
const accounts = vi.hoisted(() => ({ discover: vi.fn<() => Promise<{ owner: string; pages: Array<{ runId: string; path: string }> }> | undefined>(), changed: null as null | ((tenantId: string) => void) }))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: { auth: { savedDirectoryRestores: () => accounts.discover(), onAccountsChanged: (listener: (tenantId: string) => void) => { accounts.changed = listener; return () => { accounts.changed = null } } } } }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root
const tenant = { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "placeholder" }, storageAccountName: "local" }
const button = (name: string) => [...document.querySelectorAll("button")].find(item => item.textContent === name)!
const props = { tenant, backupId: "backup", path: "backup/Groups/group.json" }
const page = { runId: "run", fingerprint: "bound", more: true, rows: [{ key: "member", review: { principal: { id: "p", name: "Member", type: "user" }, resource: { id: "g", name: "Team", type: "group" }, privilege: "member", scope: "tenant/group/g", approvals: ["directory-item", "security-response"], notices: ["The current state looks deliberate."], changes: [{ property: "present", before: false, after: true }], roleAssignable: false } }] }
afterEach(async () => { ownerRemoval.admitted = false; if (root) await act(async () => root.unmount()); document.body.innerHTML = ""; accounts.discover.mockReset(); vi.unstubAllGlobals(); vi.unstubAllEnvs() })
const click = async (name: string) => act(async () => button(name).click())
const step = (index: number) => document.querySelectorAll<HTMLButtonElement>('[aria-label="Recovery steps"] button')[index]!
it("opens a user's review from the user-specific button", async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, { ...props, path: "backup/Users/user.json" })))
  await click("Review this user")
  expect(button("Review this user").getAttribute("aria-expanded")).toBe("true")
})
it("shows who gets what and requires each approval before sending its saved page", async () => {
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => Response.json(JSON.parse(String(init?.body)).action === "preview" ? page : { status: "complete", replacedReferences: [{ path: "DeviceConfigurations/p", property: "groupId", mapping: { kind: "objectId", folder: "Groups", source: "old", target: "new" } }] }))
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  expect(document.body.textContent).toContain("Add Member to Team")
  expect(document.body.textContent).toContain("Member (user): member on Team (group)")
  expect(document.body.textContent).toContain("Current: Not assigned now")
  expect(document.body.textContent).toContain("Restore: Assigned after restore")
  expect(document.body.textContent).toContain("More changes remain")
  expect((button("Execute approved changes or resume page") as HTMLButtonElement).disabled).toBe(true)
  const checks = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
  expect(checks).toHaveLength(1)
  await act(async () => checks[0]!.click())
  await click("Execute approved changes or resume page")
  expect(JSON.parse(String(fetcher.mock.calls[1]![1]?.body))).toMatchObject({ action: "restore", runId: "run", fingerprint: "bound", approvals: { member: ["directory-item", "security-response"] }, exactMembers: false, exactOwners: false })
  expect(document.body.textContent).toContain("Directory page completed")
  expect(document.body.textContent).toContain("DeviceConfigurations/p, groupId. Old ID: old. New ID: new.")
})

it.each([
  ["RoleAssignmentSchedules", "Active role schedule", "Assigned", "2026-12-30T18:00:00Z", "assigned", "Assigned"],
  ["RoleEligibilitySchedules", "Role eligibility", "Eligible", "2026-12-30T18:00:00Z", "eligible", "Eligible"],
  ["PimGroupEligibilitySchedules", "Eligible group member", "Eligible", "No expiration", "eligible", "Eligible"],
] as const)("shows readable schedule and relationship values for %s", async (folder, privilege, status, end, absent, restore) => {
  vi.stubEnv("TZ", "Europe/Berlin")
  const start = "2026-11-22T10:00:00Z"
  const date = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Berlin" }) + " (UTC+01:00)"
  const review = { ...page.rows[0]!.review, privilege, changes: [
    { property: "Schedule", before: null, after: { start, end } },
    { property: "Relationship", before: "Absent", after: "Present" },
  ] }
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...page, rows: [{ key: "schedule", review }] })))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, { ...props, path: `backup/${folder}/schedule.json` })))
  await click("Review directory restore"); await click("Preview directory changes")
  expect(document.body.textContent).toContain("Current: None")
  expect(document.body.textContent).toContain(`Current: Not ${absent} now`)
  expect(document.body.textContent).toContain(`Restore: ${restore} after restore`)
  expect(document.body.textContent).toContain(`Saved in backup: ${status} from ${date(start)}${end === "No expiration" ? ". No end date" : ` to ${date(end)}`}`)
})

it("distinguishes current and saved instants in the repeated daylight-saving hour", async () => {
  vi.stubEnv("TZ", "Europe/Berlin")
  const current = "2026-10-25T00:30:00Z", saved = "2026-10-25T01:30:00Z"
  const local = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Berlin" })
  const review = { ...page.rows[0]!.review, changes: [
    { property: "Schedule", before: [{ start: current, end: "No expiration" }], after: { start: saved, end: "No expiration" } },
    { property: "Relationship", before: "Present", after: "Present" },
  ] }
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...page, rows: [{ key: "schedule", review }] })))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, { ...props, path: "backup/RoleAssignmentSchedules/schedule.json" })))
  await click("Review directory restore"); await click("Preview directory changes")
  expect(local(current)).toBe(local(saved))
  expect(document.body.textContent).toContain(`Current: Assigned from ${local(current)} (UTC+02:00). No end date`)
  expect(document.body.textContent).toContain(`Saved in backup: Assigned from ${local(saved)} (UTC+01:00). No end date`)
})

it.each([[["Not read"]], [null]])("shows unread schedule dates for an existing relationship (%j)", async before => {
  const review = { ...page.rows[0]!.review, changes: [
    { property: "Schedule", before, after: { end: "No expiration" } },
    { property: "Relationship", before: "Present", after: "Present" },
  ] }
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...page, rows: [{ key: "schedule", review }] })))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, { ...props, path: "backup/PimGroupEligibilitySchedules/schedule.json" })))
  await click("Review directory restore"); await click("Preview directory changes")
  expect(document.body.textContent).toContain("Current: Not read")
  expect(document.body.textContent).toContain("Current: Eligible now")
  expect(document.body.textContent).not.toContain("Current: None")
})

it("explains the roles and PIM restriction on an existing saved review", async () => {
  const review = { ...page.rows[0]!.review, blocker: "This relationship is available for review. A live restore and cleanup round trip is required before execution." }
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...page, rows: [{ key: "schedule", review }] })))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, { ...props, path: "backup/RoleAssignmentSchedules/schedule.json" })))
  await click("Review directory restore"); await click("Preview directory changes")
  expect(document.body.textContent).toContain("Blocked: Restoring roles and PIM is not available yet. You can review what would change.")
  expect(document.body.textContent).not.toContain("round trip")
  expect(button("Execute approved changes or resume page")).toBeUndefined()
})

it("shows directory text properties without quotes and keeps structured property differences", async () => {
  const review = { ...page.rows[0]!.review, changes: [
    { property: "description", before: null, after: "Recovery app" },
    { property: "metadata", before: { value: "old" }, after: { value: "new" } },
  ] }
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...page, rows: [{ key: "app", review }] })))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, { ...props, path: "backup/Applications/app.json" })))
  await click("Review directory restore"); await click("Preview directory changes")
  expect(document.body.textContent).toContain("descriptionCurrent: NoneRestore: Recovery app")
  expect(document.body.textContent).toContain('metadataCurrent: {"value":"old"}Restore: {"value":"new"}')
})

it("explains when Microsoft asks for temporary permissions and how to coordinate the restore", async () => {
  const temporaryAccess = { pack: { scopes: ["Application.ReadWrite.All", "DelegatedPermissionGrant.ReadWrite.All"] }, cleanup: { checked: true } }
  const review = { ...page.rows[0]!.review, principal: null, privilege: "update", approvals: ["directory-item"], changes: [{ property: "displayName", before: "Edited app", after: "Recovery app" }] }
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...page, rows: [{ key: "app", review }], more: false, temporaryAccess })))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, { ...props, path: "backup/Applications/app.json" })))
  await click("Review directory restore"); await click("Preview directory changes")
  const approval = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!
  await act(async () => approval.click())
  expect(document.body.textContent).toContain("Microsoft asks for Application.ReadWrite.All and DelegatedPermissionGrant.ReadWrite.All only if the required permissions are missing")
  expect(document.body.textContent).toContain("Run only one app metadata restore per tenant at a time, including across devices. Avoid granting permissions to the TenuVault app while the restore runs.")
})
it("invalidates the preview when the per-group exact choice changes", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(page)))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group")
  await act(async () => step(1).click())
  await click("Preview directory changes")
  await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
  expect(button("Execute approved changes or resume page")).toBeUndefined()
})
it("drops a late preview after unmount", async () => {
  let resolve!: (response: Response) => void
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(done => { resolve = done })))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  await act(async () => root.unmount())
  await act(async () => resolve(Response.json(page)))
  expect(document.body.textContent).toBe("")
})
it("shows the admitted application updates and blocks every other operation", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...page, more: false, rows: [{ ...page.rows[0], review: { ...page.rows[0]!.review, blocker: "Phase 2 evidence is required." } }] })))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, { ...props, path: "backup/Applications/app.json" })))
  await click("Review directory restore"); await click("Preview directory changes")
  expect(document.body.textContent).toContain("Only nonempty app registration name and description updates run. Everything else is blocked")
  expect(document.body.textContent).not.toContain("Each owner, consent grant and app role assignment needs its own approval")
  expect(document.body.textContent).not.toContain("Set up single sign-on")
  expect(document.body.textContent).not.toContain("Recreated objects get a new ID")
  expect(document.body.textContent).toContain("SAML signing keys")
  expect(document.body.textContent).toContain("Phase 2 evidence is required")
  expect(document.body.textContent).not.toContain("Exact ownership")
  expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(0)
  expect((button("Execute approved changes or resume page") as HTMLButtonElement).disabled).toBe(true)
})

it("shows Graph throttle deadlines, confirms uncertain results and offers discard only when allowed", async () => {
  const retryAt = Date.UTC(2026, 10, 20, 18)
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const action = JSON.parse(String(init?.body)).action
    return Response.json(action === "preview" ? { ...page, canDiscard: true } : { ...page, status: "partial", canDiscard: action !== "restore", outcomes: [{ key: "member", state: action === "restore" ? "uncertain" : "deferred", deferralCause: "throttle", retryAt }] })
  })
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  expect(button("Discard saved restore")).toBeDefined()
  await act(async () => document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach(input => input.click()))
  await click("Execute approved changes or resume page")
  expect(document.body.textContent).toContain(`The result is being confirmed. Earliest retry: ${new Date(retryAt).toLocaleString()}.`)
  expect(button("Discard saved restore")).toBeUndefined()
  await click("Confirm this page's results")
  expect(document.body.textContent).toContain("Throttled by Microsoft Graph. Earliest retry:")
  expect(document.body.textContent).toContain(new Date(retryAt).toLocaleString())
  expect(button("Discard saved restore")).toBeDefined()
})

it("confirms a detected page with no backup, reports its results, and allows discard after nothing was sent", async () => {
  const runId = "saved-page"
  const listing = { owner: "tenant/user/app", pages: [{ runId, path: props.path }] }
  accounts.discover.mockResolvedValue(listing)
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    if (JSON.parse(String(init?.body)).action === "discard") {
      accounts.discover.mockResolvedValue({ ...listing, pages: [] })
      return Response.json({ discarded: true })
    }
    return Response.json({ ...page, runId, canDiscard: true, outcomes: [{ key: "member", state: "pending" }], status: "nothing-sent" })
  })
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(PendingDirectoryRestores, { tenant })))
  expect(document.body.textContent).toContain("1 unfinished directory restore needs confirmation")
  expect(button("Preview directory changes")).toBeUndefined()
  expect(button("Execute approved changes or resume page")).toBeUndefined()
  expect(document.querySelector("input")).toBeNull()
  await click("Confirm results")
  const [url, request] = fetcher.mock.calls[0]!
  expect(url).toBe("/api/restore-directory")
  expect(request?.method).toBe("POST")
  expect(JSON.parse(String(request?.body))).toEqual({
    ...tenant.credentials, storageAccountName: tenant.storageAccountName, action: "reconcile", runId,
    backupId: "", path: "", stage: "object", exactMembers: false, exactOwners: false,
    approvals: {}, mode: "replace", restoreType: "selective", selectedPolicies: [""],
  })
  expect(document.querySelector('[aria-label="Directory page results"]')?.textContent).toContain("member: pending.")
  expect(document.body.textContent).toContain("No directory changes were sent for this page. You can discard the saved restore.")
  await click("Discard")
  expect(JSON.parse(String(fetcher.mock.calls[1]![1]?.body))).toMatchObject({ action: "discard", runId })
  expect(document.querySelector('[aria-label="Directory page results"]')).toBeNull()
  expect(document.body.textContent).toContain("Directory restore updated")
  expect(document.body.textContent).toContain("This page can never send again.")
  await click("Dismiss")
  expect(document.body.firstElementChild?.innerHTML).toBe("")
})

it("confirms the displayed page even when the saved page input names a different page", async () => {
  const fetcher = vi.fn(async (_input: unknown, _init?: RequestInit) => Response.json(page))
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "different-page")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  expect(document.body.textContent).toContain("Saved page: run")
  await click("Confirm this page's results")
  expect(JSON.parse(String(fetcher.mock.calls[1]![1]?.body))).toMatchObject({ action: "reconcile", runId: "run" })
  await click("Resume saved page")
  expect(document.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!.value).toBe("run")
  expect((button("Resume saved page") as HTMLButtonElement).disabled).toBe(false)
  expect(JSON.parse(String(fetcher.mock.calls[2]![1]?.body))).toMatchObject({ action: "resume", runId: "run" })
})

it("restores only the saved selection as checked approvals when resuming a page", async () => {
  const rows = [page.rows[0]!, { ...page.rows[0]!, key: "unselected" }]
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => Response.json(JSON.parse(String(init?.body)).action === "resume" ? { ...page, rows, selection: ["member"] } : { status: "complete" }))
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group")
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "run")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await click("Resume saved page")
  expect([...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].map(input => input.checked)).toEqual([true, false])
  expect((button("Execute approved changes or resume page") as HTMLButtonElement).disabled).toBe(false)
  await click("Execute approved changes or resume page")
  expect(JSON.parse(String(fetcher.mock.calls[1]![1]?.body))).toMatchObject({ action: "restore", runId: "run", approvals: { member: ["directory-item", "security-response"] } })
})

it.each(["preview", "restore", "reconcile"])("clears account data and ignores an old account's in-flight %s response", async action => {
  let resolve!: (response: Response) => void
  let pending = false
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const sent = JSON.parse(String(init?.body)).action
    if (pending && sent === action) return new Promise<Response>(done => { resolve = done })
    return Response.json(sent === "preview" ? { ...page, canDiscard: true } : { ...page, canDiscard: true, status: "complete", outcomes: [{ key: "member", state: "applied", targetId: "old-account-target" }], replacedReferences: [{ path: "old-policy", property: "groupId", mapping: { source: "old", target: "new" } }] })
  })
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  await act(async () => { for (const input of document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) input.click() })
  await click("Execute approved changes or resume page")
  expect(document.body.textContent).toContain("old-account-target")
  expect(button("Discard saved restore")).toBeDefined()
  await act(async () => accounts.changed!("another-tenant"))
  expect(document.body.textContent).toContain("old-account-target")
  pending = true
  await click(action === "preview" ? "Preview directory changes" : action === "restore" ? "Execute approved changes or resume page" : "Confirm this page's results")
  await act(async () => accounts.changed!("TENANT"))
  expect(document.body.textContent).not.toContain("Member (user)")
  expect(document.body.textContent).not.toContain("old-account-target")
  expect(document.body.textContent).not.toContain("old-policy")
  expect(button("Discard saved restore")).toBeUndefined()
  expect(button("Execute approved changes or resume page")).toBeUndefined()
  expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(0)
  expect((button("Preview directory changes") as HTMLButtonElement).disabled).toBe(false)
  await act(async () => resolve(Response.json({ ...page, canDiscard: true, status: "complete", outcomes: [{ key: "member", state: "applied", targetId: "late-target" }] })))
  expect(document.body.textContent).not.toContain("Saved page: run")
  expect(document.body.textContent).not.toContain("late-target")
  pending = false
  await click("Preview directory changes")
  expect([...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].every(input => !input.checked)).toBe(true)
  expect((button("Execute approved changes or resume page") as HTMLButtonElement).disabled).toBe(true)
})

it("keeps the cancelled execution page ID while backup loading so it can be resumed, confirmed or discarded", async () => {
  let resolve!: (response: Response) => void
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const action = JSON.parse(String(init?.body)).action
    return action === "restore" ? new Promise<Response>(done => { resolve = done }) : Response.json(action === "cancel" ? { cancelled: true } : action === "discard" ? { discarded: true } : { ...page, canDiscard: action === "reconcile", selection: ["member"] })
  })
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  await act(async () => document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach(input => input.click()))
  await click("Execute approved changes or resume page")
  expect(button("Cancel directory restore")).toBeDefined()
  await click("Cancel directory restore")
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body))).toMatchObject({ action: "cancel", runId: "run" })
  await act(async () => resolve(Response.json({ cancelled: true })))
  expect(document.body.textContent).toContain("Directory restore cancelled.")
  expect(document.body.textContent).not.toContain("Directory restore is partial")
  expect(document.body.textContent).toContain("Saved page: run")
  expect(document.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!.value).toBe("run")
  expect(button("Execute approved changes or resume page")).toBeUndefined()
  expect(button("Cancel directory restore")).toBeUndefined()
  expect((button("Preview directory changes") as HTMLButtonElement).disabled).toBe(false)
  await click("Resume saved page")
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body))).toMatchObject({ action: "resume", runId: "run" })
  await click("Confirm this page's results")
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body))).toMatchObject({ action: "reconcile", runId: "run" })
  await click("Discard saved restore")
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body))).toMatchObject({ action: "discard", runId: "run" })
  expect(document.body.textContent).toContain("This page can never send again.")
})

it.each(["preview", "resume", "reconcile", "next", "discard"])("hides Cancel for the unregistered %s action", async action => {
  let resolve!: (response: Response) => void, pending = false
  vi.stubGlobal("fetch", vi.fn(async (_input: unknown, _init?: RequestInit) => pending ? new Promise<Response>(done => { resolve = done }) : Response.json({ ...page, canDiscard: true })))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "another-page")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  pending = true
  await click(action === "preview" ? "Preview directory changes" : action === "resume" ? "Resume saved page" : action === "reconcile" ? "Confirm this page's results" : action === "next" ? "Preview next page" : "Discard saved restore")
  expect(button("Cancel directory restore")).toBeUndefined()
  await act(async () => resolve(Response.json({ ...page, canDiscard: true })))
})

it("offers discard after confirming a cancelled row review with no journal", async () => {
  let resolve!: (response: Response) => void
  const empty = { runId: "run", rows: [], status: "nothing-sent", outcomes: [], canDiscard: true }
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const action = JSON.parse(String(init?.body)).action
    return action === "restore" ? new Promise<Response>(done => { resolve = done }) : Response.json(action === "preview" ? page : action === "cancel" ? { cancelled: true } : action === "discard" ? { discarded: true } : empty)
  })
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  await act(async () => document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach(input => input.click()))
  await click("Execute approved changes or resume page"); await click("Cancel directory restore")
  await act(async () => resolve(Response.json({ cancelled: true })))
  await click("Confirm this page's results")
  expect(button("Discard saved restore")).toBeDefined()
  expect(document.body.textContent).toContain("No directory changes were sent for this page.")
  expect(document.body.textContent).not.toContain("Directory page completed")
  await click("Discard saved restore")
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body))).toMatchObject({ action: "discard", runId: "run" })
  expect(document.body.textContent).toContain("This page can never send again.")
})


it.each(["deferred", "uncertain"])("keeps the unresolved %s page visible and disables next-page preview until settled", async state => {
  let settled = false
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const action = JSON.parse(String(init?.body)).action
    return Response.json(action === "preview" ? page : { ...page, unresolved: !settled, status: settled ? "complete" : "partial", outcomes: [{ key: "member", state: settled ? "applied" : state }] })
  })
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  expect(button("Preview next page").disabled).toBe(false)
  await act(async () => document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach(input => input.click()))
  await click("Execute approved changes or resume page")
  expect(button("Preview next page").disabled).toBe(true)
  expect(document.body.textContent).toContain("Resolve or discard this saved page before previewing the next page")
  expect(document.body.textContent).toContain("Saved page: run")
  const calls = fetcher.mock.calls.length
  await click("Preview next page")
  expect(fetcher.mock.calls).toHaveLength(calls)
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "run")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await click("Resume saved page")
  expect(button("Preview next page").disabled).toBe(true)
  expect(document.body.textContent).toContain("Saved page: run")
  settled = true
  await click("Confirm this page's results")
  expect(button("Preview next page").disabled).toBe(false)
  await click("Preview next page")
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body))).toMatchObject({ action: "preview", previousRunId: "run" })
})


it("keeps next-page preview disabled after a restore persistence error until saved confirmation", async () => {
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const action = JSON.parse(String(init?.body)).action
    return action === "restore" ? Response.json({ error: "Restore storage unavailable" }, { status: 500 }) : Response.json(action === "reconcile" ? { ...page, unresolved: false, outcomes: [{ key: "member", state: "failed" }] } : page)
  })
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  await act(async () => document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach(input => input.click()))
  await click("Execute approved changes or resume page")
  expect(document.body.textContent).toContain("Restore storage unavailable")
  expect(document.body.textContent).toContain("Saved page: run")
  expect(button("Preview next page").disabled).toBe(true)
  await click("Confirm this page's results")
  expect(button("Preview next page").disabled).toBe(false)
})

it("keeps next-page preview disabled for unstarted approved batches after confirmation and resume", async () => {
  const rows = Array.from({ length: 50 }, (_, index) => ({ ...page.rows[0]!, key: `member-${index}` }))
  const selection = rows.map(row => row.key), outcomes = selection.slice(0, 20).map(key => ({ key, state: "applied" }))
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const action = JSON.parse(String(init?.body)).action
    return Response.json(action === "preview" ? { ...page, rows, unresolved: false } : action === "resume" ? { ...page, rows, selection, unresolved: true } : { status: "partial", unresolved: true, outcomes })
  })
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  await act(async () => document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach(input => input.click()))
  await click("Execute approved changes or resume page")
  expect(button("Preview next page").disabled).toBe(true)
  expect(document.body.textContent).toContain("applied.")
  await click("Confirm this page's results")
  expect(button("Preview next page").disabled).toBe(true)
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "run")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await click("Resume saved page")
  expect(button("Preview next page").disabled).toBe(true)
  expect([...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].every(input => input.checked)).toBe(true)
  const calls = fetcher.mock.calls.length
  await click("Preview next page")
  expect(fetcher.mock.calls).toHaveLength(calls)
})

it.each(["discard", "resume"])("keeps discarded inventory continuation with execution disabled after %s", async action => {
  const discarded = { ...page, discarded: true, unresolved: false, canDiscard: false, selection: ["member"] }
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    return Response.json(body.previousRunId ? { ...page, runId: "next-run", more: false, discarded: false } : body.action === "discard" || body.action === "resume" ? discarded : { ...page, canDiscard: true })
  })
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  await act(async () => document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach(input => input.click()))
  if (action === "resume") {
    await act(async () => {
      const input = document.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "run")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await click("Resume saved page")
  } else await click("Discard saved restore")
  expect(document.body.textContent).toContain("Saved page: run")
  expect(document.body.textContent).toContain("This page can never send again.")
  expect(button("Discard saved restore")).toBeUndefined()
  expect(button("Execute approved changes or resume page").disabled).toBe(true)
  expect([...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].every(input => input.disabled)).toBe(true)
  expect(button("Preview next page").disabled).toBe(false)
  const calls = fetcher.mock.calls.length
  await click("Execute approved changes or resume page")
  expect(fetcher.mock.calls).toHaveLength(calls)
  await click("Preview next page")
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body))).toMatchObject({ action: "preview", previousRunId: "run" })
  expect(document.body.textContent).toContain("Saved page: next-run")
  expect(document.body.textContent).not.toContain("This page can never send again.")
})

it("uses an explicit settled server flag instead of stale unresolved outcomes", async () => {
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => Response.json(JSON.parse(String(init?.body)).action === "preview" ? page : { unresolved: false, status: "complete", outcomes: [{ key: "member", state: "pending" }] }))
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  await act(async () => document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach(input => input.click()))
  await click("Execute approved changes or resume page")
  expect(button("Preview next page").disabled).toBe(false)
  await click("Confirm this page's results")
  expect(button("Preview next page").disabled).toBe(false)
})

it.each(["reconcile", "discard", "resume"])("hydrates saved relationship choices after %s and continues from the displayed page options", async action => {
  ownerRemoval.admitted = true
  const savedOptions = { stage: "relationships", exactMembers: true, exactOwners: true, previousRunId: "older-page" }
  const saved = { ...page, runId: "saved-run", options: savedOptions, unresolved: false, discarded: action === "discard", status: "complete", outcomes: [] }
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    if (body.previousRunId) {
      const valid = body.stage === "relationships" && body.exactMembers === true && body.exactOwners === true && body.previousRunId === "saved-run"
      return Response.json(valid ? { ...saved, runId: "next-run", more: false, discarded: false } : { error: "Continue the original group's relationship preview and exact choices." }, { status: valid ? 200 : 409 })
    }
    return Response.json(body.action === "preview" ? { ...page, canDiscard: true, options: { stage: "object", exactMembers: false, exactOwners: false } } : saved)
  })
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group")
  if (action === "discard") await click("Preview directory changes")
  else await act(async () => {
    const input = document.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "saved-run")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await click(action === "reconcile" ? "Confirm this page's results" : action === "discard" ? "Discard saved restore" : "Resume saved page")
  expect(document.body.textContent).toContain("Saved page: saved-run")
  expect(step(1).getAttribute("aria-current")).toBe("step")
  for (const label of ["Exact membership", "Exact ownership"]) {
    const input = [...document.querySelectorAll("label")].find(item => item.textContent?.startsWith(label))!.querySelector("input")!
    expect(input.checked).toBe(true)
  }
  expect(button("Preview next page").disabled).toBe(false)
  await click("Preview next page")
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body))).toMatchObject({ action: "preview", stage: "relationships", exactMembers: true, exactOwners: true, previousRunId: "saved-run" })
  expect(document.body.textContent).toContain("Saved page: next-run")
  expect(document.body.textContent).not.toContain("Continue the original group's relationship preview")
})

it("keeps all approved keys unresolved when fallback outcomes omit unstarted rows", async () => {
  const rows = Array.from({ length: 50 }, (_, index) => ({ ...page.rows[0]!, key: `member-${index}` }))
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => Response.json(JSON.parse(String(init?.body)).action === "preview" ? { ...page, rows } : { status: "partial", outcomes: rows.slice(0, 20).map(row => ({ key: row.key, state: "applied" })) }))
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  await act(async () => document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach(input => input.click()))
  await click("Execute approved changes or resume page")
  expect(Object.keys(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body)).approvals)).toHaveLength(50)
  expect(button("Preview next page").disabled).toBe(true)
  await click("Confirm this page's results")
  expect(button("Preview next page").disabled).toBe(true)
  const calls = fetcher.mock.calls.length
  await click("Preview next page")
  expect(fetcher.mock.calls).toHaveLength(calls)
})

it("retains review rows and enables Resume for the displayed page after confirmation without a first journal", async () => {
  ownerRemoval.admitted = true
  const savedOptions = { stage: "relationships", exactMembers: true, exactOwners: true }
  const saved = { ...page, options: savedOptions, selection: ["member"], unresolved: true }
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const action = JSON.parse(String(init?.body)).action
    return action === "restore" ? Response.json({ error: "First cursor save unavailable" }, { status: 500 }) : Response.json(action === "reconcile" ? { ...saved, status: "nothing-sent", outcomes: [{ key: "member", state: "pending" }], canDiscard: true } : saved)
  })
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  await act(async () => [...document.querySelectorAll("label")].filter(label => label.textContent === "Approve").forEach(label => label.querySelector<HTMLInputElement>("input")!.click()))
  await click("Execute approved changes or resume page")
  expect(document.body.textContent).toContain("First cursor save unavailable")
  const input = document.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "stale-input")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await click("Confirm this page's results")
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body))).toMatchObject({ action: "reconcile", runId: "run" })
  expect(document.body.textContent).toContain("Member (user): member on Team (group)")
  expect(document.body.textContent).toContain("No directory changes were sent for this page.")
  expect(input.value).toBe("run")
  expect(step(1).getAttribute("aria-current")).toBe("step")
  expect([...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].map(input => input.checked)).toEqual([true, true, true])
  expect((button("Preview next page") as HTMLButtonElement).disabled).toBe(true)
  expect((button("Resume saved page") as HTMLButtonElement).disabled).toBe(false)
  await click("Resume saved page")
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body))).toMatchObject({ action: "resume", runId: "run", ...savedOptions })
  expect((button("Execute approved changes or resume page") as HTMLButtonElement).disabled).toBe(false)
})

it.each([false, true])("discards a saved page locally without confirmation when token refresh is unavailable (automatic detection: %s)", async detected => {
  const { DirectoryRestoreService } = await import("../../src/main/restore/directory-service")
  const { RecoveryAccounts } = await import("../../src/main/restore/safety-resolvers")
  const { GuardedRunJournal } = await import("../../src/main/restore/guarded-run")
  const runId = "00000000-0000-4000-8000-000000000025", sourceId = "00000000-0000-4000-8000-000000000010"
  const owner = { tenantId: tenant.credentials.tenantId, userId: "cached-admin", clientId: tenant.credentials.appId }
  const data = new Map<string, string>(), store = { partitioned: true as const, get: (key: string) => data.get(key) ?? null, set: (key: string, value: string) => { data.set(key, value) }, delete: (key: string) => { data.delete(key) } }
  const saved: import("../../src/main/restore/directory-service").DirectoryPage = {
    run: { version: 1, id: runId, tenant: owner.tenantId, actor: { ...owner, recoveryAccountIds: [] }, origin: "restore", source: { path: props.path, fingerprint: "saved-source" }, mappings: [], entries: [{ state: "deferred", step: { key: "member", folder: "Groups", sourceId, operation: "update", properties: ["description"], desired: { description: "Saved" }, preview: "saved-preview", requires: [] } }] },
    rows: page.rows, more: false, selection: ["member"], options: { stage: "object", exactMembers: false, exactOwners: false },
  }
  store.set(`restore.directory.review.${owner.tenantId}.${runId}`, JSON.stringify(saved))
  const prefix = `restore.directory.${owner.tenantId}.${runId}.batch.0.`
  new GuardedRunJournal({ get: key => store.get(prefix + key), set: (key, value) => store.set(prefix + key, value), delete: key => store.delete(prefix + key) }).save(saved.run)
  const coordinator = `restore.directory.coordinator.${owner.tenantId}`
  store.set(coordinator, JSON.stringify({ locks: { [sourceId]: { owner: runId, journal: prefix } }, deadlines: {}, discarded: {} }))
  const connection = vi.fn(async () => { throw new Error("Token refresh unavailable") }), localOwner = vi.fn(async () => owner), graph = vi.fn(async () => { throw new Error("Graph unavailable") })
  const service = new DirectoryRestoreService(store, new RecoveryAccounts(store), connection, localOwner, graph)
  await expect(connection()).rejects.toThrow("Token refresh unavailable")
  connection.mockClear()
  const listing = { owner: "tenant/cached-admin/app", pages: [{ runId, path: props.path }] }
  if (detected) accounts.discover.mockResolvedValue(listing)
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    expect(body.action).toBe("discard")
    const result = await service.saved(body.tenantId, body.runId, body.action)
    if (detected) accounts.discover.mockResolvedValue({ ...listing, pages: [] })
    return Response.json(result)
  })
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(detected ? createElement(PendingDirectoryRestores, { tenant }) : createElement(DirectoryRestore, props)))
  if (!detected) {
    await click("Review this group")
    expect(button("Discard entered page")).toBeUndefined()
    await act(async () => {
      const input = document.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, runId)
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
  }
  const discard = detected ? "Discard" : "Discard entered page"
  expect(button(discard).disabled).toBe(false)
  await click(discard)
  expect(fetcher).toHaveBeenCalledOnce(); expect(localOwner).toHaveBeenCalledOnce()
  expect(connection).not.toHaveBeenCalled(); expect(graph).not.toHaveBeenCalled()
  expect(JSON.parse(data.get(coordinator)!)).toEqual({ locks: {}, deadlines: {}, discarded: { [runId]: true } })
  expect(document.body.textContent).toContain("This page can never send again.")
  expect(button(discard)).toBeUndefined()
})

it.each([true, false])("discards only the entered page B while review A remains displayed with canDiscard=%s", async canDiscard => {
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    return Response.json(body.action === "discard" ? { ...page, runId: body.runId, discarded: true, canDiscard: false } : { ...page, canDiscard })
  })
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  expect(!!button("Discard saved restore")).toBe(canDiscard)
  const input = document.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!
  const enter = async (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await enter("page-B")
  expect(button("Discard entered page").disabled).toBe(false)
  await click("Discard entered page")
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body))).toMatchObject({ action: "discard", runId: "page-B" })
  expect(document.body.textContent).toContain("Saved page: run")
  expect(input.value).toBe("page-B")
  expect(button("Discard entered page")).toBeUndefined()
  expect(!!button("Discard saved restore")).toBe(canDiscard)
  expect(document.querySelectorAll('input[type="checkbox"]:disabled')).toHaveLength(0)
  await enter("page-C")
  expect(button("Discard entered page").disabled).toBe(false)
  await enter("")
  expect(button("Discard entered page")).toBeUndefined()
  if (canDiscard) {
    await enter("page-B")
    await click("Discard saved restore")
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body))).toMatchObject({ action: "discard", runId: "run" })
    expect(input.value).toBe("page-B")
    expect(button("Discard entered page").disabled).toBe(false)
    expect(button("Discard saved restore")).toBeUndefined()
  }
  expect(fetcher.mock.calls.filter(([, init]) => JSON.parse(String(init?.body)).action === "discard")).toHaveLength(canDiscard ? 2 : 1)
})

it("tracks discard eligibility independently for each detected page", async () => {
  const listing = { owner: "tenant/user/app", pages: [
    { runId: "page-A", path: "backup/Groups/group-a.json" },
    { runId: "page-B", path: "backup/Groups/group-b.json" },
  ] }
  accounts.discover.mockResolvedValue(listing)
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const { action, runId } = JSON.parse(String(init?.body))
    if (action === "discard") accounts.discover.mockResolvedValue({ ...listing, pages: listing.pages.slice(0, 1) })
    return Response.json(action === "discard" ? { discarded: true } : { ...page, runId, canDiscard: false, outcomes: [{ key: "member", state: "uncertain" }] })
  })
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(PendingDirectoryRestores, { tenant })))
  const [rowA, rowB] = document.querySelectorAll('[aria-label="Unfinished directory restores"] li')
  await act(async () => rowA!.querySelector<HTMLButtonElement>("button")!.click())
  expect([...rowA!.querySelectorAll("button")].map(item => item.textContent)).toEqual(["Confirm results"])
  const discardB = [...rowB!.querySelectorAll("button")].find(item => item.textContent === "Discard")!
  expect(discardB.disabled).toBe(false)
  await act(async () => discardB.click())
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body))).toMatchObject({ action: "discard", runId: "page-B" })
  expect(document.body.textContent).toContain("The result is being confirmed.")
  expect(document.body.textContent).not.toContain("group-b")
})

it("shows saved applied, failed, deferred and uncertain outcomes with retry times immediately on Resume", async () => {
  const retryAt = Date.now() + 120_000
  const outcomes = [
    { key: "applied", state: "applied", targetId: "saved-target" },
    { key: "failed", state: "failed", reason: "Saved refusal" },
    { key: "deferred", state: "deferred", retryAt, deferralCause: "throttle", reason: "Saved throttle" },
    { key: "uncertain", state: "uncertain", retryAt, reason: "Saved unanswered write" },
  ]
  const rows = outcomes.map(outcome => ({ ...page.rows[0]!, key: outcome.key }))
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => Response.json(JSON.parse(String(init?.body)).action === "resume" ? { ...page, rows, selection: outcomes.map(row => row.key), unresolved: true, outcomes } : page))
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  await click("Resume saved page")
  const results = document.querySelector('[aria-label="Directory page results"]')!
  expect(results.textContent).toContain("applied. Target ID: saved-target.")
  expect(results.textContent).toContain("failed. Saved refusal")
  expect(results.textContent).toContain(`Throttled by Microsoft Graph. Earliest retry: ${new Date(retryAt).toLocaleString()}. Saved throttle`)
  expect(results.textContent).toContain(`The result is being confirmed. Earliest retry: ${new Date(retryAt).toLocaleString()}. Saved unanswered write`)
  expect(button("Preview next page").disabled).toBe(true)
  expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).action)).toEqual(["preview", "resume"])
  await click("Preview directory changes")
  expect(document.querySelector('[aria-label="Directory page results"]')).toBeNull()
})

it("shows proxy authentication guidance with its saved timestamp while Graph throttling keeps its label", async () => {
  const retryAt = Date.now() - 120_000
  const outcomes = [{ key: "proxy", state: "deferred", retryAt, deferralCause: "proxy" }, { key: "graph", state: "deferred", retryAt, deferralCause: "throttle" }]
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => Response.json(JSON.parse(String(init?.body)).action === "resume" ? { ...page, rows: outcomes.map(outcome => ({ ...page.rows[0]!, key: outcome.key })), outcomes } : page))
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes"); await click("Resume saved page")
  const results = document.querySelector('[aria-label="Directory page results"]')!
  expect(results.children[0]!.textContent).toContain(`Proxy authentication required. Sign in to the proxy and resume. Earliest retry: ${new Date(retryAt).toLocaleString()}.`)
  expect(results.children[0]!.textContent).not.toContain("Throttled by Microsoft Graph")
  expect(results.children[1]!.textContent).toContain(`Throttled by Microsoft Graph. Earliest retry: ${new Date(retryAt).toLocaleString()}.`)
  expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).action)).toEqual(["preview", "resume"])
})

it("keeps the previous page ID and exact options when the next preview must retry a read", async () => {
  const options = { stage: "relationships", exactMembers: true, exactOwners: false }
  let next = 0
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    return body.previousRunId && ++next === 1 ? Response.json({ error: "A temporary read failure. Retry this preview." }, { status: 409 }) : Response.json({ ...page, options, ...(body.previousRunId ? { runId: "next", more: false } : {}) })
  })
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes"); await click("Preview next page")
  expect(document.body.textContent).toContain("Retry this preview")
  expect(document.body.textContent).toContain("Saved page: run.")
  expect(button("Preview next page").disabled).toBe(false)
  await click("Preview next page")
  expect(JSON.parse(String(fetcher.mock.calls[1]![1]?.body))).toMatchObject({ previousRunId: "run", ...options })
  expect(JSON.parse(String(fetcher.mock.calls[2]![1]?.body))).toEqual(JSON.parse(String(fetcher.mock.calls[1]![1]?.body)))
  expect(document.body.textContent).toContain("Saved page: next.")
})


it("shows Discard after Resume recovers a coordinator-only rejection without confirmation or execution", async () => {
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const action = JSON.parse(String(init?.body)).action
    return Response.json(action === "preview" ? { ...page, canDiscard: false } : action === "resume" ? { ...page, canDiscard: true, unresolved: true, outcomes: [{ key: "member", state: "uncertain" }] } : { ...page, discarded: true, canDiscard: false })
  })
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  expect(button("Discard saved restore")).toBeUndefined()
  await click("Resume saved page")
  expect(button("Discard saved restore").disabled).toBe(false)
  expect(document.querySelector('[aria-label="Directory page results"]')!.textContent).toContain("The result is being confirmed")
  await click("Discard saved restore")
  expect(document.body.textContent).toContain("Saved restore discarded")
  expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).action)).toEqual(["preview", "resume", "discard"])
})

it("shows the role authorization reason instead of a throttle label after resume", async () => {
  const reason = "Your Entra role does not allow this change. Activate the role, then resume."
  const outcome = { key: "member", state: "deferred", retryAt: Date.now() - 1000, deferralCause: "role", reason }
  vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init?: RequestInit) => Response.json(JSON.parse(String(init?.body)).action === "resume" ? { ...page, outcomes: [outcome] } : page)))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes"); await click("Resume saved page")
  const results = document.querySelector('[aria-label="Directory page results"]')!
  expect(results.textContent).toContain(reason)
  expect(results.textContent).not.toContain("Throttled by Microsoft Graph")
  expect(results.textContent).not.toContain("Deferred before dispatch")
})

it.each(["role", "authentication"])("renders the stored %s deferral cause without inferring throttle from its deadline", async deferralCause => {
  const reason = deferralCause === "authentication" ? "Microsoft Graph rejected the connection's authentication. Resume with a fresh connection to repeat permission and approval checks." : "Security-group creation requires a current tenant-wide Groups Administrator or Global Administrator assignment."
  const outcomes = [{ key: "member", state: "deferred", retryAt: Date.now() + 120000, deferralCause, reason }]
  vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init?: RequestInit) => Response.json(JSON.parse(String(init?.body)).action === "resume" ? { ...page, outcomes } : page)))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes"); await click("Resume saved page")
  const results = document.querySelector('[aria-label="Directory page results"]')!
  expect(results.textContent).toContain(reason)
  expect(results.textContent).not.toContain("Throttled by Microsoft Graph")
  expect(results.textContent).not.toContain("Deferred before dispatch")
})

it("keeps the saved page ID after same-owner reauthentication while clearing the displayed review", async () => {
  accounts.discover.mockResolvedValue({ owner: "tenant/user/app", pages: [] })
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(page)))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  await act(async () => accounts.changed!("TENANT"))
  expect(document.body.textContent).not.toContain("Member (user)")
  expect(document.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!.value).toBe("run")
  expect(button("Resume saved page").disabled).toBe(false)
  expect(button("Execute approved changes or resume page")).toBeUndefined()
})

it("recovers only the new owner's unfinished IDs after an account switch and ignores a stale listing", async () => {
  accounts.discover.mockResolvedValue({ owner: "tenant/first/app", pages: [] })
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(page)))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  let resolve!: (value: { owner: string; pages: Array<{ runId: string; path: string }> }) => void
  accounts.discover.mockReturnValueOnce(new Promise(done => { resolve = done }))
  await act(async () => accounts.changed!("tenant"))
  accounts.discover.mockResolvedValue({ owner: "tenant/second/app", pages: [{ runId: "second-page", path: props.path }] })
  await act(async () => accounts.changed!("tenant"))
  await act(async () => resolve({ owner: "tenant/first/app", pages: [{ runId: "private-page", path: "private-path" }] }))
  expect(document.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!.value).toBe("")
  expect(document.body.textContent).toContain("Your unfinished saved restores")
  expect(document.body.textContent).toContain("Saved group restore")
  expect(document.querySelectorAll('[aria-label="Your unfinished saved restores"] li')).toHaveLength(1)
  const fetcher = vi.fn(async () => Response.json(page))
  vi.stubGlobal("fetch", fetcher)
  await click("Resume")
  expect(JSON.parse(String((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toMatchObject({ action: "resume", runId: "second-page" })
})
it("lists saved pages only once a row's review is open and refreshes them after a saved-page action", async () => {
  accounts.discover.mockResolvedValue({ owner: "tenant/user/app", pages: [{ runId: "saved", path: props.path }] })
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ discarded: true, canDiscard: false })))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement("div", null, createElement(DirectoryRestore, props), createElement(DirectoryRestore, { ...props, path: "backup/Groups/other.json" }))))
  expect(accounts.discover).not.toHaveBeenCalled()
  await act(async () => document.querySelector("button")!.click())
  expect(accounts.discover).toHaveBeenCalledTimes(1)
  expect(document.body.textContent).toContain("Saved group restore")
  accounts.discover.mockResolvedValue({ owner: "tenant/user/app", pages: [] })
  await click("Discard")
  expect(accounts.discover).toHaveBeenCalledTimes(2)
  expect(document.body.textContent).not.toContain("Saved group restore")
})
it("keeps an action's result when the saved-page refresh after it fails", async () => {
  accounts.discover.mockResolvedValue({ owner: "tenant/user/app", pages: [] })
  vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init?: RequestInit) => Response.json(JSON.parse(String(init?.body)).action === "preview" ? { ...page, more: false } : { status: "complete", outcomes: [] })))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  await act(async () => document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach(input => input.click()))
  accounts.discover.mockRejectedValue(new Error("Sign in"))
  await click("Execute approved changes or resume page")
  expect(document.body.textContent).toContain("Directory page completed")
  expect(document.body.textContent).not.toContain("could not be listed")
})
it.each(["empty", "error"])("leaves an empty Restore tab footprint when discovery is %s", async mode => {
  if (mode === "empty") accounts.discover.mockResolvedValue({ owner: "tenant/user/app", pages: [] })
  else accounts.discover.mockRejectedValue(new Error("Sign in"))
  const host = document.body.appendChild(document.createElement("div"))
  root = createRoot(host)
  await act(async () => root.render(createElement(PendingDirectoryRestores, { tenant })))
  expect(accounts.discover).toHaveBeenCalledOnce()
  expect(host.innerHTML).toBe("")
})

it("automatically lists and labels saved pages only while the Restore tab is active", async () => {
  accounts.discover.mockResolvedValue({ owner: "tenant/user/app", pages: [
    { runId: "group-page-a", path: "backup/Groups/Security-Admins.json" },
    { runId: "group-page-b", path: "backup/Groups/Security-Admins.json" },
    { runId: "unique-page", path: "backup/AdministrativeUnits/Regional.json" },
    { runId: "unknown-page", path: "" },
  ] })
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(PendingDirectoryRestores, { tenant, active: false })))
  await act(async () => accounts.changed!("tenant"))
  expect(accounts.discover).not.toHaveBeenCalled()
  await act(async () => root.render(createElement(PendingDirectoryRestores, { tenant, active: true })))
  expect(accounts.discover).toHaveBeenCalledTimes(1)
  expect(document.body.textContent).toContain("4 unfinished directory restores need confirmation")
  expect(document.body.textContent).toContain("Group · Security-Admins")
  expect(document.body.textContent).toContain("Administrative unit · Regional")
  expect(document.body.textContent).toContain("Directory restore")
  expect(document.querySelector('[title="group-page-a"]')?.textContent).toBe("group-pa")
  expect(document.querySelector('[title="unique-page"]')).toBeNull()
  expect(document.querySelector('[title="unknown-page"]')?.textContent).toBe("unknown-")
  expect(document.querySelector("input")).toBeNull()
  expect(document.body.textContent).not.toContain("Saved directory restores")
})

it("clears the old owner's pages and results and ignores a stale action response", async () => {
  const oldListing = { owner: "tenant/old/app", pages: [{ runId: "old-page", path: "backup/Groups/Old-group.json" }] }
  accounts.discover.mockResolvedValue(oldListing)
  let resolveAction!: (response: Response) => void
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ ...page, canDiscard: false, outcomes: [{ key: "member", state: "uncertain", targetId: "old-target" }] }))
    .mockReturnValueOnce(new Promise(done => { resolveAction = done }))
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(PendingDirectoryRestores, { tenant })))
  await click("Confirm results")
  expect(document.body.textContent).toContain("old-target")
  await act(async () => accounts.changed!("another-tenant"))
  expect(document.body.textContent).toContain("old-target")
  await click("Confirm results")
  expect(button("Confirming…").disabled).toBe(true)
  accounts.discover.mockResolvedValue({ owner: "tenant/new/app", pages: [{ runId: "new-page", path: "backup/Users/New-user.json" }] })
  await act(async () => accounts.changed!("TENANT"))
  expect(document.body.textContent).toContain("User · New-user")
  expect(document.body.textContent).not.toContain("old-target")
  expect(document.body.textContent).not.toContain("Old-group")
  expect(button("Confirm results").disabled).toBe(false)
  expect(button("Discard").disabled).toBe(false)
  await act(async () => resolveAction(Response.json({ status: "complete", outcomes: [{ key: "member", state: "applied", targetId: "stale-target" }] })))
  expect(document.body.textContent).toContain("User · New-user")
  expect(document.body.textContent).not.toMatch(/Old-group|old-target|stale-target|Directory page completed/)
  expect(accounts.discover).toHaveBeenCalledTimes(3)
})

it("ignores an unfinished listing from before the signed-in account changed", async () => {
  const oldListing = { owner: "tenant/old/app", pages: [{ runId: "old-page", path: "backup/Groups/Old-group.json" }] }
  let resolveListing!: (response: typeof oldListing) => void
  accounts.discover.mockReturnValueOnce(new Promise(done => { resolveListing = done }))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(PendingDirectoryRestores, { tenant })))
  accounts.discover.mockResolvedValue({ owner: "tenant/new/app", pages: [] })
  await act(async () => accounts.changed!("tenant"))
  await act(async () => resolveListing(oldListing))
  expect(accounts.discover).toHaveBeenCalledTimes(2)
  expect(document.body.firstElementChild?.innerHTML).toBe("")
})

it.each(["tenantId", "appId"] as const)("clears pending pages when %s changes while the Restore tab is hidden", async field => {
  accounts.discover.mockResolvedValue({ owner: "tenant/user/app", pages: [{ runId: "old-page", path: props.path }] })
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(PendingDirectoryRestores, { tenant })))
  expect(document.body.textContent).toContain("Group · group")
  const newTenant = { ...tenant, credentials: { ...tenant.credentials, [field]: "new-value" } }
  await act(async () => root.render(createElement(PendingDirectoryRestores, { tenant: newTenant, active: false })))
  expect(document.body.firstElementChild?.innerHTML).toBe("")
  expect(accounts.discover).toHaveBeenCalledOnce()
  accounts.discover.mockResolvedValue({ owner: "tenant/user/app", pages: [] })
  await act(async () => root.render(createElement(PendingDirectoryRestores, { tenant: newTenant, active: true })))
  expect(accounts.discover).toHaveBeenCalledTimes(2)
  expect(document.body.firstElementChild?.innerHTML).toBe("")
})

it("keeps a completed confirmation visible until it is dismissed", async () => {
  accounts.discover.mockResolvedValueOnce({ owner: "tenant/user/app", pages: [{ runId: "saved", path: props.path }] })
    .mockResolvedValue({ owner: "tenant/user/app", pages: [] })
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ status: "complete", outcomes: [{ key: "member", state: "applied" }] })))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(PendingDirectoryRestores, { tenant })))
  await click("Confirm results")
  expect(document.body.textContent).toContain("Directory restore updated")
  expect(document.body.textContent).toContain("Directory page completed. Preview again for remaining differences.")
  expect(document.querySelector('[aria-label="Unfinished directory restores"]')).toBeNull()
  await click("Dismiss")
  expect(document.body.firstElementChild?.innerHTML).toBe("")
})

it("clears previous page outcomes, reports errors, and re-enables buttons when a saved action fails", async () => {
  const pages = [
    { runId: "page-A", path: "backup/Groups/Alpha.json" },
    { runId: "page-B", path: "backup/Users/Beta.json" },
  ]
  accounts.discover.mockResolvedValue({ owner: "tenant/user/app", pages })
  const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    if (body.runId === "page-A") return Response.json({ ...page, runId: "page-A", canDiscard: false, outcomes: [{ key: "member", state: "uncertain", targetId: "alpha-target" }] })
    return Response.json({ error: "Confirm the uncertain result before discarding this saved restore." }, { status: 409 })
  })
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(PendingDirectoryRestores, { tenant })))
  const confirmA = document.querySelector<HTMLButtonElement>('button[aria-label="Confirm results for Group · Alpha"]')!
  const discardB = document.querySelector<HTMLButtonElement>('button[aria-label="Discard User · Beta"]')!
  await act(async () => confirmA.click())
  expect(document.body.textContent).toContain("alpha-target")
  await act(async () => discardB.click())
  expect(document.body.textContent).not.toContain("alpha-target")
  expect(document.body.textContent).toContain("Confirm the uncertain result before discarding this saved restore.")
  expect(document.body.textContent).toContain("User · Beta")
  expect(confirmA.disabled).toBe(false)
  expect(discardB.disabled).toBe(false)
})

it("shows a listing error when refreshing visible pending restores fails on tab revisit", async () => {
  accounts.discover.mockResolvedValueOnce({ owner: "tenant/user/app", pages: [{ runId: "saved", path: props.path }] })
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(PendingDirectoryRestores, { tenant, active: true })))
  expect(document.body.textContent).toContain("Group · group")
  await act(async () => root.render(createElement(PendingDirectoryRestores, { tenant, active: false })))
  accounts.discover.mockRejectedValueOnce(new Error("Sign in"))
  await act(async () => root.render(createElement(PendingDirectoryRestores, { tenant, active: true })))
  expect(document.body.textContent).toContain("Your saved restores could not be listed.")
})

it.each(["community", null] as const)("gates row directory restore to Pro and MSP when plan is %s without listing saved pages or opening the review panel", async plan => {
  const fetcher = vi.fn()
  vi.stubGlobal("fetch", fetcher)
  accounts.discover.mockResolvedValue({ owner: "tenant/user/app", pages: [{ runId: "saved", path: props.path }] })
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, { ...props, plan })))
  const reviewButton = [...document.querySelectorAll("button")].find(item => item.textContent?.startsWith("Review this group")) as HTMLButtonElement | undefined
  expect(reviewButton).toBeTruthy()
  expect(reviewButton!.getAttribute("aria-disabled")).toBe("true")
  expect(reviewButton!.disabled).toBe(plan === null)
  expect(reviewButton!.textContent).toContain("Pro")
  expect(accounts.discover).not.toHaveBeenCalled()
  expect(fetcher).not.toHaveBeenCalled()
  expect(document.body.textContent).not.toContain("Preview directory changes")
})
it("clears busy state on downgrade during preview so restoring Pro leaves the row usable", async () => {
  let resolvePreview!: (value: Response) => void
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { resolvePreview = resolve })))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, { ...props, plan: "pro" })))
  await click("Review this group")
  await click("Preview directory changes")
  await act(async () => root.render(createElement(DirectoryRestore, { ...props, plan: "community" })))
  await act(async () => root.render(createElement(DirectoryRestore, { ...props, plan: "pro" })))
  expect((button("Review this group") as HTMLButtonElement).disabled).toBe(false)
  await act(async () => resolvePreview(Response.json(page)))
  expect((button("Review this group") as HTMLButtonElement).disabled).toBe(false)
})
it("keeps Cancel directory restore available when downgraded during an active execution and clears busy once it settles", async () => {
  let resolveRestore!: (value: Response) => void
  const actions: string[] = []
  vi.stubGlobal("fetch", vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    actions.push(body.action)
    if (body.action === "preview") return Promise.resolve(Response.json(page))
    if (body.action === "cancel") return Promise.resolve(Response.json({ cancelled: true }))
    return new Promise<Response>(resolve => { resolveRestore = resolve })
  }))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, { ...props, plan: "pro" })))
  await click("Review this group"); await click("Preview directory changes")
  const checks = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
  await act(async () => checks.forEach(input => input.click()))
  await click("Execute approved changes or resume page")
  await act(async () => root.render(createElement(DirectoryRestore, { ...props, plan: "community" })))
  expect(button("Cancel directory restore")).toBeTruthy()
  await act(async () => root.render(createElement(DirectoryRestore, { ...props, plan: "pro" })))
  expect(button("Cancel directory restore")).toBeTruthy()
  await click("Cancel directory restore")
  expect(actions).toContain("cancel")
  await act(async () => resolveRestore(Response.json({ cancelled: true })))
  expect(button("Cancel directory restore")).toBeUndefined()
  expect((button("Review this group") as HTMLButtonElement).disabled).toBe(false)
})
it("shows the final completion status when an active restore finishes while downgraded", async () => {
  let resolveRestore!: (value: Response) => void
  vi.stubGlobal("fetch", vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    if (body.action === "preview") return Promise.resolve(Response.json(page))
    return new Promise<Response>(resolve => { resolveRestore = resolve })
  }))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, { ...props, plan: "pro" })))
  await click("Review this group"); await click("Preview directory changes")
  await act(async () => document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach(input => input.click()))
  await click("Execute approved changes or resume page")
  await act(async () => root.render(createElement(DirectoryRestore, { ...props, plan: "community" })))
  await act(async () => resolveRestore(Response.json({ status: "complete", failed: 0, outcomes: [] })))
  expect(document.body.textContent).toContain("Directory page completed.")
  expect(button("Cancel directory restore")).toBeUndefined()
})

it("confirms a device match, asks for a chosen device on a name-only match and never offers execute", async () => {
  const candidate = (id: string, name: string) => ({ id, displayName: name, operatingSystem: "Windows", registrationDateTime: "2026-12-01T08:00:00Z" })
  const matchRow = (deviceMatch: { status: string; via?: string; candidates: unknown[] }, approvals: string[]) => ({ ...page, more: false, rows: [{ key: "match", review: { principal: null, resource: { id: "d", name: "CONTOSO-LT-042", type: "device" }, privilege: "device match", scope: "tenant/device/d", approvals, notices: deviceMatch.status === "matched" ? ["Matched by Autopilot ZTDID."] : [], changes: [], roleAssignable: false, deviceMatch } }] })
  let preview = matchRow({ status: "matched", via: "ztdid", candidates: [candidate("n1", "CONTOSO-LT-042")] }, ["device-match"])
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => Response.json(JSON.parse(String(init?.body)).action === "preview" ? preview : { confirmed: true }))
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, { ...props, path: "backup/EntraDevices/device.json" })))
  await click("Review this device"); await click("Preview directory changes")
  expect(document.body.textContent).toContain("Matched by Autopilot ZTDID.")
  expect(document.body.textContent).toContain("Live device: CONTOSO-LT-042, Windows, registered 2026-12-01")
  expect(document.querySelector("select option[value='n1']")).toBeNull()
  expect(document.body.textContent).not.toContain("Execute approved changes")
  expect((button("Confirm device match") as HTMLButtonElement).disabled).toBe(true)
  await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
  expect(document.body.textContent).toContain("Confirm this is the same device")
  await click("Confirm device match")
  expect(JSON.parse(String(fetcher.mock.calls[1]![1]?.body))).toMatchObject({ action: "confirm-device", runId: "run", fingerprint: "bound", approvals: { match: ["device-match"] } })
  expect(document.body.textContent).toContain("Device match saved")
  // Confirming the device finishes step 1 and moves to step 2.
  expect(step(1).getAttribute("aria-current")).toBe("step")
  expect(step(0).textContent).toContain("Done")
  await act(async () => step(0).click())

  preview = matchRow({ status: "suggested", candidates: [candidate("n1", "CONTOSO-LT-042"), candidate("n2", "CONTOSO-LT-042")] }, ["device-match", "device-name-only"])
  await click("Preview directory changes")
  expect(document.body.textContent).toContain("I checked this device myself; it matched by name only")
  const checks = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
  for (const check of checks) await act(async () => check.click())
  expect((button("Confirm device match") as HTMLButtonElement).disabled).toBe(true)
  const choose = [...document.querySelectorAll("select")].find(item => item.querySelector("option[value='n2']"))!
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(choose, "n2"); choose.dispatchEvent(new Event("change", { bubbles: true })) })
  expect((button("Confirm device match") as HTMLButtonElement).disabled).toBe(false)
  await click("Confirm device match")
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body))).toMatchObject({ action: "confirm-device", candidateId: "n2" })
})

// The guided recovery flow: steps, one Approve per row, plain sentences, Details and saved pages.
const base = page.rows[0]!.review
const userReview = (privilege: string, extra: Record<string, unknown> = {}) => ({ ...base, principal: null, resource: { id: "u-guid", name: "Avery Chen", type: "user" }, privilege, scope: "tenant/user/u-guid", approvals: ["directory-item"], notices: [], changes: [], ...extra })
const preview = (...reviews: Array<Record<string, unknown>>) => ({ ...page, more: false, rows: reviews.map((review, index) => ({ key: `row-${index}`, review })) })
const open = async (body: unknown, path: string, label: string, plan: "pro" = "pro") => {
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => Response.json(JSON.parse(String(init?.body)).action === "preview" ? body : { status: "complete", outcomes: [{ key: "row-0", state: "applied", targetId: "new-id" }] }))
  vi.stubGlobal("fetch", fetcher)
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, { ...props, path, plan })))
  await click(label); await click("Preview directory changes")
  return fetcher
}
const sent = (fetcher: ReturnType<typeof vi.fn>, index: number) => JSON.parse(String((fetcher.mock.calls[index] as unknown as [string, RequestInit])[1].body))
const withoutDetails = () => { const copy = document.body.cloneNode(true) as HTMLElement; copy.querySelectorAll("details").forEach(item => item.remove()); return copy.textContent! }

it("approves every kind of a row with one checkbox and clears them when it is unchecked", async () => {
  const fetcher = await open(page, props.path, "Review this group")
  const box = () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!
  expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(1)
  expect(box().closest("label")!.textContent).toBe("Approve")
  expect(document.body.textContent).toContain("This approves:")
  expect(document.body.textContent).toContain("Approve this individual change")
  expect(document.body.textContent).toContain("Approve undoing the apparent security response")
  await act(async () => box().click())
  expect(box().checked).toBe(true)
  await act(async () => box().click())
  expect(box().checked).toBe(false)
  expect((button("Execute approved changes or resume page") as HTMLButtonElement).disabled).toBe(true)
  await act(async () => box().click())
  await click("Execute approved changes or resume page")
  // The same approvals the two separate boxes sent before the redesign.
  expect(sent(fetcher, 1)).toMatchObject({ action: "restore", approvals: { member: ["directory-item", "security-response"] } })
  expect(Object.keys(sent(fetcher, 1).approvals)).toEqual(["member"])
})

it("shows a blocked row's blocker and no checkbox, and offers no approve-all", async () => {
  await open(preview({ ...base, blocker: "Dynamic group members follow the rule." }, { ...base, principal: { id: "q", name: "Quinn", type: "user" } }), props.path, "Review this group")
  expect(document.body.textContent).toContain("Blocked: Dynamic group members follow the rule.")
  expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(1)
  expect(document.body.textContent).not.toMatch(/approve all/i)
})

it.each([
  ["create", "Recreate Avery Chen"],
  ["recycle", "Restore Avery Chen from the recycle bin"],
  ["profile", "Set the profile of Avery Chen"],
])("leads a %s row with a plain sentence", async (privilege, sentence) => {
  await open(preview(userReview(privilege)), "backup/Users/user.json", "Review this user")
  expect(document.querySelector('[role="group"] p')!.textContent).toBe(sentence)
})

it("lists property changes compactly and keeps the profile caveat without repeating the summary", async () => {
  const changes = [{ property: "jobTitle", before: null, after: "Analyst" }, { property: "onPremisesExtensionAttributes", before: null, after: { extensionAttribute1: "a", extensionAttribute4: "b" } }]
  await open(preview(userReview("profile", { changes, notices: ["Sets on the recreated user: jobTitle → Analyst. Mail, aliases, manager, licenses and sign-in are not restored."] })), "backup/Users/user.json", "Review this user")
  const text = withoutDetails()
  expect(text).toContain("Job title: none → Analyst")
  expect(text).toContain("Extension attributes: extensionAttribute1, extensionAttribute4")
  expect(text).toContain("Mail, aliases, manager, licenses and sign-in are not restored.")
  expect(text).not.toContain("Sets on the recreated user")
  expect(text).not.toContain("Current:")
})

it("keeps the scope, raw IDs and the before and after lines behind a closed Details disclosure", async () => {
  await open(page, props.path, "Review this group")
  const details = [...document.querySelectorAll("details")].find(item => item.textContent?.includes("tenant/group/g"))!
  expect(details.querySelector("summary")!.textContent).toBe("Details")
  expect(details.open).toBe(false)
  for (const raw of ["tenant/group/g", "User ID: p", "Group ID: g", "Current: Not assigned now"]) expect(details.textContent).toContain(raw)
  const visible = withoutDetails()
  for (const raw of ["tenant/group/g", "Current:", "Restore:"]) expect(visible).not.toContain(raw)
  expect(visible).toContain("Add Member to Team")
})

it("shows a notice that repeats across rows once above them and keeps unique notices on their row", async () => {
  const shared = "The current state looks deliberate."
  const rows = ["A", "B", "C"].map(name => ({ ...base, principal: { id: name, name, type: "user" }, notices: name === "C" ? [shared, "Only for C."] : [shared] }))
  await open(preview(...rows), props.path, "Review this group")
  expect(document.body.textContent!.split(shared)).toHaveLength(2)
  const banner = document.querySelector('[aria-label="Notices for this page"]')!
  expect(banner.textContent).toBe(shared)
  const cards = [...document.querySelectorAll('[role="group"] > div')]
  expect(cards.map(card => card.textContent?.includes(shared))).toEqual([false, false, false])
  expect(cards.map(card => card.textContent?.includes("Only for C."))).toEqual([false, false, true])
})

it.each([
  ["Users", "Review this user", "Group memberships", [userReview("recycle")]],
  ["Groups", "Review this group", "Members and owners", [{ ...base, privilege: "update" }]],
  ["EntraDevices", "Review this device", "Groups", [{ ...base, principal: null, privilege: "device match", resource: { id: "d", name: "CONTOSO-LT-042", type: "device" }, approvals: ["device-match"], deviceMatch: { status: "matched", via: "ztdid", candidates: [] } }]],
] as const)("replaces the stage select with two steps for %s", async (folder, label, second, rows) => {
  await open(preview(...rows), `backup/${folder}/item.json`, label)
  expect(document.querySelector("select")).toBeNull()
  expect(step(0).getAttribute("aria-current")).toBe("step")
  expect(step(0).textContent).toMatch(/^01 (Bring back (Avery Chen|Team)|Confirm device)/)
  expect(step(1).textContent).toMatch(new RegExp(`^02 ${second}`))
  expect(step(0).textContent).not.toContain("Done")
})

it("moves to step 2 after step 1 is applied and sends the unchanged relationship stage", async () => {
  const fetcher = await open(preview(userReview("create")), "backup/Users/user.json", "Review this user")
  expect(sent(fetcher, 0)).toMatchObject({ action: "preview", stage: "object" })
  await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
  await click("Execute approved changes or resume page")
  expect(sent(fetcher, 1)).toMatchObject({ action: "restore", stage: "object" })
  expect(step(0).textContent).toContain("Done")
  expect(step(1).getAttribute("aria-current")).toBe("step")
  expect(document.body.textContent).toContain("Target ID: new-id")
  await click("Preview directory changes")
  expect(sent(fetcher, 2)).toMatchObject({ action: "preview", stage: "relationships" })
})

it("stays on step 1 while rows remain unapproved or more pages exist", async () => {
  await open({ ...preview(userReview("create"), userReview("update")), more: true }, "backup/Users/user.json", "Review this user")
  await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
  await click("Execute approved changes or resume page")
  expect(step(0).getAttribute("aria-current")).toBe("step")
  expect(step(0).textContent).not.toContain("Done")
})

it("says an object is already in the tenant when step 1 has nothing left and keeps step 2 available", async () => {
  await open({ ...page, more: false, rows: [] }, "backup/Users/user.json", "Review this user")
  expect(step(0).textContent).toContain("Already in the tenant")
  expect(step(1).disabled).toBe(false)
  await act(async () => step(1).click())
  expect(step(1).getAttribute("aria-current")).toBe("step")
})

it("lists unfinished saved restores with the object name and step and offers Resume, Confirm results and Discard", async () => {
  accounts.discover.mockResolvedValue({ owner: "tenant/user/app", pages: [{ runId: "run", path: props.path }, { runId: "older", path: "backup/Users/u.json" }] })
  await open(preview(base), props.path, "Review this group")
  const fetcher = vi.fn(async () => Response.json(page))
  vi.stubGlobal("fetch", fetcher)
  const entries = [...document.querySelectorAll('[aria-label="Your unfinished saved restores"] li')]
  expect(entries.map(entry => entry.querySelector("p")!.textContent)).toEqual(["Team", "Saved user restore"])
  expect(entries[0]!.textContent).toContain("Step 1: Bring back Team")
  expect([...entries[0]!.querySelectorAll("button")].map(item => item.textContent)).toEqual(["Resume", "Confirm results", "Discard"])
  await act(async () => entries[1]!.querySelectorAll("button")[0]!.click())
  expect(sent(fetcher, 0)).toMatchObject({ action: "resume", runId: "older" })
  const second = () => document.querySelectorAll('[aria-label="Your unfinished saved restores"] li')[1]!.querySelectorAll("button")
  await act(async () => second()[1]!.click())
  expect(sent(fetcher, 1)).toMatchObject({ action: "reconcile", runId: "older" })
  await act(async () => second()[2]!.click())
  expect(sent(fetcher, 2)).toMatchObject({ action: "discard", runId: "older" })
})

it("keeps typing a saved page ID behind an 'Enter a saved page ID' disclosure", async () => {
  await open(page, props.path, "Review this group")
  const details = [...document.querySelectorAll("details")].find(item => item.querySelector("summary")?.textContent === "Enter a saved page ID")!
  expect(details.open).toBe(false)
  expect(details.querySelector("input")).not.toBeNull()
  expect(details.textContent).toContain("Resume saved page")
})

it("lists what is never restored behind a disclosure and keeps only object-specific rules up front", async () => {
  await open(page, props.path, "Review this group")
  const text = withoutDetails()
  expect(text).toContain("Each change needs your approval. Recreated objects get a new ID.")
  expect(text).toContain("Conditional Access")
  expect(text).not.toContain("Account activation, recycle recovery")
  const never = [...document.querySelectorAll("details")].find(item => item.querySelector("summary")?.textContent === "What isn't restored")!
  expect(never.textContent).toContain("User passwords and authentication methods")
  expect(never.open).toBe(false)
})

it("offers only recreate for a group and hides the owner removal checkbox while it is blocked", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...page, options: { stage: "relationships", exactMembers: false, exactOwners: false } })))
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group")
  expect(document.body.textContent).toContain("Recreate it from this backup.")
  expect(document.body.textContent).not.toContain("recycle bin")
  await click("Preview directory changes")
  expect(document.body.textContent).toContain("Exact membership for this group")
  expect(document.body.textContent).not.toContain("Exact ownership")
  ownerRemoval.admitted = true
  await act(async () => root.unmount())
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(DirectoryRestore, props)))
  await click("Review this group"); await click("Preview directory changes")
  expect(document.body.textContent).toContain("Exact ownership for this group")
})
