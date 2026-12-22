import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { TenuVaultConsent } from "../../src/renderer/components/TenuVaultConsent"
import { servicePack, tenantPermissionPacks } from "../../src/shared/services/permission-packs"
import { NOT_ACTIVE_ISSUE, type PackConsentPlan } from "../../src/shared/pack-consent"

const auth = vi.hoisted(() => ({ packConsentPlan: vi.fn(), packConsent: vi.fn(), switchConnection: vi.fn(), restorePackConsent: vi.fn(), cancelSignIn: vi.fn() }))
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: { auth } }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const reviewPlan: PackConsentPlan = {
  packs: tenantPermissionPacks({ intune: { access: "backup" }, conditionalAccess: { access: "backup" } }, { azure: false, audit: false }),
  restore: [
    { service: "intune", label: "Intune", pack: servicePack("intune", "restore"), granted: false },
    { service: "conditionalAccess", label: "Entra Conditional Access", pack: servicePack("conditionalAccess", "restore"), granted: true },
  ],
}

it("offers per-service restore consent and refreshes access after verification", async () => {
  const tenantId = "aaaaaaaa-1111-1111-1111-111111111111"
  auth.packConsent.mockClear()
  auth.packConsentPlan.mockReset().mockResolvedValueOnce(reviewPlan).mockResolvedValueOnce({
    ...reviewPlan, restore: reviewPlan.restore?.map(row => ({ ...row, granted: true })),
  })
  auth.restorePackConsent.mockReset().mockResolvedValueOnce({ status: "received" }).mockResolvedValueOnce({ status: "verified" })
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  const button = (text: string, scope: ParentNode = document) => [...scope.querySelectorAll("button")].find(node => node.textContent === text)
  try {
    await act(async () => root.render(createElement(TenuVaultConsent, { tenantId, plan: reviewPlan, active: true })))
    await act(async () => button("Review permission packs")!.click())
    const section = document.querySelector("section")!
    expect(section.querySelector("h3")?.textContent).toBe("Restore access")
    const rows = [...section.querySelectorAll("li")]
    expect(rows.map(row => row.firstChild?.textContent)).toEqual(["Intune restore", "Entra Conditional Access restore"])
    expect(rows[0]?.textContent).toContain("Not allowed")
    expect(rows[1]?.textContent).toContain("Allowed")
    expect(rows[1]?.querySelector("button")).toBeNull()
    expect([...document.querySelectorAll("select option")].map(option => option.getAttribute("value"))).toEqual(reviewPlan.packs.map(pack => pack.id))

    await act(async () => button("Allow restore", rows[0])!.click())
    const restoreDialog = [...document.querySelectorAll("[role=dialog]")].find(dialog => dialog.querySelector("h2")?.textContent === "Allow restore for Intune")!
    expect([...restoreDialog.querySelectorAll("option")].map(option => option.value)).toEqual(["intune-restore"])
    await act(async () => button("Open admin consent", restoreDialog)!.click())
    await act(async () => button("Check again", restoreDialog)!.click())
    expect(auth.restorePackConsent.mock.calls).toEqual([[tenantId, "intune", "open"], [tenantId, "intune", "check"]])
    expect(auth.packConsent).not.toHaveBeenCalled()
    expect(auth.packConsentPlan.mock.calls).toEqual([[tenantId], [tenantId]])
    expect(rows[0]?.textContent).toBe("Intune restoreAllowed")
    expect(rows[0]?.querySelector("button")).toBeNull()
    expect(document.body.contains(restoreDialog)).toBe(false)
  } finally {
    act(() => root.unmount())
    container.remove()
  }
})

it.each(["switch", "restore", "storage", "empty"] as const)("hides the restore section for %s", async variant => {
  const tenantId = "aaaaaaaa-1111-1111-1111-111111111111"
  const plan = variant === "empty" ? { packs: reviewPlan.packs, restore: [] } : reviewPlan
  auth.packConsentPlan.mockReset().mockResolvedValue(plan)
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  try {
    await act(async () => root.render(createElement(TenuVaultConsent, {
      tenantId, plan, active: variant !== "switch",
      restore: variant === "restore" ? { id: "intune", label: "Intune" } : undefined,
      storage: variant === "storage" ? { onVerified: vi.fn() } : undefined,
    })))
    await act(async () => container.querySelector("button")!.click())
    expect(document.querySelector("[role=dialog]")).toBeTruthy()
    expect([...document.querySelectorAll("h3")].some(heading => heading.textContent === "Restore access")).toBe(false)
  } finally {
    act(() => root.unmount())
    container.remove()
  }
})

