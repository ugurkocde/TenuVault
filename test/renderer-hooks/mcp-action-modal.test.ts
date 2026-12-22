import { TENUVAULT_CLIENT_ID } from "../../src/shared/tenant-connection"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const MISSING_SCOPE = "DeviceManagementConfiguration.ReadWrite.All"
const { resolveAction, refreshActionGates, additionPreview, modalState, onPendingAction } = vi.hoisted(() => {
  const preview = {
    id: "preview-1", tenantId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    clientId: "cccccccc-cccc-cccc-cccc-cccccccccccc", displayName: "Lab app",
    declare: ["DeviceManagementConfiguration.ReadWrite.All"], consent: ["DeviceManagementConfiguration.ReadWrite.All"],
    declared: [], consented: [],
  }
  return {
    resolveAction: vi.fn(async () => undefined),
    onPendingAction: vi.fn((_fn: (value: unknown[]) => void) => () => undefined),
    refreshActionGates: vi.fn(async () => [] as unknown[]),
    additionPreview: preview,
    modalState: { appId: "", refresh: vi.fn(), missingScopes: [] as string[] },
  }
})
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
      pendingActions: async () => [{ ...ACTION, missingScopes: modalState.missingScopes }],
      resolveAction,
      refreshActionGates,
      onPendingAction,
    },
    auth: { refreshRestoreAccess: modalState.refresh },
    services: {
      cancelAddition: async () => undefined,
      onAdditionWaiting: () => () => undefined,
      previewAddition: async () => additionPreview,
      confirmAddition: async () => ({
        state: "complete", preview: additionPreview,
        declared: [MISSING_SCOPE], consented: [MISSING_SCOPE],
        missingDeclarations: [], missingConsent: [], message: "Permissions added.",
      }),
      recheckAddition: async () => ({
        state: "complete", preview: additionPreview,
        declared: [MISSING_SCOPE], consented: [MISSING_SCOPE],
        missingDeclarations: [], missingConsent: [], message: "Permissions added.",
      }),
    },
  },
}))
vi.mock("../../src/renderer/lib/license", async (original) => ({
  ...(await original<typeof import("../../src/renderer/lib/license")>()),
  useLicense: () => ({ status: null, signedInTenantIds: undefined, error: null, refresh: async () => undefined }),
}))
vi.mock("~/contexts/TenantContext", () => ({
  useTenants: () => [{ name: "Lab Tenant", credentials: { tenantId: ACTION.tenantId, appId: modalState.appId || "cccccccc-cccc-cccc-cccc-cccccccccccc" } }],
}))

