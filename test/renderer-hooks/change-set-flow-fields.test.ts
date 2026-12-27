import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, describe, expect, it, vi } from "vitest"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("../../src/renderer/lib/toast", () => ({ toast: () => undefined }))
vi.mock("../../src/renderer/lib/plan-dialog", () => ({ showFeaturePlanError: () => false }))

vi.mock("@desktop/lib/bridge", () => ({ bridge: {} }))
import { ChangeSetFlow } from "../../src/renderer/features/shared/ChangeSetFlow"
import type { ChangeSet, ChangeSetActions } from "../../src/renderer/features/shared/change-set"

const changeSet = (status: string) => ({ id: "cs", title: "Promote Defender", status, kind: "change", contentHash: "h", ticket: null, sourceVersion: null, createdAt: "2026-11-09T10:00:00Z", operations: [], results: {}, review: null, preChange: null, lastError: null, history: [] }) as unknown as ChangeSet
const preview = { id: "cs", status: "in-review", contentHash: "h", targetFingerprint: "f", observedAt: "2026-11-09T10:00:00Z", operations: [], affectedObjects: [], blockers: [], irreversible: [], unsupportedRecovery: [], approval: { valid: false, reason: "Not approved yet." }, notice: "" }
const actions = { preview: async () => preview } as unknown as ChangeSetActions

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.replaceChildren()
})

async function render(props: Record<string, unknown>) {
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  act(() => root.render(createElement(MemoryRouter, null, createElement(ChangeSetFlow, { actions, tenantName: "Contoso", onChanged: () => undefined, ...props } as never))))
  const click = async (text: string) => {
    const target = [...document.body.querySelectorAll("button")].find((entry) => entry.textContent?.includes(text))!
    await act(async () => { target.click(); await new Promise((resolve) => setTimeout(resolve, 0)) })
  }
  return { container, click }
}

