import { loadBatch4Fixture } from "./batch-4-read-only.mjs"

/** @import { Batch4Handlers } from "./batch-4-read-only.mjs" */

/** @param {Batch4Handlers} handlers */
function customize({ apiRoutes, readBody, accounts }) {
  const createdAt = "2026-12-01T10:00:00.000Z"
  const updatedAt = "2026-12-08T10:00:00.000Z"
  const standardKey = "demo-workstation-standard"
  const policyKey = "demo-workstation-security"
  const parameter = {
    name: "supportNotice", label: "Support notice", type: "string", required: false,
    default: "Contact your service desk", options: [],
  }
  const policy = {
    key: policyKey, name: "Windows workstation security", folder: "ConfigurationPolicies",
    platforms: "windows10", technologies: "mdm", templateId: "",
    settings: [{ instance: { settingDefinitionId: "demo_idle_timeout_minutes", simpleSettingValue: { value: 10 } } }],
  }
  const shared = {
    standardKey, status: "published", summary: "Reusable Windows workstation settings.",
    source: { type: "manual", reference: "Demo workstation template", commit: null, platform: null },
    parameters: [parameter], createdAt, updatedAt,
  }
  const previous = {
    ...shared, id: "demo-standard-v1", version: 1, title: "Workstation security v1",
    previousVersionId: null, changeNotes: "Initial workstation standard.", contentHash: "a".repeat(64),
    policies: [{ ...policy, settings: [{ instance: { settingDefinitionId: "demo_idle_timeout_minutes", simpleSettingValue: { value: 15 } } }] }],
  }
  const latest = {
    ...shared, id: "demo-standard-v2", version: 2, title: "Workstation security v2",
    previousVersionId: previous.id, changeNotes: "Shorten the screen lock timeout.", contentHash: "b".repeat(64),
    policies: [policy],
  }
  const diff = [{
    policyKey, settingKey: "demo_idle_timeout_minutes", change: "changed",
    message: "Idle timeout changed from 15 to 10 minutes.",
  }]

  /** @param {number} index */
  function stateFor(index) {
    return {
      id: "demo-adoption-" + (index + 1), tenantId: accounts[index].tenantId, standardKey,
      title: "Workstation security", status: index === 2 ? "draft" : "adopted",
      adoptedVersion: index === 0 ? 1 : index === 1 ? 2 : null,
      configuredVersion: 2, latestVersion: 2, pendingUpgrade: index === 0,
      deviations: index === 2 ? null : index === 0 ? 1 : 0, unknownPolicies: index === 2 ? null : 0,
      assessedAt: index === 2 ? null : updatedAt, freshness: index === 2 ? "unknown" : "fresh",
    }
  }

  const state = stateFor(0)
  const adoption = {
    ...state, title: "Contoso workstation adoption", summary: "Version 2 is configured for review. Version 1 is still adopted.",
    versionId: latest.id, version: 2, adoptedVersionId: previous.id, adoptedAt: createdAt, createdAt, updatedAt,
    parameters: { supportNotice: "Contact Contoso Demo Service Desk" },
    overlay: {
      settings: [], removals: [],
      exceptions: [{
        policyKey, settingDefinitionId: "demo_kiosk_idle_timeout",
        reason: "Shared support stations need extra time during handovers.",
        approver: "Demo Change Reviewer", expiresAt: "2027-01-15T00:00:00.000Z", status: "approved",
      }],
    },
    overlayVersion: 2, mappings: [{ policyKey, objectId: "demo-contoso-workstations" }],
    migrationNotes: [], pending: null,
    lastAssessment: { at: updatedAt, counts: { match: 6, differs: 1, missing: 0, extra: 0, excepted: 1 } },
  }

  const demoChangeSet = {
    id: "demo-standard-review", tenantId: state.tenantId, kind: "change", status: "in-review",
    title: "Workstation security v2 adoption", summary: "Review the timeout update before adoption.",
    createdAt: updatedAt, updatedAt, sourceVersion: latest.title,
    operations: [{ key: "demo-adoption-operation", folder: policy.folder, name: policy.name, action: "update", targetId: adoption.mappings[0].objectId, diff: [], diffTruncated: false }],
    results: {}, review: null, preChange: null,
  }

  apiRoutes["/api/standards"] = request => {
    const body = readBody(request)
    if (body.tenantId !== state.tenantId) throw new Error("Unknown demo standards tenant.")
    if (body.action === "list-standards") return { standards: [latest, previous] }
    if (body.action === "list-adoptions") return { adoptions: [{ ...adoption, state }] }
    if (body.action === "get-standard-diff" && body.fromId === previous.id && body.toId === latest.id) return { diff }
    if (body.action === "get-adoption" && body.id === adoption.id) return { adoption, state, changeSets: [demoChangeSet] }
    if (body.action === "standard-preview" && body.id === adoption.id) {
      return {
        adoptionId: adoption.id, version: { id: latest.id, title: latest.title, latest: true, latestTitle: latest.title },
        adoptedVersion: 1, parameters: adoption.parameters, problems: [], migrationNotes: [],
        versionDiff: diff, ready: true, notice: "Simulated comparison of the effective customer settings.",
        policies: [{
          key: policyKey, name: policy.name, action: "update", objectId: adoption.mappings[0].objectId,
          diff: [{ path: "Idle timeout", change: "changed", before: "15", after: "10" }], truncated: false,
        }],
      }
    }
    const targets = body.targetTenants
    if (body.action === "portfolio-adoptions" && Array.isArray(targets) && targets.length === 2
      && accounts.slice(1).every(account => targets.some(target => target?.tenantId === account.tenantId))) {
      return { tenants: accounts.map(({ tenantId, tenantName }, index) => ({ tenantId, name: tenantName, adoptions: [stateFor(index)] })) }
    }
    throw new Error("Unexpected demo standards action.")
  }
}

export function loadGoldenStandardsFixture() {
  return loadBatch4Fixture("/portal/governance/standards", customize, { portfolio: true })
}
