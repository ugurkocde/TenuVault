import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { McpActivityView, McpPendingActionView, McpScreenState, McpSettingsPatch } from "../../src/shared/ipc"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { mcp, openExternal, plan, toast, review, unsubscribe } = vi.hoisted(() => {
  const unsubscribe = vi.fn()
  return {
    mcp: {
      getScreenState: vi.fn(), setSettings: vi.fn(), status: vi.fn(), selfTest: vi.fn(),
      installClient: vi.fn(), uninstallClient: vi.fn(), exportMcpb: vi.fn(), repairClients: vi.fn(),
      copyAdvancedHttpToken: vi.fn(), rotateAdvancedHttpToken: vi.fn(),
      onActivity: vi.fn((_fn: (value: McpActivityView) => void) => unsubscribe),
      onPendingAction: vi.fn((_fn: (value: McpPendingActionView[]) => void) => unsubscribe),
      onStatusChanged: vi.fn(() => unsubscribe),
    },
    openExternal: vi.fn(async () => undefined), plan: { current: "pro", accounts: new Set<string>() }, toast: vi.fn(), review: vi.fn(), unsubscribe,
  }
})
vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: { mcp, app: { openExternal } } }))
vi.mock("../../src/renderer/lib/license", () => ({
  tenantLicense: () => undefined,
  useLicense: () => ({ status: { plan: plan.current, tenants: [] }, signedInTenantIds: plan.accounts }),
}))
vi.mock("../../src/renderer/lib/toast", () => ({ toast }))
vi.mock("../../src/renderer/components/PlanGate", () => ({ LockedPreview: ({ feature }: { feature: string }) => `Upgrade for ${feature}` }))
vi.mock("../../src/renderer/components/McpActionHost", () => ({ reviewMcpAction: review }))
vi.mock("~/contexts/TenantContext", () => ({ useTenants: () => [{ credentials: { tenantId: "tenant-1" }, name: "Example tenant" }] }))

import McpPage from "../../src/renderer/pages/McpPage"

let state: McpScreenState, root: Root
function start() { Object.assign(state.settings, { enabled: true, allowedTenantIds: ["tenant-1"], serverRunning: true, serverPort: 47621 }) }
const button = (label: string) => {
  const found = [...document.querySelectorAll("button")].find(b => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label)
  if (!found) throw new Error(`Missing button ${label}`)
  return found
}
const click = async (label: string) => { await act(async () => button(label).click()) }
const render = async () => { await act(async () => root.render(createElement(MemoryRouter, null, createElement(McpPage)))) }
const setPort = async (value: string) => {
  const field = document.querySelector<HTMLInputElement>('input[type="number"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value)
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  root = createRoot(document.body.appendChild(document.createElement("div")))
  plan.current = "pro"
  plan.accounts.clear()
  state = {
    eligibleTenantIds: ["tenant-1"],
    settings: {
      allowedTenantIds: [], disabledByPolicy: false,
      enabled: false, mode: "read-only", autoAllowStartBackup: false, autoLaunch: false, advancedHttpEnabled: false,
      advancedHttpPort: 47621, hasAdvancedHttpToken: false, entitled: true, serverRunning: false, serverPort: null,
      httpEndpoint: null, pendingCount: 0, serverName: "tenuvault", bridgePath: "/app/tenuvault-mcp",
      translocationBlocked: false, translocationMessage: null,
    },
    clients: [{
      id: "claude-desktop", label: "Claude Desktop", status: "detected", availableOnPlatform: true,
      configPath: "/home/test/claude_desktop_config.json", installedCommand: null, configParseError: false, clientRunning: false,
      canInstall: true, canUninstall: false, detail: "", copySnippet: "stdio entry", copyCommand: null,
    }],
    repairNeeded: [], activity: [], pendingActions: [], otherSnippets: { stdio: "stdio entry", http: null },
  }
  mcp.getScreenState.mockImplementation(async () => structuredClone(state))
  mcp.status.mockImplementation(async () => state.settings)
  mcp.setSettings.mockImplementation(async (patch: McpSettingsPatch) => {
    Object.assign(state.settings, patch)
    if (patch.enabled !== undefined) state.settings.serverRunning = patch.enabled
    if (patch.advancedHttpEnabled !== undefined) {
      state.settings.hasAdvancedHttpToken = patch.advancedHttpEnabled
      state.otherSnippets.http = patch.advancedHttpEnabled ? "Authorization: Bearer <token>" : null
    }
    return structuredClone(state)
  })
  mcp.selfTest.mockResolvedValue({ ok: true, latencyMs: 8 })
  mcp.installClient.mockResolvedValue({ ok: true, message: "Restart Claude" })
  mcp.uninstallClient.mockResolvedValue({ ok: true, message: "Uninstalled" })
  mcp.exportMcpb.mockResolvedValue({ saved: true })
  mcp.repairClients.mockResolvedValue([{ ok: true }])
  mcp.copyAdvancedHttpToken.mockResolvedValue(true)
  mcp.rotateAdvancedHttpToken.mockImplementation(async () => structuredClone(state))
})

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
})

