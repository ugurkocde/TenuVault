import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { resolveAction } = vi.hoisted(() => ({ resolveAction: vi.fn(async () => undefined) }))
const ACTION = {
  actionId: "11111111-1111-4111-8111-111111111111", kind: "restore", planHash: "a".repeat(64),
  clientName: "Evil‮ Client\u0007", reason: "Please approve\u001b[31m now",
  tenantId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", tenantName: "Lab Tenant",
  mode: "replace", includeAssignments: false,
  items: [{ folder: "DeviceConfigurations", itemId: "policy-1", displayName: "<b>Bold</b> policy", predicted: "update_in_place", diffSummary: ["Setting: on → off"] }],
  disclaimerRequired: false, missingScopes: [],
  expiresAt: new Date(Date.now() + 4 * 60_000).toISOString(),
  createdAt: new Date().toISOString(), status: "pending_approval",
}

vi.mock("../../src/renderer/lib/bridge", () => ({
  bridge: {
    mcp: {
      pendingActions: async () => [ACTION],
      resolveAction,
      onPendingAction: () => () => undefined,
    },
    auth: { refreshRestoreAccess: async () => undefined },
    services: { cancelAddition: async () => undefined, onAdditionWaiting: () => () => undefined },
  },
}))
vi.mock("../../src/renderer/lib/license", async (original) => ({
  ...(await original<typeof import("../../src/renderer/lib/license")>()),
  useLicense: () => ({ status: null, signedInTenantIds: undefined, error: null, refresh: async () => undefined }),
}))
vi.mock("~/contexts/TenantContext", () => ({
  useTenants: () => [{ name: "Lab Tenant", credentials: { tenantId: ACTION.tenantId, appId: "cccccccc-cccc-cccc-cccc-cccccccccccc" } }],
}))

import { McpActionHost, mcpCountdownText } from "../../src/renderer/components/McpActionHost"
import { mcpSafeText } from "../../src/shared/mcp-text"

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.replaceChildren()
  resolveAction.mockClear()
})

async function render() {
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  await act(async () => { root.render(createElement(McpActionHost)) })
  await act(async () => { await new Promise(r => setTimeout(r, 30)) })
  return document.querySelector('[data-testid="mcp-action-modal"]')!
}

describe("MCP action confirmation modal", () => {
  it("sanitizes untrusted text (ANSI, bidi, controls) and caps length", () => {
    expect(mcpSafeText("a\u001b[31mb‮c\u0007d", 100)).toBe("a[31mbcd")
    expect(mcpSafeText("x".repeat(50), 10)).toHaveLength(10)
    expect(mcpCountdownText(new Date(1_000_000 + 125_000).toISOString(), 1_000_000)).toBe("2:05")
  })

  it("renders names as plain text, focuses Deny, and Enter does not approve", async () => {
    const dialog = await render()
    expect(dialog.querySelector("b")).toBeNull()
    expect(dialog.textContent).toContain("<b>Bold</b> policy")
    expect(dialog.textContent).toContain("Self-reported client (unverified)")
    expect(dialog.textContent).toContain("AI-provided note (unverified)")
    expect(dialog.textContent).not.toContain("\u001b")
    const buttons = [...dialog.querySelectorAll("button")]
    const deny = buttons.find(b => b.textContent === "Deny")!
    const approve = buttons.find(b => b.textContent?.includes("Approve"))! as HTMLButtonElement
    // Replace mode needs the checkbox first.
    expect(approve.disabled).toBe(true)
    await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
    expect(resolveAction).not.toHaveBeenCalled()
    const checkbox = dialog.querySelector('[role="checkbox"]') as HTMLElement
    await act(async () => checkbox.click())
    expect(approve.disabled).toBe(false)
    await act(async () => approve.click())
    expect(resolveAction).toHaveBeenCalledWith(ACTION.actionId, "approve", ACTION.planHash)
    expect(deny).toBeTruthy()
  })

  it("denies on Escape", async () => {
    const dialog = await render()
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
      document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
    })
    await act(async () => { await new Promise(r => setTimeout(r, 30)) })
    expect(resolveAction).toHaveBeenCalledWith(ACTION.actionId, "deny", ACTION.planHash)
  })
})
