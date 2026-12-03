import type { PolicyValidation, SettingDiff, ValidationRun } from "./types"

/** Export actual runs with their original source, timestamp and bounded comparison evidence. */
export function validationJson(runs: ValidationRun[], tenantId: string, tenantName: string, exportedAt: string): string {
  return JSON.stringify({
    schemaVersion: 1,
    kind: "oib-policy-validation",
    tenantId,
    tenantName,
    exportedAt,
    scope: "Selected deployed policies only. Saved evidence, not a fresh tenant assessment. Difference lists may be bounded; complete root counts are available on newer runs.",
    runs: runs.filter(run => run.tenantId.toLowerCase() === tenantId.toLowerCase()),
  }, null, 2)
}

export function validationDeviations(result: PolicyValidation): string[][] {
  if (result.status === "error") return [["Error", "", "", result.error ?? "", ""]]
  if (!result.result) return []
  const note = (diff: SettingDiff) => diff.accepted ? [diff.accepted.reason, diff.accepted.acceptedAt].filter(Boolean).join(" · ") : diff.changedSinceAcceptedAt ? `Changed since accepted on ${diff.changedSinceAcceptedAt.slice(0, 10)}` : ""
  return [
    ...result.result.mismatches.map(d => [d.accepted ? "Accepted" : "Value mismatch", `${d.label}${d.path ? ` (${d.path})` : ""}`, d.oibValue ?? "", d.tenantValue ?? "", note(d)]),
    ...result.result.oibOnly.map(d => [d.accepted ? "Accepted" : "Missing in tenant", d.label, d.oibValue ?? "(configured)", "(not set)", note(d)]),
    ...result.result.tenantOnly.map(d => [d.accepted ? "Accepted" : "Only in tenant", d.label, "(not set)", d.tenantValue ?? "(configured)", note(d)]),
  ]
}