describe("MCP workspace", () => {
  it("shows a Community preview without scanning clients and allows a previous listener to be disabled", async () => {
    plan.current = "community"
    start()
    await render()
    expect(document.body.textContent).toContain("Upgrade for mcpServer")
    expect(mcp.getScreenState).not.toHaveBeenCalled()
    await click("Turn off Local MCP")
    expect(mcp.setSettings).toHaveBeenCalledWith({ enabled: false })
    await click("Setup guide")
    expect(openExternal).toHaveBeenCalledWith("https://docs.tenuvault.com/mcp/")
  })

  it("refreshes eligibility when sign-in changes without a machine plan change", async () => {
    state.settings.entitled = false
    await render()
    expect(button("Enable local MCP server").disabled).toBe(true)
    state.settings.entitled = true
    plan.accounts.add("tenant-1")
    await render()
    expect(button("Enable local MCP server").disabled).toBe(false)
    expect(mcp.getScreenState).toHaveBeenCalledTimes(2)
  })

  it("installs while off only after confirmation, always enabling read-only first", async () => {
    await render()
    expect(button("Enable local MCP server").getAttribute("aria-checked")).toBe("false")
    expect(document.body.textContent).toContain("outside your Microsoft tenant to its AI provider")
    await click("Install Claude Desktop")
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Local MCP cannot click")
    expect(mcp.setSettings).not.toHaveBeenCalled()
    await click("Cancel")
    expect(mcp.installClient).not.toHaveBeenCalled()
    await click("Install Claude Desktop")
    await click("Turn on and install")
    expect(mcp.setSettings).toHaveBeenCalledWith({ enabled: true, allowedTenantIds: ["tenant-1"], mode: "read-only" })
    expect(mcp.installClient).toHaveBeenCalledWith("claude-desktop")
    expect(mcp.setSettings.mock.invocationCallOrder[0]).toBeLessThan(mcp.installClient.mock.invocationCallOrder[0]!)
    await click("Test local server")
    expect(document.body.textContent).toContain("Local server responded in 8 ms")
    await click("Export .mcpb")
    expect(mcp.exportMcpb).toHaveBeenCalledOnce()
  })

  it("separates guarded mode, automatic backups and background launch", async () => {
    start()
    await render()
    expect(document.querySelectorAll('[role="checkbox"]')).toHaveLength(1)
    await act(async () => document.querySelector<HTMLInputElement>('input[value="guarded-actions"]')!.click())
    expect(mcp.setSettings).toHaveBeenCalledWith({ mode: "guarded-actions" })
    const check = (n: number) => act(async () => document.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[n]!.click())
    await check(0)
    await click("Cancel")
    expect(mcp.setSettings).toHaveBeenCalledTimes(1)
    await check(0)
    await click("Allow backups")
    expect(mcp.setSettings).toHaveBeenCalledWith({ autoAllowStartBackup: true })
    await check(1)
    expect(mcp.setSettings).toHaveBeenCalledWith({ autoLaunch: true })
  })

  it("renders a bounded live feed as text, replaces duplicate IDs and links waiting requests", async () => {
    start()
    await render()
    const emit = mcp.onActivity.mock.calls[0]![0]
    const pending = mcp.onPendingAction.mock.calls[0]![0]
    const entry = {
      id: "0", tool: "start_backup", tenantId: "tenant-1", timestamp: new Date().toISOString(),
      clientName: "<b>Cli\u202eent</b>", status: "pending_approval", summary: "Client call",
    }
    await act(async () => {
      for (let i = 0; i <= 100; i++) emit({ ...entry, id: String(i) })
      emit({ ...entry, id: "100", status: "completed" })
      pending(["pending_approval", "executing"].map(status => ({
        status, kind: "backup", actionId: status, clientName: "Client", tenantName: "Tenant", tenantId: "tenant-1",
        items: [], missingScopes: [], disclaimerRequired: false, createdAt: entry.timestamp, expiresAt: entry.timestamp,
      })))
    })
    expect(document.querySelectorAll("tbody tr")).toHaveLength(6)
    expect(document.querySelector("tbody tr")?.textContent).toContain("completed")
    expect(document.querySelector("tbody tr")?.textContent).toContain("<b>Client</b>")
    expect(document.querySelector("tbody tr")?.textContent).toContain("Example tenant")
    expect(document.querySelector("tbody b")).toBeNull()
    await click("Show all 100")
    expect(document.querySelectorAll("tbody tr")).toHaveLength(100)
    expect(document.body.textContent).toContain("Pending approvals (1)")
    await click("Review")
    expect(review).toHaveBeenCalledWith("pending_approval")
    await click("Enable local MCP server")
    await click("Keep settings")
    expect(mcp.setSettings).not.toHaveBeenCalled()
    await act(async () => root.render(null))
    expect(unsubscribe).toHaveBeenCalledTimes(3)
  })

  it("keeps HTTP collapsed, validates ports and explicitly confirms token rotation and revocation", async () => {
    start()
    await render()
    const advanced = [...document.querySelectorAll("details")].find(node => node.textContent?.includes("Direct local HTTP"))!
    expect(advanced.open).toBe(false)
    advanced.open = true
    await click("Direct local HTTP access")
    expect(mcp.setSettings).toHaveBeenCalledWith({ advancedHttpEnabled: true })
    expect(advanced.textContent).toContain("Bearer <token>")
    await setPort("999")
    expect(button("Apply port").disabled).toBe(true)
    await setPort("65536")
    expect(button("Apply port").disabled).toBe(true)
    await setPort("49001")
    await click("Apply port")
    expect(mcp.setSettings).toHaveBeenCalledWith({ advancedHttpPort: 49001 })
    expect(advanced.open).toBe(true)
    await click("Copy token")
    expect(mcp.copyAdvancedHttpToken).toHaveBeenCalledOnce()
    await click("Rotate token")
    expect(mcp.rotateAdvancedHttpToken).not.toHaveBeenCalled()
    const rotate = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(btn => btn.textContent === "Rotate token")!
    await act(async () => rotate.click())
    expect(mcp.rotateAdvancedHttpToken).toHaveBeenCalledOnce()
    await click("Direct local HTTP access")
    await click("Turn off HTTP")
    expect(mcp.setSettings).toHaveBeenCalledWith({ advancedHttpEnabled: false })
  })

  it("offers repair, manual setup and an explicit uninstall while hiding unavailable platforms", async () => {
    start()
    const card = state.clients[0]!
    Object.assign(card, { status: "needs_repair", canUninstall: true })
    state.repairNeeded = [card.id]
    state.clients.push(
      { ...card, id: "codex", label: "Codex", status: "detected", configParseError: true, configPath: "test/config.toml", canInstall: false, canUninstall: false },
      { ...card, id: "windows-odr", label: "ODR", availableOnPlatform: false, experimental: true },
    )
    await render()
    expect(document.body.textContent).not.toContain("Experimental")
    expect(document.body.textContent).toContain("test/config.toml")
    expect(button("Install Codex").disabled).toBe(true)
    await click("Repair client paths")
    expect(mcp.repairClients).toHaveBeenCalledOnce()
    await click("Uninstall Claude Desktop")
    expect(mcp.uninstallClient).not.toHaveBeenCalled()
    await click("Uninstall")
    expect(mcp.uninstallClient).toHaveBeenCalledWith("claude-desktop")
  })

  it("recovers a failed state load, reports a failed self-test and keeps retry available", async () => {
    start()
    mcp.getScreenState.mockRejectedValueOnce(new Error("Cannot read settings"))
    mcp.selfTest.mockResolvedValueOnce({ ok: false, error: "Bridge unavailable" })
    await render()
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Cannot read settings")
    await click("Try again")
    await click("Test local server")
    expect(document.body.textContent).toContain("Bridge unavailable")
    expect(button("Test local server").disabled).toBe(false)
  })
})

