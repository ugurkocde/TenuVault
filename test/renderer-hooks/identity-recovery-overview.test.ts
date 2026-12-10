import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { IdentityRecoveryOverview } from "../../src/portal/components/backup/identity-recovery-overview"
const review = vi.hoisted(() => vi.fn())
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: { auth: {} } }))
vi.mock("../../src/portal/components/backup/directory-restore", () => ({ DirectoryRestore: (props: Record<string, unknown>) => { review(props); return null } }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root
const tenant = { name: "Contoso", credentials: { tenantId: "tenant", appId: "app", clientSecret: "placeholder" }, storageAccountName: "local" }
const data = {
  users: [{ sourceId: "u1", name: "Avery Chen", status: "recycle", detail: "22 days left", action: "Restore" }, { sourceId: "u2", name: "Jordan Patel", status: "live" }, { sourceId: "u3", name: "Priya Raman", status: "unverified", detail: "Could not be checked" }],
  groups: [{ sourceId: "g1", name: "Finance Team", status: "recreate", action: "Recreate" }],
  devices: [],
  truncated: false,
}
const mount = async (props: Partial<Parameters<typeof IdentityRecoveryOverview>[0]> = {}) => {
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root.render(createElement(IdentityRecoveryOverview, { tenant, backupIds: ["backup"], ...props })))
}
const respond = (body: unknown, status = 200) => vi.stubGlobal("fetch", vi.fn(async () => Response.json(body, { status })))
const tab = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(item => item.textContent?.startsWith(name))!
const text = () => document.body.textContent ?? ""
afterEach(async () => { if (root) await act(async () => root.unmount()); document.body.innerHTML = ""; review.mockReset(); vi.unstubAllGlobals() })

it("shows Users, Groups and Devices tabs with the count needing action, and marks the active one", async () => {
  respond(data)
  await mount()
  expect([...document.querySelectorAll('[role="tab"]')].map(item => item.textContent)).toEqual(["Users1", "Groups1", "Devices0"])
  expect(tab("Users").getAttribute("aria-selected")).toBe("true")
  expect(tab("Groups").getAttribute("aria-selected")).toBe("false")
  await act(async () => tab("Groups").click())
  expect(tab("Groups").getAttribute("aria-selected")).toBe("true")
  expect(text()).toContain("Finance Team")
  expect(JSON.parse(String((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1].body))).toMatchObject({ tenantId: "tenant", backupId: "backup", storageAccountName: "local" })
})

it("moves between tabs with the arrow keys", async () => {
  respond(data)
  await mount()
  await act(async () => tab("Users").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })))
  expect(tab("Groups").getAttribute("aria-selected")).toBe("true")
  expect(document.activeElement).toBe(tab("Groups"))
  await act(async () => tab("Groups").dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })))
  expect(tab("Devices").getAttribute("aria-selected")).toBe("true")
})

it("lists what needs attention, including unverified items, until Show all adds the live ones", async () => {
  respond(data)
  await mount()
  expect(text()).toContain("Avery Chen")
  expect(text()).toContain("22 days left")
  expect(text()).not.toContain("Jordan Patel")
  expect(text()).toContain("Priya Raman")
  expect(text()).toContain("Could not be checked")
  await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
  expect(text()).toContain("Jordan Patel")
  expect([...document.querySelectorAll("li")].find(item => item.textContent?.includes("Priya Raman"))!.querySelector("button")).toBeNull()
})

it("opens the existing guided review for the item when its action is used", async () => {
  respond(data)
  await mount()
  expect(review).not.toHaveBeenCalled()
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Restore Avery Chen"]')!.click())
  expect(review).toHaveBeenCalledWith(expect.objectContaining({ autoOpen: true, backupId: "backup", path: "backup/Users/u1.json", tenant, plan: "pro" }))
})

it("keeps the plan gate on the action", async () => {
  respond(data)
  await mount({ plan: "community" })
  expect(document.querySelector('button[aria-label="Restore Avery Chen"]')).toBeNull()
  expect(document.querySelector<HTMLButtonElement>('li button[aria-disabled="true"]')?.textContent).toContain("Restore")
})

it("says so when nothing needs recovery", async () => {
  respond({ users: [], groups: [], devices: [], truncated: false })
  await mount()
  expect(text()).toContain("Nothing to recover from this backup")
})

it("shows a loading state, then the error from the route", async () => {
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})))
  await mount()
  expect(text()).toContain("Checking what can be recovered")
  await act(async () => root.unmount())
  respond({ error: "This backup belongs to another tenant." }, 403)
  await mount()
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("This backup belongs to another tenant.")
})

it("says when the list was cut at the cap", async () => {
  respond({ ...data, truncated: true })
  await mount()
  expect(document.querySelector('[role="status"]')?.textContent).toContain("5,000")
})
