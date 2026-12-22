import { uiText } from "@desktop/lib/i18n"
/** Which of the mutually exclusive library states the Standards tab shows. */
export type StandardsViewState = "loading" | "error" | "empty" | "ready"

export function standardsViewState(input: { isLoading: boolean; hasError: boolean; standardsCount: number; adoptionsCount: number }): StandardsViewState {
  if (input.isLoading) return "loading"
  if (input.hasError) return "error"
  if (input.standardsCount === 0 && input.adoptionsCount === 0) return "empty"
  return "ready"
}

/**
 * The deviation of an adoption as the Standards tab shows it. Deviations are unknown, never
 * zero, when the count is missing or some policies could not be assessed: those policies may
 * deviate too.
 */
export function deviationLabel(state: { freshness: "fresh" | "stale" | "unknown"; deviations: number | null; unknownPolicies: number | null }): { text: string; tone: "success" | "warning" } {
  if (state.freshness === "unknown") return { text: uiText("standards.deviationNotAssessed"), tone: "warning" }
  if (state.freshness === "stale") return { text: uiText("standards.assessmentStale"), tone: "warning" }
  if (state.deviations === null) return { text: uiText("standards.deviationUnknown"), tone: "warning" }
  const count = uiText("standards.countDeviations", { count: state.deviations })
  if (state.unknownPolicies) return { text: state.deviations ? `${count}, ${uiText("standards.countPoliciesUnknown", { count: state.unknownPolicies })}` : uiText("standards.deviationUnknownForCountPolicies", { count: state.unknownPolicies }), tone: "warning" }
  return { text: count, tone: state.deviations ? "warning" : "success" }
}