describe("ChangeSetFlow decision fields and apply wording", () => {
  it("keeps the reviewer and decision note by default, as Dev to Prod uses it", async () => {
    const { container, click } = await render({ changeSet: changeSet("in-review") })
    await click("Review against the live tenant")
    expect(container.textContent).toContain("Reviewer")
    expect(container.textContent).toContain("Decision note")
  })

  it("shows when a remediation runs before and after the write", async () => {
    const assignment = (interval: number) => ({ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: "g-1" }, runRemediationScript: true, runSchedule: { "@odata.type": "#microsoft.graph.deviceHealthScriptHourlySchedule", interval } })
    const operation = { key: "op-1", folder: "Remediations", action: "update", name: "Fix it", targetId: "t", source: null, setsAssignments: true, diff: [], diffTruncated: false }
    const live = { ...operation, blockers: [], warnings: [], assignments: { current: [assignment(24)], proposed: [assignment(1)], same: false } }
    const { container, click } = await render({ changeSet: { ...changeSet("in-review"), operations: [operation] }, actions: { preview: async () => ({ ...preview, operations: [live] }) } })
    await click("Review against the live tenant")
    if (!container.textContent!.includes("every 24 hours")) await click("Fix it")
    expect(container.textContent).toContain("every 24 hours")
    expect(container.textContent).toContain("every hour, runs the remediation script")
  })

  it.each(["PowerShellScripts", "ShellScripts", "FeatureUpdateProfiles"])("shows whom %s reaches before and after the write", async (folder) => {
    const pilot = { target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: "pilot-group" } }
    const everyone = { target: { "@odata.type": "#microsoft.graph.allDevicesAssignmentTarget" } }
    const show = async (kind: string, proposed: unknown[]) => {
      const operation = { key: "op-1", folder, action: "update", name: "Example", targetId: "t", source: null, setsAssignments: true, diff: [], diffTruncated: false }
      const live = { ...operation, blockers: [], warnings: [], assignments: { current: [pilot], proposed, same: false } }
      const { container, click } = await render({ changeSet: { ...changeSet("in-review"), kind, operations: [operation] }, actions: { preview: async () => ({ ...preview, operations: [live], assignmentNames: { "pilot-group": "Pilot group" } }) } })
      await click("Review against the live tenant")
      if (!container.textContent!.includes("Pilot group")) await click("Example")
      const text = container.textContent!
      act(() => roots.pop()!.unmount())
      container.remove()
      return text
    }
    for (const kind of ["change", "rollback"]) {
      const wider = await show(kind, [everyone])
      expect(wider).toContain("Pilot group")
      expect(wider).toContain("All devices")
      expect(wider).not.toContain("This removes all assignments of this object in this tenant.")
    }
    expect(await show("change", [])).toContain("This removes all assignments of this object in this tenant.")
  })

  it("lets the admin reject what cannot be approved, and a rollback that went stale", async () => {
    const reject = vi.fn(async () => undefined)
    const blocked = await render({ changeSet: { ...changeSet("in-review"), kind: "rollback" }, actions: { preview: async () => ({ ...preview, blockers: ["Changed in Intune."] }), reject } })
    await blocked.click("Review against the live tenant")
    expect(blocked.container.textContent).toContain("Changed in Intune.")
    expect(blocked.container.textContent).not.toContain("Approve this content")
    await blocked.click("Reject")
    expect(reject).toHaveBeenCalledTimes(1)
    act(() => roots.pop()!.unmount())
    const stale = await render({ changeSet: { ...changeSet("stale"), kind: "rollback" }, actions: { preview: async () => preview, reject } })
    expect(stale.container.textContent).toContain("Reject it, then create it again.")
    await stale.click("Reject")
    expect(reject).toHaveBeenCalledTimes(2)
    act(() => roots.pop()!.unmount())
    // Any other stale change set is finished.
    expect((await render({ changeSet: changeSet("stale"), actions: { preview: async () => preview, reject } })).container.textContent).not.toContain("Reject")
  })

  it("leaves both out with decisionFields false", async () => {
    const { container, click } = await render({ changeSet: changeSet("in-review"), decisionFields: false })
    await click("Review against the live tenant")
    expect(container.textContent).not.toMatch(/Reviewer|Decision note/)
    expect(container.textContent).toContain("Approve this content and target state")
  })

  it("keeps a later review free of confirmation after an apply preview fails", async () => {
    const failedThenReviewed = vi.fn().mockRejectedValueOnce(new Error("Cannot read preview")).mockResolvedValue(preview)
    const { click } = await render({ changeSet: changeSet("approved"), actions: { preview: failedThenReviewed } })
    await click("Apply to tenant")
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    await click("Review against the live tenant")
    expect(document.querySelector('[aria-label="Review"]')).toBeTruthy()
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    await click("Apply to tenant")
    expect(document.body.querySelector('[role="dialog"]')).toBeTruthy()
  })

  it("words the apply from the stored backup choice", async () => {
    const skipped = await render({ changeSet: changeSet("approved"), backupSkipped: true })
    await skipped.click("Apply to tenant")
    expect([...document.body.querySelectorAll("button")].map((entry) => entry.textContent)).toContain("Apply without a backup")
    act(() => roots.pop()!.unmount())
    document.body.replaceChildren()
    const backedUp = await render({ changeSet: changeSet("approved") })
    await backedUp.click("Apply to tenant")
    expect([...document.body.querySelectorAll("button")].map((entry) => entry.textContent)).toContain("Back up and apply")
  })
})

