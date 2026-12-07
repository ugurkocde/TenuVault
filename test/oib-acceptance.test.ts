import { describe, expect, it } from "vitest"
import { annotateValidation, settingValueHash, tenantContentHash, versionAcceptance, type Customization } from "../src/main/oib/acceptance"
import { oibIdentity, sameOibIdentity } from "../src/shared/oib/identity"
import type { PolicyValidation } from "../src/shared/oib/types"
import { validationDeviations } from "../src/shared/oib/validation-export"
import { statusTone } from "../src/shared/oib/report"

const now = new Date("2026-03-01")
const identity = oibIdentity("windows", "Baseline - v3.4", "")
const accepted = {
  ...identity, source: "oib", id: "record", status: "active", settingKey: "setting",
  valueHash: settingValueHash(false), createdAt: "2026-02-01", reason: "Intentional", owner: "",
} as Customization

function policy(value: boolean): PolicyValidation {
  return {
    identity, source: "policy.json", name: "Baseline", folder: "CompliancePolicies", status: "drifted",
    tenantPolicyId: "policy", tenantPolicyName: "Baseline - v3.4",
    result: { totalOib: 1, totalTenant: 1, matched: 0, different: 1, compliant: false,
      mismatches: [{ settingDefinitionId: "setting", label: "Setting", tenantValueHash: settingValueHash(value) }], oibOnly: [], tenantOnly: [] },
  }
}

describe("OIB setting acceptance", () => {
  it("uses root value hashes and exports the accepted result", () => {
    const result = annotateValidation(policy(false), [accepted], now)
    expect(result).toMatchObject({ status: "accepted", acceptedCount: 1 })
    expect(result.result?.matched).toBe(0)
    expect(validationDeviations(result)[0]).toEqual(["Accepted", "Setting", "", "", "Intentional · 2026-02-01"])
    expect(statusTone("Accepted")).toBe("good")
  })

  it("restores drift when the setting changes", () => {
    const result = annotateValidation(policy(true), [accepted], now)
    expect(result.status).toBe("drifted")
    expect(result.result?.mismatches[0]?.changedSinceAcceptedAt).toBe(accepted.createdAt)
  })

  it("ignores expired and retired acceptance", () => {
    const result = annotateValidation(policy(false), [{ ...accepted, expiresAt: "2026-02-02" }, { ...accepted, status: "retired" }], now)
    expect(result).toMatchObject({ status: "drifted", acceptedCount: 0 })
  })

  it("prefers OIBID and falls back to platform and versionless name", () => {
    expect(sameOibIdentity({ ...identity, oibId: "x" }, { ...identity, policyBaseName: "renamed", oibId: "x" })).toBe(true)
    expect(sameOibIdentity({ ...identity, oibId: "x" }, { ...identity, oibId: "y" })).toBe(false)
    expect(sameOibIdentity({ ...identity, oibId: "x" }, oibIdentity("windows", "Baseline - v4.0", ""))).toBe(true)
    expect(sameOibIdentity(identity, { ...identity, platform: "macos" })).toBe(false)
  })
})

it("accepts only the recorded policy version and content", () => {
  const hash = tenantContentHash("CompliancePolicies", { passwordRequired: false, displayName: "Baseline - v3.4" })
  const record = { ...accepted, kind: "policy-version", tenantPolicyVersion: "3.4", tenantContentHash: hash } as Customization
  expect(versionAcceptance([record], identity, "3.4", hash, now)?.id).toBe(record.id)
  expect(versionAcceptance([record], identity, "3.5", hash, now)).toBeUndefined()
  expect(versionAcceptance([record], identity, "3.4", tenantContentHash("CompliancePolicies", { passwordRequired: true }), now)).toBeUndefined()
})
