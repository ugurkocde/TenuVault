import { frameworkFeature } from "../frameworks/catalog";
import { allows, PlanRequired, type Plan } from "../plans";
import {
  assessCompliance,
  complianceFrameworks,
  COMPLIANCE_RULESET_VERSION,
  type ComplianceExportData,
} from "./engine";
import { REGULATORY_CAPABILITIES } from "./capabilities";
import { COMPLIANCE_DETECTOR_VERSION } from "./detector-version";
import type { AssessmentScope, ComplianceCapability, FrameworkDefinition } from "./types";

export function canonicalJson(value: unknown): string {
  const normalize = (item: any): any => {
    if (item instanceof Map) return normalize(Object.fromEntries(item));
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === "object")
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .filter((key) => item[key] !== undefined)
          .map((key) => [key, normalize(item[key])]),
      );
    return item;
  };
  return JSON.stringify(normalize(value));
}

async function sha256(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(value));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** Hash only this framework and the capability definitions it actually maps. Scope is a separate identity. */
export function frameworkRulesetSha256(
  framework: FrameworkDefinition,
  capabilities: readonly ComplianceCapability[] = REGULATORY_CAPABILITIES,
  detectorVersion = COMPLIANCE_DETECTOR_VERSION,
): Promise<string> {
  const ids = new Set(Object.entries(framework.mappings).filter(([, controls]) => controls.length).map(([id]) => id));
  // Source verification metadata (URL, verified date) does not change what is scored, so it stays out of the hash.
  const { source: _source, ...scoring } = framework;
  return sha256({
    version: COMPLIANCE_RULESET_VERSION,
    detectorVersion,
    framework: { ...scoring, mappings: Object.fromEntries(Object.entries(framework.mappings).filter(([id]) => ids.has(id))) },
    capabilities: capabilities.filter((capability) => ids.has(capability.id)),
  });
}

export async function createEvidenceManifest(
  data: ComplianceExportData,
  scope: AssessmentScope = data.assessmentScope ?? {},
  frameworkId = "nist-800-53-r5",
  plan: Plan = "community",
) {
  const feature = frameworkFeature(frameworkId);
  if (feature && !allows(plan, feature)) throw new PlanRequired(feature);
  const framework = complianceFrameworks(scope, feature === "regulatoryAssessments").find((definition) => definition.id === frameworkId);
  if (!framework) throw new Error("Native framework definition unavailable.");
  const assessment = assessCompliance(data, scope, feature ? framework : undefined);
  // Branding and report generation time do not alter the source snapshot fingerprint.
  const snapshot = { ...data };
  delete snapshot.branding;
  delete snapshot.assessmentScope;
  const [snapshotSha256, rulesetSha256] = await Promise.all([
    sha256(snapshot),
    frameworkRulesetSha256(framework),
  ]);
  return { schemaVersion: 1, snapshotSha256, rulesetSha256, assessment };
}
