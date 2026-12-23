import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { MemoryRouter } from "react-router-dom"
import { expect, it, vi } from "vitest"
import type { SyncTarget } from "../../src/renderer/features/sync/api"
import type { ReviewState } from "../../src/renderer/features/sync/model"
import { ReviewStep } from "../../src/renderer/features/sync/SyncSteps"

vi.mock("../../src/renderer/lib/bridge", () => ({ bridge: {} }))

const TARGET = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const POLICY = "11111111-1111-4111-8111-111111111111"

/** The review of one copy to one target. */
function review(folder: string) {
  const target = {
    targetTenantId: TARGET, error: null, skipped: [],
    promotion: { id: "pr", status: "in-review", items: [{ folder, sourceId: POLICY, sourceName: "Example", action: "create", blocked: false, findings: [] }] },
    changeSet: { id: "cs", operations: [{ key: "op-1", folder, source: { objectId: POLICY } }] },
  } as unknown as SyncTarget
  const preview = { sourceChanges: [], assignmentNames: {}, changeSet: { blockers: [], irreversible: [], operations: [{ key: "op-1", diff: [{ path: "scriptContent", change: "added", after: "[1-2] #!/bin/sh\n  echo hello" }], diffTruncated: false, blockers: [], warnings: [] }] } }
  const nothing = () => undefined
  return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(ReviewStep, {
    targets: [target], reviews: { [TARGET]: { preview, error: null } as unknown as ReviewState }, planning: false, planError: null, reading: { source: "Source", targets: 1 },
    tenantOf: () => undefined, backup: "none", onBackup: nothing, secrets: { needed: false, acknowledged: false }, ack: false, onAck: nothing, onBack: nothing, onApprove: nothing,
    mappingsDirty: false, busy: false, restoreAccessBlocked: false,
  })))
}

it("lets the admin read a script before approving its copy", () => {
  const html = review("ShellScripts")
  expect(html).toContain("Show what is written")
  // The line breaks and the indentation stay readable.
  expect(html).toMatch(/whitespace-pre-wrap[^>]*>: \[1-2\] #!\/bin\/sh\n {2}echo hello</)
  expect(review("ConfigurationPolicies")).not.toContain("Show what is written")
})
