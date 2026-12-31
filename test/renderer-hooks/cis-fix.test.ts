import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { FixDialog } from "../../src/renderer/features/cis-hub/FixDialog"

vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: {} }))
vi.mock("../../src/renderer/components/RestoreAccess", () => ({
  useRestoreAccess: () => ({ issuesFor: () => [], checking: false }), RestoreAccess: () => null,
}))
vi.mock("../../src/renderer/features/cis-remediation/CisRemediationHistory", () => ({ remediationTitle: () => "Example" }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it("reviews replacements by default and binds a single confirm to the new choice", async () => {
  let finish!: () => void
  const waitForFix = new Promise<void>(resolve => { finish = resolve })
  let applying = true
  const calls: Record<string, unknown>[] = []
  vi.stubGlobal("fetch", async (_path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    calls.push(body)
    if (body.action === "plan") return Response.json({ deployment: { id: String(calls.length) } })
    if (body.action === "preview") return Response.json({ changeSet: { operations: [], blockers: [], contentHash: "content", targetFingerprint: body.id } })
    if (body.action === "fix") await waitForFix
    if (body.action === "get" && applying) return Response.json({ changeSet: { status: "applying", preChange: { backupFolder: "backup" }, results: { example: { status: "pending" } } } })
    return Response.json({ changeSet: { status: "applied", results: {}, summary: "Done" } })
  })
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  const pause = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 240)) })
  try {
    const findings = [{ key: "first", status: "Different", settingId: "example", observed: [{ policyName: "Example policy" }] },
      { key: "second", status: "Missing", settingId: "another", observed: [] }]
    await act(async () => root.render(createElement(FixDialog, {
      tenant: { name: "Example", credentials: { tenantId: "sample" } } as never,
      assessment: { reference: "Example", runId: "test", findings } as never,
      findings: findings as never, names: { settings: {}, options: {} }, policies: [], onApplied: vi.fn(), onClose: vi.fn(),
    })))
    await pause()
    expect(calls[0]?.createFindingKeys).toEqual(["second"])
    const radios = document.querySelectorAll<HTMLInputElement>('input[type="radio"]')
    expect(radios[1]?.checked).toBe(true)
    expect(radios[3]?.disabled).toBe(true)
    await act(async () => radios[0]!.click())
    expect(document.body.textContent).toContain("Example policy")
    await pause()
    expect(calls[2]).toMatchObject({ action: "discard", id: "1" })
    expect(calls.filter(c => c.action === "plan")[1]?.createFindingKeys).toEqual(["second", "first"])
    const confirm = [...document.querySelectorAll("button")].find(b => b.textContent === "Back up and fix")!
    await act(async () => { confirm.click(); confirm.click() })
    expect(document.body.textContent).toContain("Backing up and checking tenant policies")
    expect(document.body.textContent).toContain("Large tenants can take longer.")
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 800)) })
    expect(document.body.textContent).toContain("Checking tenant policies for conflicting settings")
    applying = false
    await act(async () => finish())
    expect(calls.filter(call => call.action === "fix")).toMatchObject([{ id: "4", contentHash: "content", targetFingerprint: "4", confirm: true }])
  } finally {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})

it("requires a fresh choice of differing policies and discards a cleared selection", async () => {
  const calls: Record<string, unknown>[] = []
  vi.stubGlobal("fetch", async (_path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    calls.push(body)
    if (body.action === "plan") return Response.json({ deployment: { id: String(calls.length) } })
    return Response.json({ changeSet: { operations: [], blockers: [], contentHash: "content", targetFingerprint: body.id } })
  })
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  const pause = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 240)) })
  try {
    const findings = [{ key: "first", status: "Different", settingId: "example", recommended: "on", observed: [
      { policyId: "standard", policyName: "Standard", value: "on" },
      { policyId: "special", policyName: "Special audience", value: "off", targeting: { state: "review", targets: [{ kind: "group", groupId: "group-a" }] } },
      { policyId: "draft", policyName: "Draft", value: "off", targeting: { state: "unassigned", targets: [] } },
    ] }]
    await act(async () => root.render(createElement(FixDialog, {
      tenant: { name: "Example", credentials: { tenantId: "sample" } } as never,
      assessment: { reference: "Example", runId: "test", findings } as never, scopeNames: { "group-a": "Exception group" },
      findings: findings as never, names: { settings: {}, options: {} }, policies: [], onApplied: vi.fn(), onClose: vi.fn(),
    })))
    await pause()
    expect(calls).toEqual([])
    const candidates = document.querySelectorAll<HTMLInputElement>('fieldset input[type="checkbox"]')
    expect(candidates).toHaveLength(2)
    expect(candidates[0]!.closest("label")?.textContent).toContain("Exception group")
    expect(candidates[1]!.closest("label")?.textContent).toContain("Draft")
    await act(async () => candidates[1]!.click())
    await pause()
    expect(calls[0]).toMatchObject({ action: "plan", replaceTargets: { first: ["draft"] } })
    await act(async () => candidates[1]!.click())
    await pause()
    expect(calls.map(c => c.action)).toEqual(["plan", "preview", "discard"])
    const confirm = [...document.querySelectorAll("button")].find(b => b.textContent === "Back up and fix")
    expect(confirm?.disabled).toBe(true)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})

