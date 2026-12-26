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
  const calls: Record<string, unknown>[] = []
  vi.stubGlobal("fetch", async (_path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    calls.push(body)
    if (body.action === "plan") return Response.json({ deployment: { id: String(calls.length) } })
    if (body.action === "preview") return Response.json({ changeSet: { operations: [], blockers: [], contentHash: "content", targetFingerprint: body.id } })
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
    expect(calls[2]?.createFindingKeys).toEqual(["second", "first"])
    const confirm = [...document.querySelectorAll("button")].find(b => b.textContent === "Back up and apply")!
    await act(async () => { confirm.click(); confirm.click() })
    expect(calls.filter(call => call.action === "fix")).toMatchObject([{ id: "3", contentHash: "content", targetFingerprint: "3", confirm: true }])
  } finally {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})