describe("ChangeSetFlow after approve and apply", () => {
  const operation = { key: "op-1", folder: "ConfigurationPolicies", name: "Defender", action: "update", targetId: "t", source: null, diff: [{ path: "settings", change: "changed" }], diffTruncated: false, setsAssignments: false }
  const withOperation = (status: string) => ({ ...changeSet(status), operations: [operation] }) as unknown as ChangeSet
  const live = (valid: boolean) => ({ ...preview, operations: [{ key: "op-1", diff: [{ path: "description", change: "added" }], diffTruncated: false, blockers: [], warnings: [] }], approval: { valid, reason: valid ? null : "Not approved." } })

  it("reads the review again after approving, so it no longer says Not approved (Dev to Prod, with decision fields)", async () => {
    let approved = false
    const calls: string[] = []
    const promotion = {
      preview: async () => { calls.push("preview"); return live(approved) },
      approve: async () => { calls.push("approve"); approved = true; return {} },
      reject: async () => ({}),
    } as unknown as ChangeSetActions
    const { container, click } = await render({ changeSet: withOperation("in-review"), actions: promotion })
    await click("Review against the live tenant")
    expect(container.textContent).toContain("Stored approval: Not approved.")
    await click("Approve this content and target state")
    expect(calls).toEqual(["preview", "approve", "preview"])
    expect(container.textContent).toContain("Stored approval: valid for this content and target state.")
    expect([...container.querySelectorAll("button")].some((entry) => entry.textContent?.includes("Approve this content and target state"))).toBe(false)
  })

  it("drops the review read before an apply, so the live difference is not shown under the written result", async () => {
    const actions = { preview: async () => live(true), apply: async () => ({}) } as unknown as ChangeSetActions
    const { container, click } = await render({ changeSet: withOperation("approved"), actions })
    await click("Apply to tenant")
    const dialog = document.body.querySelector('[role="dialog"]')!
    // The dialog is labelled by its title and says what the backup covers.
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toBe("Apply this change set")
    expect(dialog.textContent).toContain("A backup with this tenant's backup settings runs first and must hold every policy type this change writes.")
    expect(dialog.textContent).not.toContain("A full backup runs first")
    await click("Defender")
    expect(container.textContent).toContain("Difference against the live tenant now:")
    await act(async () => { dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click() })
    await click("Back up and apply")
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(container.textContent).not.toContain("Difference against the live tenant now:")
    expect(container.textContent).toContain("Difference recorded when the change set was created:")
  })
})

it("shows readable Undo values and requires acknowledgement of the exact changed delete", async () => {
  const rollbackCreate = vi.fn(async () => ({}))
  await render({
    changeSet: { ...changeSet("applied"), origin: { workflow: "cis-remediation" }, preChange: { objects: [], capturedAt: new Date().toISOString() } },
    actions: { ...actions, rollbackCreate }, settingNames: { settings: { synthetic: "Example timer" }, options: {} },
    initialRollback: { changeSetId: "cs", acknowledgement: "binding", assignmentNames: { group: "Example group" }, manual: [], operations: [
      { key: "a", name: "Example", action: "update", warnings: [], diff: [{ definitionId: "synthetic", path: "settings.synthetic.value", change: "changed", before: "12", after: "24" }] },
      { key: "b", name: "New", action: "delete", changedSinceCreate: true, warnings: [], currentAssignments: [{ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: "group" } }], diff: [] },
    ] },
  })
  expect(document.body.textContent).toContain("Example group")
  expect(document.body.textContent).toContain("After undo")
  expect(document.body.textContent).not.toContain("settings.synthetic.value")
  const button = [...document.querySelectorAll("button")].find(b => b.textContent === "Review undo")!
  expect(button.disabled).toBe(true)
  act(() => document.querySelector<HTMLInputElement>("input[type=checkbox]")!.click())
  await act(async () => button.click())
  expect(rollbackCreate).toHaveBeenCalledWith("binding")
})

it("states which part of Undo can proceed", async () => {
  await render({
    changeSet: { ...changeSet("applied"), origin: { workflow: "cis-remediation" }, preChange: { objects: [], capturedAt: new Date().toISOString() } },
    actions, initialRollback: { changeSetId: "cs", manual: [], operations: [
      { key: "a", name: "First", action: "update", warnings: [], diff: [], blocked: "Restore manually in Intune." },
      { key: "b", name: "Second", action: "delete", warnings: [], diff: [] },
    ] },
  })
  expect(document.body.textContent).toContain("Undo 1 of 2")
  expect(document.body.textContent).toContain("Restore manually in Intune.")
})

it("shows completed Undo items without offering another write", async () => {
  const { container } = await render({
    changeSet: { ...changeSet("applied"), origin: { workflow: "cis-remediation" }, preChange: { objects: [], capturedAt: new Date().toISOString() } },
    actions, initialRollback: { changeSetId: "cs", manual: [], operations: [], completed: ['"First" is already deleted.', '"Second" is already at the original value.'] },
  })
  expect(container.textContent).toContain("already deleted")
  expect(container.textContent).toContain("already at the original value")
  expect([...container.querySelectorAll("button")].find(b => b.textContent === "Nothing left to undo")?.disabled).toBe(true)
})