describe("Local MCP privacy and onboarding", () => {
  it("explains external processing before enabling and requires an explicit choice on multi-tenant machines", async () => {
    state.eligibleTenantIds.push("tenant-2")
    await render()
    expect(document.querySelector("h1")!.textContent).toBe("Local MCP")
    expect(button("Enable local MCP server").disabled).toBe(false)
    expect(button("Install Claude Desktop").disabled).toBe(true)
    await click("Enable local MCP server")
    expect(mcp.setSettings).not.toHaveBeenCalled()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Select at least one tenant to turn on Local MCP")
    expect(document.activeElement?.getAttribute("role")).toBe("checkbox")
    await act(async () => document.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click())
    expect(document.body.textContent).not.toContain("Select at least one tenant to turn on Local MCP")
    await click("Enable local MCP server")
    const disclosure = document.querySelector('[role="dialog"]')!.textContent
    expect(disclosure).toContain("outside your Microsoft tenant")
    expect(disclosure).toContain("even in read-only mode")
    expect(disclosure).toContain("your local user account")
    expect(disclosure).toContain("tenant-1")
    expect(disclosure).not.toContain("tenant-2")
    await click("Cancel")
    expect(mcp.setSettings).not.toHaveBeenCalled()
    await click("Enable local MCP server")
    await click("Turn on Local MCP")
    expect(mcp.setSettings).toHaveBeenCalledWith({ enabled: true, mode: "read-only", allowedTenantIds: ["tenant-1"] })
    expect(document.body.textContent).not.toContain("tenant-2")
    await click("Install Claude Desktop")
    expect(mcp.installClient).not.toHaveBeenCalled()
    await click("Cancel")
  })

  it("rolls back an automatic start on installation failure and leaves a previously running server alone", async () => {
    mcp.installClient.mockResolvedValue({ ok: false, message: "Client config unavailable" })
    await render()
    await click("Install Claude Desktop")
    await click("Turn on and install")
    expect(mcp.setSettings).toHaveBeenLastCalledWith({ enabled: false })
    expect(document.querySelector('[role="alert"]')!.textContent).toContain("Client config unavailable")
    await click("Enable local MCP server")
    await click("Turn on Local MCP")
    mcp.setSettings.mockClear()
    await click("Install Claude Desktop")
    await click("Install")
    expect(mcp.setSettings).not.toHaveBeenCalled()
    expect(button("Enable local MCP server").getAttribute("aria-checked")).toBe("true")
  })

  it("keeps unavailable clients under manual setup and copies only generic prompt text", async () => {
    start()
    state.clients.unshift({ ...state.clients[0]!, id: "copilot-cli", label: "GitHub Copilot", status: "not_detected", canInstall: false })
    const writeText = vi.fn(async (_value: string) => {})
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    try {
      await render()
      expect(button("Install GitHub Copilot").closest("details")?.open).toBe(false)
      expect(button("Install Claude Desktop").closest("details")).toBeNull()
      const copies = [...document.querySelectorAll<HTMLButtonElement>('button[aria-label^="Copy prompt"]')]
      expect(copies).toHaveLength(3)
      for (const item of copies) await act(async () => item.click())
      for (const [value] of writeText.mock.calls) {
        expect(value).toContain("Use only TenuVault Local MCP")
        expect(value).toContain("No computer control, terminal, files, logs or changes")
        expect(value).not.toMatch(/Example tenant|tenant-1|tenuvault-mcp/)
      }
      expect(writeText.mock.calls[0]?.[0]).toContain("get_backup_health")
      expect(mcp.selfTest).not.toHaveBeenCalled()
      expect(mcp.installClient).not.toHaveBeenCalled()
    } finally { Reflect.deleteProperty(navigator, "clipboard") }
  })

  it("hides connection controls when Local MCP is disabled by the organization", async () => {
    state.settings.disabledByPolicy = true
    await render()
    expect(document.body.textContent).toContain("organization has disabled Local MCP")
    expect(document.querySelector('[role="switch"]')).toBeNull()
    expect(document.body.textContent).not.toContain("Install")
  })
})
