import { describe, expect, it } from "vitest"
import { cisFlowSteps, cisStage, isKitPackReference, kitLevelForPolicy, packReferenceForPolicy, packSettingCount } from "../src/shared/frameworks/cis-flow"
import type { BaselinePolicy } from "../src/shared/frameworks/policies"
import type { KitPack } from "../src/shared/frameworks/cis-kit"

function policy(overrides: Partial<BaselinePolicy> = {}): BaselinePolicy {
  return { name: "Policy", platforms: "windows10", technologies: "mdm", description: "", settings: [], ...overrides }
}

describe("cisFlowSteps", () => {
  it.each(["assess", "understand", "remediate", "verify"] as const)("marks only %s as current", phase => {
    const steps = cisFlowSteps(phase)
    expect(steps.map(step => step.name)).toEqual(["assess", "understand", "remediate", "verify"])
    expect(steps.filter(step => step.state === "current").map(step => step.name)).toEqual([phase])
    const current = steps.findIndex(step => step.name === phase)
    expect(steps.slice(0, current).every(step => step.state === "complete")).toBe(true)
    expect(steps.slice(current + 1).every(step => step.state === "upcoming")).toBe(true)
  })
})

describe("cisStage", () => {
  it("shows setup before any run or assessment", () => {
    expect(cisStage({ hasRun: false, hasAssessment: false, setupRequested: false })).toBe("setup")
  })

  it("shows running while a first run or a run started from setup is active", () => {
    expect(cisStage({ hasRun: true, hasAssessment: false, setupRequested: false })).toBe("running")
    expect(cisStage({ hasRun: true, hasAssessment: false, setupRequested: true })).toBe("running")
    expect(cisStage({ hasRun: true, hasAssessment: true, setupRequested: true })).toBe("running")
  })

  it("keeps the shown results on screen while they are re-run", () => {
    expect(cisStage({ hasRun: true, hasAssessment: true, setupRequested: false })).toBe("results")
  })

  it("shows results when an assessment exists and setup was not requested", () => {
    expect(cisStage({ hasRun: false, hasAssessment: true, setupRequested: false })).toBe("results")
  })

  it("shows setup when the user asked for it, keeping the assessment", () => {
    expect(cisStage({ hasRun: false, hasAssessment: true, setupRequested: true })).toBe("setup")
  })

  it("returns to results once a run completes and clears the setup request", () => {
    expect(cisStage({ hasRun: false, hasAssessment: true, setupRequested: false })).toBe("results")
    expect(cisStage({ hasRun: false, hasAssessment: false, setupRequested: true })).toBe("setup")
  })

  it("returns a failed run to the stage it started from", () => {
    expect(cisStage({ hasRun: false, hasAssessment: true, setupRequested: true })).toBe("setup")
    expect(cisStage({ hasRun: false, hasAssessment: true, setupRequested: false })).toBe("results")
  })
})

describe("packSettingCount", () => {
  it("sums root settings across policies", () => {
    const pack = { policies: [policy({ settings: [{}, {}] as BaselinePolicy["settings"] }), policy({ settings: [{}] as BaselinePolicy["settings"] })] } as unknown as Pick<KitPack, "policies">
    expect(packSettingCount(pack)).toBe(3)
  })

  it("returns zero for an empty pack", () => {
    expect(packSettingCount({ policies: [] })).toBe(0)
  })
})

describe("kitLevelForPolicy", () => {
  it("reads Level 2 from provenance", () => {
    expect(kitLevelForPolicy(policy({ provenance: { level: "Level 2" } }))).toBe(2)
  })

  it("defaults to Level 1 without provenance", () => {
    expect(kitLevelForPolicy(policy())).toBe(1)
    expect(kitLevelForPolicy(undefined)).toBe(1)
  })

  it("does not read a stray 2 in a Level 1 label as Level 2", () => {
    expect(kitLevelForPolicy(policy({ provenance: { level: "Level 1 (v2)" } }))).toBe(1)
    expect(kitLevelForPolicy(policy({ provenance: { level: "Level 1" } }))).toBe(1)
    expect(kitLevelForPolicy(policy({ provenance: { level: "L2" } }))).toBe(2)
    expect(kitLevelForPolicy(policy({ provenance: { level: "2" } }))).toBe(2)
  })
})

describe("isKitPackReference", () => {
  it("matches a converted pack reference", () => {
    expect(isKitPackReference("bench 1.0.0 Level 1", ["bench 1.0.0 Level 1"], [])).toBe(true)
  })

  it("matches the provenance reference after a workspace reload", () => {
    const loaded = policy({ provenance: { benchmark: "bench", version: "1.0.0", level: "Level 2" } })
    expect(packReferenceForPolicy(loaded)).toBe("bench 1.0.0 Level 2")
    expect(isKitPackReference("bench 1.0.0 Level 2", [], [loaded])).toBe(true)
  })

  it("does not match a manual reference", () => {
    expect(isKitPackReference("approved baseline rev 3", ["bench 1.0.0 Level 1"], [policy()])).toBe(false)
    expect(isKitPackReference("", ["bench 1.0.0 Level 1"], [])).toBe(false)
  })
})
