import {
  essentialEightFramework,
  essentialEightLevel,
} from "./frameworks/essential-eight";
import type { DetailedExportData } from "./input";
import type { ConfigurationSettingInstance } from "./input";
import { summarizeAssignments } from "./assignments";
import { evaluatePolicyCheck } from "./policy-checks";
import { comparableValue, expectedValue } from "./check-results";
import { policyCheckObservation } from "./policy-check-observation";
import { canonicalOmaUri } from "./oma-uri";
import { COMPLIANCE_DETECTOR_VERSION } from "./detector-version";
import {
  buildCollectionCoverage,
  collectConfigurations,
  capabilityCollectionGaps,
} from "./coverage";
import { COMPLIANCE_CAPABILITIES, REGULATORY_CAPABILITIES } from "./capabilities";
import { BSI_IT_GRUNDSCHUTZ } from "./frameworks/bsi-it-grundschutz";
import { CYBER_ESSENTIALS } from "./frameworks/cyber-essentials";
import { DEF_STAN_05_138 } from "./frameworks/def-stan-05-138";
import { ISO_27001 } from "./frameworks/iso-27001";
import { NIST_800_53 } from "./frameworks/nist-800-53";
import { NIST_800_171 } from "./frameworks/nist-800-171";
import { NIST_800_171_R3 } from "./frameworks/nist-800-171-r3";
import { NIS2 } from "./frameworks/nis2";
import { DORA } from "./frameworks/dora";
import { NIST_CSF } from "./frameworks/nist-csf";
import { SOC_2 } from "./frameworks/soc2";
import type {
  AssessmentScope,
  CapabilityEvidence,
  CapabilityResult,
  CapabilityStatus,
  ComplianceAssessment,
  ComplianceCapability,
  ControlAssessment,
  ControlStatus,
  DetectionSignal,
  FrameworkAssessment,
  FrameworkDefinition,
  ValueExpectation,
  EvidenceKind,
  TechnicalCheck,
} from "./types";

export type ComplianceExportData = Omit<DetailedExportData, "groupNames"> & {
  groupNames?: Map<string, string> | Readonly<Record<string, string>>;
};

export const COMPLIANCE_DISCLAIMER =
  "This assessment reports technical evidence found in the Intune tenant configuration. It is not a compliance certification and does not replace an audit. Absence of evidence means no matching Intune policy was detected, not that a requirement is unmet through other means.";

export const COMPLIANCE_RULESET_VERSION = "2026.12.27-tenuvault.1";

const controlIdCollator = new Intl.Collator("en", {
  numeric: true,
  sensitivity: "base",
});

export function compareControlIds(left: string, right: string): number {
  return controlIdCollator.compare(left, right);
}

function satisfies(value: unknown, expectation: ValueExpectation): boolean {
  switch (expectation.kind) {
    case "equals":
      return value === expectation.value;
    case "oneOf":
      return expectation.values.some((candidate) => candidate === value);
    case "atLeast":
      return typeof value === "number" && (!expectation.integer || Number.isSafeInteger(value)) && value >= expectation.value;
    case "atMost":
      return typeof value === "number" && value <= expectation.value;
    case "nonEmptyString":
      return typeof value === "string" && value.trim().length > 0;
  }
}

const NOT_CONFIGURED_ENUMS = new Set(["notconfigured", "userdefined"]);

// Graph template enums use "notConfigured" or "userDefined" for "Not
// configured", unless the expected value is itself one of those defaults.
function isNotConfiguredEnum(
  value: unknown,
  expectation: ValueExpectation,
): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.toLowerCase();
  if (!NOT_CONFIGURED_ENUMS.has(normalized)) return false;
  const expected =
    expectation.kind === "equals"
      ? [expectation.value]
      : expectation.kind === "oneOf"
        ? expectation.values
        : [];
  return !expected.some(
    (candidate) =>
      typeof candidate === "string" && candidate.toLowerCase() === normalized,
  );
}

export function normalizeOdataType(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/^#/, "")
    .replace(/^microsoft\.graph\./, "")
    .toLowerCase();
}