it.each(["changed", "stale", "cancel", "retain", "refresh", "lock", "backup", "402", "403", "428"])("keeps the correct review on %s", async mode => {
  const calls: string[] = []
  let plans = 0
  vi.stubGlobal("fetch", async (_path: string, init: RequestInit) => {
    const { action, id } = JSON.parse(String(init.body))
    calls.push(action + ":" + id)
    if (action === "plan") return Response.json({ deployment: { id: String(++plans) } })
    if (action === "preview") return Response.json({ changeSet: { operations: [], blockers: [], contentHash: "content", targetFingerprint: id } })
    if (action === "discard" && (mode === "stale" || mode === "403")) return Response.json({ error: "Already submitted" }, { status: 409 })
    if (mode === "403" && action === "get") return Response.json({ changeSet: { status: "approved", attempts: 0, results: {} } })
    if (mode === "backup" && action === "fix") return Response.json({ error: "Backup failed" }, { status: 500 })
    if (mode === "backup" && action === "get") return Response.json({ changeSet: { status: "approved", attempts: 1, results: {} } })
    if (action === "fix" && Number(mode)) return Response.json({ error: "Refused" }, { status: Number(mode) })
    if (action === "fix" && mode !== "refresh") return Response.json({ error: mode === "lock" ? "Another change is being applied to this tenant: Test. Try again when it finishes." : "Changed" }, { status: 409 })
    return Response.json({ changeSet: { status: mode === "refresh" ? "applied" : mode === "stale" ? "stale" : "in-review", attempts: mode === "stale" ? 1 : 0, results: {}, summary: "Done" } })
  })
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  const findings = [{ key: "first", status: "Missing", settingId: "example", observed: [] }]
  const props = { assessment: { reference: "Example", runId: "test", findings } as never, findings: findings as never, names: { settings: {}, options: {} }, policies: [], onApplied: vi.fn(), onClose: vi.fn() }
  const render = () => act(async () => root.render(createElement(FixDialog, { ...props, tenant: { name: "Example", credentials: { tenantId: "sample" } } as never })))
  const pause = async () => act(async () => { await new Promise(resolve => setTimeout(resolve, 240)) })
  const confirm = () => [...document.querySelectorAll("button")].find(b => b.textContent?.startsWith("Back up and"))
  try {
    await render()
    await pause()
    if (mode === "retain") await act(async () => [...document.querySelectorAll("button")].find(b => b.textContent === "Review step by step")!.click())
    else if (mode !== "cancel") await act(async () => confirm()!.click())
    if (mode === "refresh") await render()
    await pause()
    if (mode === "backup") expect(props.onApplied).not.toHaveBeenCalled()
    if (Number(mode)) {
      expect(document.body.textContent).toContain("Nothing was changed.")
      expect(props.onApplied).not.toHaveBeenCalled()
    }
    if (mode === "lock") {
      expect(document.body.textContent).toContain("Test")
      expect(confirm()?.disabled).toBe(false)
    }
    expect(plans).toBe(mode === "changed" || mode === "stale" || mode === "lock" ? 2 : 1)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
  if (mode === "retain") expect(calls).toContain("retain:1")
  const cleanup = calls.filter(call => call === "discard:1" || call === "reject:1")
  if (["refresh", "backup", "retain"].includes(mode)) expect(cleanup).toEqual([])
  else if (mode === "stale" || mode === "403") expect(cleanup).toEqual(["discard:1", "reject:1"])
  else expect(cleanup).toEqual(["discard:1"])
})