import { McpActionHost, mcpCountdownText, reviewMcpAction } from "../../src/renderer/components/McpActionHost"
import { mcpSafeText } from "../../src/shared/mcp-text"
import { plainText } from "../../src/main/mcp/activity"

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.replaceChildren()
  modalState.appId = ""
  resolveAction.mockClear()
  onPendingAction.mockClear()
  refreshActionGates.mockClear()
  modalState.missingScopes = []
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
    expect(mcpSafeText("a\u001b[31mb‮c\u0007d", 100)).toBe("abcd")
    expect(mcpSafeText("a\u001b[?25lb\u001b[1;31mc", 100)).toBe("abc")
    expect(mcpSafeText("a\u001b]8;;https://example.test\u0007link\u001b]8;;\u0007b", 100)).toBe("alinkb")
    expect(mcpSafeText("a\u001b]0;title\u001b\\b", 100)).toBe("ab")
    expect(plainText("a\u001b[31mb\u001b]8;;https://example.test\u0007link\u001b]8;;\u0007c\u0007", 100)).toBe("ablinkc")
    expect(mcpSafeText("x".repeat(50), 10)).toHaveLength(10)
    expect(mcpCountdownText(new Date(1_000_000 + 125_000).toISOString(), 1_000_000)).toBe("2:05")
  })

  it("renders names as plain text, focuses Deny, and Enter does not approve", async () => {
    const dialog = await render()
    expect(dialog.querySelector("b")).toBeNull()
    expect(dialog.textContent).toContain("<b>Bold</b> policy")
    expect(dialog.textContent).toContain("Self-reported client (unverified)")
    expect(dialog.textContent).toContain("AI-provided note (unverified)")
    expect(dialog.textContent).toContain("11111111")
    expect(dialog.textContent).toContain("Never let an assistant approve for you")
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

  it("disables repeated refreshes and explains a pending consent", async () => {
    modalState.appId = TENUVAULT_CLIENT_ID
    modalState.missingScopes = [MISSING_SCOPE]
    let finish!: () => void
    modalState.refresh.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
    refreshActionGates.mockResolvedValue([{ ...ACTION, missingScopes: [MISSING_SCOPE] }])
    const dialog = await render()
    const button = [...dialog.querySelectorAll("button")].find(b => b.textContent === "Refresh restore access")!
    await act(async () => button.click())
    expect(button.disabled).toBe(true)
    await act(async () => finish())
    expect(dialog.textContent).toContain("wait a minute")
    expect(button.disabled).toBe(false)
  })

  it("refreshes first-party restore consent without editing a registration", async () => {
    modalState.appId = TENUVAULT_CLIENT_ID
    modalState.missingScopes = [MISSING_SCOPE]
    refreshActionGates.mockResolvedValue([{ ...ACTION, missingScopes: [] }])
    const dialog = await render()
    expect(dialog.textContent).not.toContain("Add in the app")
    await act(async () => [...dialog.querySelectorAll("button")].find(b => b.textContent === "Refresh restore access")!.click())
    expect(modalState.refresh).toHaveBeenCalledWith(ACTION.tenantId)
    expect(refreshActionGates).toHaveBeenCalledWith(ACTION.actionId)
    expect(dialog.textContent).not.toContain("Missing Microsoft Graph permissions")
  })

  it("re-checks scopes in main after AddPermissions and re-enables Approve", async () => {
    modalState.missingScopes = [MISSING_SCOPE]
    refreshActionGates.mockImplementation(async () => [{ ...ACTION, missingScopes: [] }])
    const dialog = await render()
    const approveButton = () => [...dialog.querySelectorAll("button")]
      .find(b => b.textContent?.includes("Approve"))! as HTMLButtonElement
    const buttonByText = (text: string) => [...document.querySelectorAll("button")]
      .find(b => b.textContent?.trim() === text) as HTMLButtonElement | undefined
    expect(dialog.textContent).toContain("Missing Microsoft Graph permissions")
    expect(approveButton().disabled).toBe(true)
    // The replace checkbox alone does not unblock while scopes are missing.
    await act(async () => (dialog.querySelector('[role="checkbox"]') as HTMLElement).click())
    expect(approveButton().disabled).toBe(true)
    await act(async () => buttonByText("Add in the app")!.click())
    await act(async () => { await new Promise(r => setTimeout(r, 30)) })
    await act(async () => buttonByText("Sign in to preview")!.click())
    await act(async () => { await new Promise(r => setTimeout(r, 30)) })
    await act(async () => buttonByText("Add approved permissions")!.click())
    await act(async () => { await new Promise(r => setTimeout(r, 50)) })
    expect(refreshActionGates).toHaveBeenCalledWith(ACTION.actionId)
    expect(approveButton().disabled).toBe(false)
    await act(async () => approveButton().click())
    expect(resolveAction).toHaveBeenCalledWith(ACTION.actionId, "approve", ACTION.planHash)
  })

  it("defers and reopens a waiting request without carrying over the replace confirmation", async () => {
    const dialog = await render()
    const checkbox = dialog.querySelector<HTMLElement>('[role="checkbox"]')!
    await act(async () => checkbox.click())
    const later = [...dialog.querySelectorAll("button")].find(b => b.textContent === "Review later in Local MCP")!
    await act(async () => later.click())
    expect(document.querySelector('[data-testid="mcp-action-modal"]')).toBeNull()
    await act(async () => reviewMcpAction(ACTION.actionId))
    expect(document.querySelector('[role="checkbox"]')?.getAttribute("aria-checked")).toBe("false")
    expect(resolveAction).not.toHaveBeenCalled()
    const update = onPendingAction.mock.calls[0]![0]
    await act(async () => update([{ ...ACTION, status: "executing" }]))
    expect(document.querySelector('[data-testid="mcp-action-modal"]')).toBeNull()
  })

  it("distinguishes an explicit empty backup exclusion list from the saved scope", async () => {
    await render()
    const update = onPendingAction.mock.calls[0]![0]
    const backup = { ...ACTION, kind: "backup", actionId: "backup", items: [], mode: undefined }
    await act(async () => update([backup]))
    expect(document.body.textContent).toContain("tenant’s saved scope")
    await act(async () => update([{ ...backup, actionId: "all", excludedFolders: [] }]))
    expect(document.body.textContent).toContain("no folders excluded")
    expect(resolveAction).not.toHaveBeenCalled()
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