function resolvePropertyPath(config: unknown, path: string): unknown {
  let current: unknown = config;
  for (const segment of path.split(".")) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

// Flattens a settings catalog policy into definitionId -> configured primitive
// values, walking choice/group children so nested settings are evaluated too.
export function collectCatalogValues(
  settings: unknown,
): Map<string, Array<string | number | boolean>> {
  const values = new Map<string, Array<string | number | boolean>>();

  const record = (definitionId: string | undefined, value: unknown) => {
    if (!definitionId) return;
    if (
      typeof value !== "string" &&
      typeof value !== "number" &&
      typeof value !== "boolean"
    ) {
      return;
    }
    const existing = values.get(definitionId);
    if (existing) existing.push(value);
    else values.set(definitionId, [value]);
  };

  const visit = (instance: ConfigurationSettingInstance | undefined) => {
    if (!instance || typeof instance !== "object") return;
    const definitionId = instance.settingDefinitionId;
    // Presence without a readable primitive is unknown, never a missing setting.
    if (definitionId && !values.has(definitionId)) values.set(definitionId, []);

    if (instance.simpleSettingValue) {
      record(definitionId, instance.simpleSettingValue.value);
    }
    for (const item of instance.simpleSettingCollectionValue ?? []) {
      record(definitionId, item.value);
    }
    if (instance.choiceSettingValue) {
      record(definitionId, instance.choiceSettingValue.value);
      instance.choiceSettingValue.children?.forEach(visit);
    }
    for (const choice of instance.choiceSettingCollectionValue ?? []) {
      record(definitionId, choice.value);
      choice.children?.forEach(visit);
    }
    instance.groupSettingValue?.children?.forEach(visit);
    for (const group of instance.groupSettingCollectionValue ?? []) {
      group.children?.forEach(visit);
    }
  };

  if (Array.isArray(settings)) {
    for (const setting of settings) {
      visit(
        (setting as { settingInstance?: ConfigurationSettingInstance })
          ?.settingInstance,
      );
    }
  }
  return values;
}

function normalizeGroupNames(value: unknown): Map<string, string> {
  if (value instanceof Map) {
    return new Map(
      [...value.entries()].filter(
        (entry): entry is [string, string] =>
          typeof entry[0] === "string" && typeof entry[1] === "string",
      ),
    );
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return new Map();
  }
  return new Map(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

const NO_COMPLIANCE_BLOCK_ACTION = "The assigned compliance policy has no action that blocks non-compliant devices.";
const COMPLIANCE_ACTIONS_UNAVAILABLE = "Scheduled compliance actions are unavailable; a block action could not be verified.";

function complianceBlockActions(
  config: Record<string, unknown>,
): Record<string, unknown>[] {
  const scheduledActions = Array.isArray(config.scheduledActionsForRule)
    ? config.scheduledActionsForRule
    : [];
  return scheduledActions
    .flatMap((rule: any) =>
      Array.isArray(rule?.scheduledActionConfigurations)
        ? rule.scheduledActionConfigurations
        : [],
    )
    .filter((action: any) => action?.actionType === "block");
}

function complianceActionsKnown(config: Record<string, unknown>): boolean {
  // Omitted configurations mean the nested expand was not returned, and a policy without any rule
  // is not something Intune produces, so both read as unknown. An explicit empty configurations array
  // on a rule is known: that rule has no action.
  return (
    Array.isArray(config.scheduledActionsForRule) &&
    config.scheduledActionsForRule.length > 0 &&
    config.scheduledActionsForRule.every((rule: any) =>
      Array.isArray(rule?.scheduledActionConfigurations),
    )
  );
}

function compliancePolicyNote(
  config: Record<string, unknown>,
): string | undefined {
  if (!normalizeOdataType(config["@odata.type"]).endsWith("compliancepolicy"))
    return undefined;
  const grace = complianceBlockActions(config).map((action) =>
    typeof action.gracePeriodHours === "number"
      ? `${action.gracePeriodHours} hours`
      : "unknown grace period",
  );
  return `Compliance requirement, not an observed device state. ${grace.length ? `Marks noncompliant after ${grace.join(", ")}. ` : complianceActionsKnown(config) ? "No block action is configured. " : "Noncompliance action timing is unavailable. "}Resource access depends on applicable Conditional Access policies; effective access is unverified.`;
}

function verdictsFor(
  values: readonly unknown[],
  signal: Exclude<DetectionSignal, { source: "policyCheck" }>,
) {
  const anyEnforced = values.some((value) => satisfies(value, signal.enforcedWhen));
  return [...new Set(values)].flatMap<{
    verdict: "enforced" | "disabled";
    observed: unknown;
  }>((value) => {
    if (satisfies(value, signal.enforcedWhen))
      return [{ verdict: "enforced" as const, observed: value }];
    if (signal.disabledWhen && satisfies(value, signal.disabledWhen))
      return [{ verdict: "disabled" as const, observed: value }];
    // A readable value in neither set is still a configured, non-enforcing
    // value (a third enum choice, a number below the required minimum): the
    // per-value check already counts it as checked and different, so the
    // evidence, capability status and coverage must recognize it too.
    // Unreadable shapes stay without evidence, like their checks. A value
    // beside an enforcing one in the same setting (extra entries of a
    // collection setting, such as module names next to the "*" wildcard) is
    // an additional selection, not counter-evidence.
    if (!anyEnforced && comparableValue(value, signal.enforcedWhen))
      return [{ verdict: "disabled" as const, observed: value }];
    return [];
  });
}

function legacyValues(
  config: Record<string, any>,
  signal: Extract<DetectionSignal, { settingId: string }>,
): unknown[] {
  if (signal.source === "administrativeTemplate") {
    const definitions = Array.isArray(config.definitionValues)
      ? config.definitionValues
      : [];
    return definitions
      .filter((row: any) => row?.definition?.id === signal.settingId)
      .flatMap((row: any) => {
        if (!signal.presentationId)
          return typeof row.enabled === "boolean" ? [row.enabled] : [];
        if (row.enabled !== true || row.presentationFetchError) return [];
        return (row.presentationValues ?? [])
          .filter(
            (value: any) => value?.presentation?.id === signal.presentationId,
          )
          .map((value: any) => value.value);
      });
  }
  if (signal.source === "omaUri") {
    const uri = canonicalOmaUri(signal.settingId);
    return (Array.isArray(config.omaSettings) ? config.omaSettings : [])
      .filter((value: any) => canonicalOmaUri(value?.omaUri) === uri)
      .map((value: any) => value.value);
  }
  const settings = [
    ...(Array.isArray(config.settings) ? config.settings : []),
    ...(Array.isArray(config.categories) ? config.categories : []).flatMap(
      (category: any) =>
        Array.isArray(category?.settings) ? category.settings : [],
    ),
  ];
  return settings
    .filter((setting: any) => setting?.definitionId === signal.settingId)
    .flatMap((setting: any) => {
      if (["boolean", "string", "number"].includes(typeof setting.value))
        return [setting.value];
      if (typeof setting.valueJson !== "string") return [];
      try {
        const value = JSON.parse(setting.valueJson);
        return typeof value === "object" && value !== null
          ? [value.value]
          : [value];
      } catch {
        return [];
      }
    });
}

function evaluateConfiguration(
  config: Record<string, unknown>,
  capabilities: readonly ComplianceCapability[],
  groupNames: ReadonlyMap<string, string>,
  checksByCapability: Map<string, TechnicalCheck[]>,
): CapabilityEvidence[] {
  const evidence: CapabilityEvidence[] = [];
  const catalogValues = collectCatalogValues(config.settings);
  const odataType = normalizeOdataType(config["@odata.type"]);
  const assignment = summarizeAssignments(
    config.assignments,
    groupNames,
    Boolean(
      config.collectionStatus &&
        (config.collectionStatus as any).assignments !== "complete",
    ),
  );
  const kind: EvidenceKind = odataType.endsWith("compliancepolicy")
    ? "complianceRequirement"
    : odataType === "conditionalaccesspolicy"
      ? "accessPolicy"
      : "configuration";
  const note = compliancePolicyNote(config);
  const blockAction = kind === "complianceRequirement"
    ? complianceBlockActions(config).length > 0
    : undefined;
  const actionsKnown = complianceActionsKnown(config);
  const requirementIssue = blockAction === false
    ? actionsKnown
      ? NO_COMPLIANCE_BLOCK_ACTION
      : COMPLIANCE_ACTIONS_UNAVAILABLE
    : undefined;
  if (kind === "accessPolicy") {
    const ca = config as any;
    assignment.state = ca.state === "enabled" ? "assigned" : "notAssigned";
    assignment.targets = [
      `Users: ${JSON.stringify(ca.conditions?.users ?? {})}`,
      `Applications: ${JSON.stringify(ca.conditions?.applications ?? {})}`,
    ];
    assignment.exclusions = [];
    // Preserve every condition, including device filters, locations, risk and client types.
    assignment.targets.push(
      `Conditions: ${JSON.stringify(ca.conditions ?? {})}`,
    );
  }

  const policyId = typeof config.id === "string" ? config.id : "";
  const policyName =
    (typeof config.displayName === "string" && config.displayName) ||
    (typeof config.name === "string" && config.name) ||
    "Unnamed policy";
  const policyType =
    (typeof config.configType === "string" && config.configType) ||
    odataType ||
    "Unknown";

  for (const capability of capabilities) {
    for (const signal of capability.signals) {
      const checks = checksByCapability.get(capability.id) ?? [];
      checksByCapability.set(capability.id, checks);
      let values: unknown[] = [];
      let settingId: string;
      let prerequisiteReason: string | undefined;
      let matches: Array<{
        verdict: "enforced" | "disabled";
        observed: unknown;
      }>;
      if (signal.source === "policyCheck") {
        settingId = signal.check;
        const match = evaluatePolicyCheck(config, signal.check);
        matches = match ? [match] : [];
        if (!match) {
          const observation = policyCheckObservation(config, signal.check);
          if (observation)
            checks.push({
              assessmentStatus: observation.complete
                ? "checked"
                : "unableToCheck",
              result: observation.complete ? "different" : null,
              settingId,
              expectedValue: expectedValue(signal),
              actualValue: observation.actual,
              reason: observation.reason,
              policyId,
              policyName,
              assignment,
            });
        }
      } else {
        if (signal.source === "settingsCatalog") {
          settingId = signal.settingDefinitionId;
          values = catalogValues.get(settingId) ?? [];
          if (catalogValues.has(settingId) && !values.length)
            checks.push({
              assessmentStatus: "unableToCheck",
              result: null,
              settingId,
              expectedValue: expectedValue(signal),
              actualValue: null,
              reason:
                "The setting is present but Graph did not return a readable configured value.",
              policyId,
              policyName,
              assignment,
            });
          if (
            signal.prerequisites?.some((required) => {
              const selected =
                catalogValues.get(required.settingDefinitionId) ?? [];
              return (
                selected.length !== 1 ||
                !required.values.includes(String(selected[0]))
              );
            })
          )
            prerequisiteReason =
              "The required parent setting is missing, disabled, or ambiguous in this policy.";
        } else if (signal.source === "graphProperty") {
          if (
            !signal.odataTypes.some((type) => type.toLowerCase() === odataType)
          )
            continue;
          settingId = signal.propertyPath;
          const value = resolvePropertyPath(config, settingId);
          if (value === undefined || value === null) continue;
          // Template resources such as compliance policies and device
          // restrictions return every boolean; false is the "Not configured"
          // default, not a configured value, so it is neither a check result
          // nor counter-evidence.
          if (
            value === false &&
            signal.enforcedWhen.kind === "equals" &&
            signal.enforcedWhen.value === true
          )
            continue;
          // Enum properties default to "notConfigured" or "userDefined" in the
          // same way.
          if (isNotConfiguredEnum(value, signal.enforcedWhen)) continue;
          // An empty string where a non-empty one is expected is the same
          // "Not configured" default (an unset minimum OS version, for one).
          if (
            value === "" &&
            signal.enforcedWhen.kind === "nonEmptyString"
          )
            continue;
          values = [value];
        } else {
          settingId = signal.presentationId
            ? `${signal.settingId}/${signal.presentationId}`
            : signal.settingId;
          values = legacyValues(config, signal);
          if (
            signal.source === "administrativeTemplate" &&
            signal.presentationId &&
            !values.length
          ) {
            const rows = (config as any).definitionValues;
            const row = Array.isArray(rows)
              ? rows.find(
                  (item: any) => item?.definition?.id === signal.settingId,
                )
              : undefined;
            if (row)
              checks.push({
                assessmentStatus:
                  row.enabled === false ? "checked" : "unableToCheck",
                result: row.enabled === false ? "different" : null,
                settingId,
                expectedValue: expectedValue(signal),
                actualValue:
                  row.enabled === false ? "Parent policy disabled" : null,
                reason:
                  "This dropdown requires an enabled parent policy and its presentation value.",
                policyId,
                policyName,
                assignment,
              });
          }
        }
        matches = verdictsFor(values, signal);
        for (const value of new Set(values)) {
          const readable = comparableValue(value, signal.enforcedWhen);
          const checkable = readable && !prerequisiteReason && !(requirementIssue && !actionsKnown);
          checks.push({
            assessmentStatus:
              checkable ? "checked" : "unableToCheck",
            result:
              checkable
                ? satisfies(value, signal.enforcedWhen) && !requirementIssue
                  ? "matches"
                  : "different"
                : null,
            settingId,
            expectedValue: expectedValue(signal),
            actualValue: JSON.stringify(value) ?? null,
            reason:
              prerequisiteReason ??
              requirementIssue ??
              (readable
                ? undefined
                : "Graph returned an unsupported value shape."),
            policyId,
            policyName,
            assignment,
          });
        }
        if (prerequisiteReason) matches = [];
      }
      if (signal.source === "policyCheck")
        for (const match of matches)
          checks.push({
            assessmentStatus: "checked",
            result: match.verdict === "enforced" ? "matches" : "different",
            settingId,
            expectedValue: expectedValue(signal),
            actualValue: String(match.observed),
            policyId,
            policyName,
            assignment,
          });
      for (const match of matches)
        evidence.push({
          capabilityId: capability.id,
          policyId,
          policyName,
          policyType,
          familyKey:
            typeof config.__evidenceFamily === "string"
              ? config.__evidenceFamily
              : undefined,
          source: signal.source,
          settingId,
          observedValue: String(match.observed),
          verdict: match.verdict,
          assignment,
          kind,
          blockAction,
          note,
          requirementGroup: signal.requirementGroup,
          policyVersion:
            typeof config.version === "number" ||
            typeof config.version === "string"
              ? String(config.version)
              : undefined,
          policyModifiedAt:
            typeof config.lastModifiedDateTime === "string"
              ? config.lastModifiedDateTime
              : undefined,
        });
    }
  }

  return evidence;
}

function capabilityStatus(
  evidence: readonly CapabilityEvidence[],
  capability: ComplianceCapability,
  complianceActionsUnavailable: boolean,
): CapabilityStatus {
  const assigned = evidence.filter(
    (item) => item.assignment.state === "assigned",
  );
  const positive = assigned.filter(
    (item) => item.verdict === "enforced" &&
      (item.kind !== "complianceRequirement" || item.blockAction === true),
  );
  if (positive.length && assigned.some((item) => item.verdict === "disabled"))
    return "conflictingEvidence";
  if (positive.length) {
    if (capability.requiredGroups?.length) {
      // Do not assemble a complete setting from policies with different scopes.
      const policyKeys = new Set(
        positive.map((item) => `${item.policyType}:${item.policyId}`),
      );
      const complete = [...policyKeys].some((key) =>
        capability.requiredGroups!.every((group) =>
          positive.some(
            (item) =>
              `${item.policyType}:${item.policyId}` === key &&
              item.requirementGroup === group,
          ),
        ),
      );
      if (!complete) {
        // A compliance requirement is supporting evidence for the capability,
        // not a partial attempt to configure all firewall profile settings.
        if (
          positive.some(
            (item) =>
              item.kind === "complianceRequirement" && !item.requirementGroup,
          )
        )
          return "requirementAssigned";
        return "partialConfiguration";
      }
    }
    return positive.some((item) => item.kind !== "complianceRequirement")
      ? "enforced"
      : "requirementAssigned";
  }
  if (assigned.some((item) => item.verdict === "disabled"))
    return "disabledByPolicy";
  if (assigned.some((item) => item.verdict === "enforced"))
    return complianceActionsUnavailable ? "collectionIncomplete" : "partialConfiguration";
  if (evidence.some((item) => item.assignment.state === "unknown"))
    return "assignmentUnknown";
  if (evidence.some((item) => item.verdict === "enforced"))
    return "configuredNotAssigned";
  if (evidence.some((item) => item.verdict === "disabled"))
    return "disabledByPolicy";
  return "noEvidence";
}

export function hasAssignedEvidence(status: CapabilityStatus): boolean {
  return status === "enforced" || status === "requirementAssigned";
}

export function assessCapabilities(
  data: ComplianceExportData,
  capabilities: readonly ComplianceCapability[] = COMPLIANCE_CAPABILITIES,
  scope: AssessmentScope = data.assessmentScope ?? {},
): CapabilityResult[] {
  const configurations = collectConfigurations(data);
  const groupNames = normalizeGroupNames(data.groupNames);
  const evidenceByCapability = new Map<string, CapabilityEvidence[]>();
  const checksByCapability = new Map<string, TechnicalCheck[]>();

  for (const config of configurations) {
    for (const item of evaluateConfiguration(
      config,
      capabilities,
      groupNames,
      checksByCapability,
    )) {
      const existing = evidenceByCapability.get(item.capabilityId);
      if (existing) existing.push(item);
      else evidenceByCapability.set(item.capabilityId, [item]);
    }
  }

  return capabilities.map((capability) => {
    const evidence = evidenceByCapability.get(capability.id) ?? [];
    const collectionGaps = capabilityCollectionGaps(data, capability);
    const incomplete = collectionGaps.length > 0;
    const checks = checksByCapability.get(capability.id) ?? [];
    if (checks.length && capability.requiredGroups?.length) {
      for (const group of capability.requiredGroups) {
        const groupIds = capability.signals
          .filter((signal) => signal.requirementGroup === group)
          .map((signal) =>
            signal.source === "settingsCatalog"
              ? signal.settingDefinitionId
              : signal.source === "graphProperty"
                ? signal.propertyPath
                : signal.source === "policyCheck"
                  ? signal.check
                  : signal.settingId,
          );
        if (!checks.some((check) => groupIds.includes(check.settingId)))
          checks.push({
            assessmentStatus:
              incomplete || !data.collectedAt ? "unableToCheck" : "checked",
            result: incomplete || !data.collectedAt ? null : "missing",
            settingId: group,
            expectedValue: capability.signals
              .filter((signal) => signal.requirementGroup === group)
              .map(expectedValue)
              .join("; alternative: "),
            actualValue: null,
            reason:
              "This required setting group was not found. All required groups must be configured together on a policy for complete deployment evidence.",
          });
      }
    }
    // A successful comparison remains visible even when another source failed.
    // Absence is only a result after collection provenance is known and complete.
    if (!checks.length || incomplete) {
      const unable =
        incomplete || !data.collectedAt || !capability.signals.length;
      checks.push({
        assessmentStatus: unable ? "unableToCheck" : "checked",
        result: unable ? null : "missing",
        settingId: capability.id,
        expectedValue: capability.signals
          .map(expectedValue)
          .join("; alternative: "),
        actualValue: null,
        reason: incomplete
          ? collectionGaps
              .map(
                (row) =>
                  `${row.family}: ${row.status}. ${row.errors.join(" ")}`,
              )
              .join(" ")
          : !data.collectedAt
            ? "Collection completeness is unknown for this imported snapshot. Refresh policy data before concluding a setting is missing."
            : !capability.signals.length
              ? "A detector has not been implemented for this check."
              : "No supported setting was found after checking the collected policies.",
      });
    }
    const assignedChecks = checks.filter((check) => check.assignment?.state === "assigned");
    const missingBlockAction = assignedChecks.some((check) => check.assessmentStatus === "checked" && check.reason === NO_COMPLIANCE_BLOCK_ACTION);
    const complianceActionsUnavailable = !missingBlockAction && assignedChecks.some((check) => check.reason === COMPLIANCE_ACTIONS_UNAVAILABLE);
    let status = capabilityStatus(evidence, capability, complianceActionsUnavailable);
    if (status === "noEvidence" && incomplete) status = "collectionIncomplete";
    if (
      scope.platforms &&
      !scope.platforms.includes(capability.platform)
    )
      status = "notApplicable";
    return {
      capability,
      status,
      evidence,
      checks:
        status === "notApplicable"
          ? checks.map((check) => ({
              ...check,
              assessmentStatus: "outsideScope" as const,
              result: null,
            }))
          : checks,
      limitations: [
        ...(evidence.some((item) => item.assignment.state === "unknown")
          ? [
              "Assignment data is unavailable for some matching policies; effective targeting remains unknown.",
            ]
          : []),
        ...(incomplete && status !== "notApplicable"
          ? [
              "Relevant policy collection is incomplete; additional or contradictory evidence may be missing.",
            ]
          : []),
        ...collectionGaps.filter(() => status !== "notApplicable").map((row) =>
          row.family === "conditionalAccessPolicies" &&
          row.status === "notCollected"
            ? "Conditional Access policies were not collected. Select Conditional Access under Platforms in scope and compare again to assess tenant access requirements."
            : `${row.family}: ${row.status === "notCollected" ? "not collected" : "collection incomplete"}. Refresh the policies to retry collection. See collection coverage for the API error details.`,
        ),
        ...(status === "conflictingEvidence"
          ? [
              "Mixed policy evidence. Review profile settings and targeting overlap; a device conflict has not been established.",
            ]
          : []),
        ...(status === "collectionIncomplete" && complianceActionsUnavailable ? [COMPLIANCE_ACTIONS_UNAVAILABLE] : []),
        ...(status === "partialConfiguration"
          ? [
              missingBlockAction
                ? NO_COMPLIANCE_BLOCK_ACTION
                : "Not all required settings are present together on an assigned policy.",
            ]
          : []),
        ...(capability.caveat ? [capability.caveat.en] : []),
      ],
    };
  });
}

export function assessFramework(
  capabilityResults: readonly CapabilityResult[],
  framework: FrameworkDefinition,
  scope: AssessmentScope = {},
): FrameworkAssessment {
  const capabilitiesByControl = new Map<string, string[]>();
  for (const [capabilityId, controlIds] of Object.entries(framework.mappings)) {
    for (const controlId of controlIds) {
      const existing = capabilitiesByControl.get(controlId);
      if (existing) existing.push(capabilityId);
      else capabilitiesByControl.set(controlId, [capabilityId]);
    }
  }

  const statusById = new Map(
    capabilityResults.map((result) => [result.capability.id, result.status]),
  );

  const controls: ControlAssessment[] = Object.values(framework.controls)
    // Reference-only requirements remain in the source, not in policy checks.
    .filter((control) =>
      (capabilitiesByControl.get(control.id) ?? []).some((id) =>
        capabilityResults.some(
          (result) =>
            result.capability.id === id && result.capability.signals.length > 0,
        ),
      ),
    )
    .sort((a, b) => compareControlIds(a.id, b.id))
    .map((control) => {
      const mappedIds = capabilitiesByControl.get(control.id) ?? [];
      const excludedCapabilityIds = mappedIds.filter(
        (id) => statusById.get(id) === "notApplicable",
      );
      const capabilityIds = mappedIds.filter(
        (id) => !excludedCapabilityIds.includes(id),
      );
      const relevant = capabilityResults.filter((result) =>
        capabilityIds.includes(result.capability.id),
      );
      const enforcedCapabilityIds = relevant
        .filter((result) => hasAssignedEvidence(result.status))
        .map((result) => result.capability.id);
      const unassessedAspects = [...(control.unassessedAspects ?? [])];
      if (control.evidenceStrength !== "direct" && !unassessedAspects.length)
        unassessedAspects.push(
          "These settings support part of this control. Remaining technical and organizational requirements need separate assessment.",
        );
      let status: ControlStatus = "noEvidence";
      const outsidePlatformScope =
        scope.platforms &&
        control.platforms &&
        !control.platforms.some((platform) =>
          scope.platforms!.includes(platform),
        );
      const outsideRiskScope =
        scope.defStanRiskLevel !== undefined &&
        control.riskLevels &&
        !control.riskLevels.includes(scope.defStanRiskLevel);
      if (
        outsidePlatformScope ||
        outsideRiskScope ||
        (mappedIds.length > 0 &&
          excludedCapabilityIds.length === mappedIds.length)
      )
        status = "notApplicable";
      else if (!capabilityIds.length) {
        status = "notAssessed";
        if (!unassessedAspects.length)
          unassessedAspects.push(
            "This requirement needs evidence outside the collected settings or a supported platform in scope.",
          );
      } else if (
        relevant.some((result) => result.status === "conflictingEvidence")
      )
        status = "conflictingEvidence";
      else if (
        enforcedCapabilityIds.length ||
        relevant.some((result) => result.status === "partialConfiguration")
      ) {
        status =
          enforcedCapabilityIds.length === capabilityIds.length &&
          control.evidenceStrength === "direct" &&
          !unassessedAspects.length &&
          !relevant.some((result) => result.limitations.length)
            ? "evidenceFound"
            : "partialEvidence";
      } else if (
        relevant.some((result) =>
          ["collectionIncomplete", "assignmentUnknown"].includes(result.status),
        )
      )
        status = "notAssessed";
      for (const result of relevant)
        for (const limitation of result.limitations)
          if (!unassessedAspects.includes(limitation))
            unassessedAspects.push(limitation);
      return {
        control,
        capabilityIds: status === "notApplicable" ? [] : capabilityIds,
        enforcedCapabilityIds:
          status === "notApplicable" ? [] : enforcedCapabilityIds,
        status,
        unassessedAspects,
        ...(!capabilityIds.length && status !== "notApplicable"
          ? {
              unavailableCheck: {
                assessmentStatus: "unableToCheck" as const,
                result: null,
                settingId: control.id,
                expectedValue: control.summary,
                actualValue: null,
                reason: unassessedAspects.join(" "),
              },
            }
          : {}),
        excludedCapabilityIds:
          status === "notApplicable" ? mappedIds : excludedCapabilityIds,
      };
    });

  return {
    framework: {
      id: framework.id,
      name: framework.name,
      version: framework.version,
      note: framework.note,
      source: framework.source,
      totalRequirements: framework.totalRequirements,
    },
    controls,
    summary: {
      totalControls: controls.length,
      withEvidence: controls.filter((c) => c.status === "evidenceFound").length,
      partial: controls.filter((c) => c.status === "partialEvidence").length,
      withoutEvidence: controls.filter((c) => c.status === "noEvidence").length,
      notApplicable: controls.filter((c) => c.status === "notApplicable")
        .length,
      notAssessed: controls.filter((c) => c.status === "notAssessed").length,
      conflicting: controls.filter((c) => c.status === "conflictingEvidence")
        .length,
      applicableControls: controls.filter((c) => c.status !== "notApplicable")
        .length,
    },
  };
}

export function assessCompliance(
  data: ComplianceExportData,
  scope: AssessmentScope = data.assessmentScope ?? {},
  selected?: FrameworkDefinition,
): ComplianceAssessment {
  scope = {
    ...scope,
    essentialEightMaturityLevel: essentialEightLevel(
      scope.essentialEightMaturityLevel,
    ),
  };
  const detectors = selected
    ? REGULATORY_CAPABILITIES.filter(cap => selected.mappings[cap.id]?.length)
    : COMPLIANCE_CAPABILITIES;
  const capabilities = assessCapabilities(data, detectors, scope);
  // Keep the observed checks, including contrary values, even when they cannot
  // support a positive regulatory finding. Saved Community scoring is unchanged.
  if (selected) {
    for (const result of capabilities) {
      if (result.status === "notApplicable") continue;
      const incomplete = result.checks.some(check =>
        check.assignment?.state === "unknown" ||
        (check.assessmentStatus === "unableToCheck" && check.assignment?.state !== "notAssigned"),
      );
      if (result.status === "conflictingEvidence") {
        result.regulatoryException = "conflict";
      } else if (incomplete) {
        result.regulatoryException = "incomplete";
        result.status = "collectionIncomplete";
      }
    }
  }
  return {
    generatedAt: new Date().toISOString(),
    disclaimer: COMPLIANCE_DISCLAIMER,
    capabilities,
    scope,
    collectionCoverage: buildCollectionCoverage(data, capabilities),
    provenance: {
      rulesetVersion: COMPLIANCE_RULESET_VERSION,
      detectorVersion: COMPLIANCE_DETECTOR_VERSION,
      collectedAt: data.collectedAt,
      collectionStartedAt: data.collectionStartedAt,
      deviceState: "notCollected",
      effectiveAccess: "unverified",
    },
    frameworks: (selected ? [selected] : complianceFrameworks(scope)).map((framework) => assessFramework(capabilities, framework, scope)),
  };
}

export function complianceFrameworks(scope: AssessmentScope = {}, includeRegulatory = false): FrameworkDefinition[] {
  return [
    ...(includeRegulatory ? [NIS2, DORA] : []),
    NIST_800_53, NIST_CSF, BSI_IT_GRUNDSCHUTZ, ISO_27001, SOC_2,
    DEF_STAN_05_138, CYBER_ESSENTIALS, NIST_800_171, NIST_800_171_R3,
    essentialEightFramework(essentialEightLevel(scope.essentialEightMaturityLevel)),
  ];
}