it.each(["sign-in", "admin consent"])("offers approval for the selected pack after a refusal from %s", async origin => {
  const tenantId = "aaaaaaaa-1111-1111-1111-111111111111"
  const plan = { packs: tenantPermissionPacks({ intune: { access: "backup" } }, { azure: false, audit: false }) }
  auth.packConsentPlan.mockResolvedValue(plan)
  auth.switchConnection.mockReset().mockResolvedValue({ error: { code: "AADSTS90095", message: "Approval required" } })
  auth.packConsent.mockReset().mockImplementation(async (_tenant, _pack, action) =>
    (origin === "sign-in" && action === "open")
      ? { status: "error", issue: { code: "AADSTS65001", message: "Admin consent refused" } }
      : { status: "waiting", issue: { code: "AADSTS90095", message: "Approval required" } })
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  const button = (text: string) => [...document.querySelectorAll("button")].find(node => node.textContent === text)
  try {
    await act(async () => root.render(createElement(TenuVaultConsent, { tenantId, plan, active: false, onChanged: vi.fn() })))
    await act(async () => button("Use TenuVault app")!.click())
    expect(button("Request approval")).toBeUndefined()
    if (origin === "sign-in") {
      await act(async () => button("Sign in")!.click())
      expect(button("Request approval")).toBeDefined()
      expect(document.querySelector("[role=alert]")?.textContent).toContain("Choose a permission pack")
      expect(auth.packConsent).not.toHaveBeenCalled()
    }
    const select = document.querySelector("select")!
    const choose = async (id: string) => act(async () => {
      select.value = id
      select.dispatchEvent(new Event("change", { bubbles: true }))
    })
    await choose("intune-backup")
    await act(async () => button("Open admin consent")!.click())
    expect(button("Request approval")).toBeDefined()
    if (origin === "sign-in") expect(document.querySelector("[role=alert]")?.textContent).toBe("Admin consent refused")
    await choose("basics")
    if (origin === "sign-in") expect(button("Request approval")).toBeDefined()
    else expect(button("Request approval")).toBeUndefined()
    await choose("intune-backup")
    await act(async () => button("Request approval")!.click())
    expect(auth.packConsent).toHaveBeenLastCalledWith(tenantId, "intune-backup", "request")
  } finally {
    act(() => root.unmount())
    container.remove()
  }
})

it("shows the wait after a confirmed restore consent and then added, not active yet with Check again", async () => {
  const tenantId = "aaaaaaaa-1111-1111-1111-111111111111"
  let finish: (value: unknown) => void = () => undefined
  auth.restorePackConsent.mockReset().mockImplementation(async (_tenant, _service, action) => action === "open"
    ? { status: "received" }
    : new Promise(resolve => { finish = resolve }))
  auth.cancelSignIn.mockReset().mockResolvedValue(true)
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  const button = (text: string) => [...document.querySelectorAll("button")].find(node => node.textContent === text)
  const status = () => [...document.querySelectorAll("[role=status]")].map(node => node.textContent).join(" ")
  try {
    await act(async () => root.render(createElement(TenuVaultConsent, { tenantId, plan: { packs: [servicePack("intune", "restore")] }, active: true, restore: { id: "intune", label: "Intune" } })))
    await act(async () => button("Allow restore for Intune")!.click())
    await act(async () => button("Open admin consent")!.click())
    expect(status()).toContain("Microsoft can take a few minutes to apply it")
    await act(async () => button("Check again")!.click())
    expect(status()).toContain("Waiting for Microsoft to apply the approval")
    expect(status()).not.toContain("Waiting for approval")
    // Cancel request stops only the check in the main process.
    await act(async () => button("Cancel request")!.click())
    expect(auth.cancelSignIn).toHaveBeenCalledTimes(1)
    await act(async () => finish({ status: "waiting", issue: NOT_ACTIVE_ISSUE }))
    expect(status()).toContain("Permissions added, not active yet")
    expect(status()).not.toContain("Waiting for approval")
    expect(document.body.textContent).toContain(NOT_ACTIVE_ISSUE.message)
    expect(document.querySelector("[role=alert]")).toBeNull()
    expect(button("Check again")).toBeDefined()
    await act(async () => button("Check again")!.click())
    expect(status()).toContain("Waiting for Microsoft to apply the approval")
    await act(async () => finish({ status: "verified" }))
    expect(auth.restorePackConsent).toHaveBeenLastCalledWith(tenantId, "intune", "check")
  } finally {
    act(() => root.unmount())
    container.remove()
  }
})
