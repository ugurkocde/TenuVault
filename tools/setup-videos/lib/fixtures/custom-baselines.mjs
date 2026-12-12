import { extendReadOnlyFixture } from "./batch-read-only.mjs"

export function loadFixture() {
  return extendReadOnlyFixture("/portal/baselines", ({ apiRoutes }, post) => {
    const id = "demo-workstation-baseline"
    const tenantId = "demo-tenant-a"
    const at = "2026-12-09T10:00:00.000Z"
    const stored = { tenantId, createdAt: at, updatedAt: at }
    const name = "Workstation standard"
    const policyName = "Workstation lock screen"
    const original = { reference: "macOS v1.0", platform: "macos", commit: "a".repeat(40) }
    const upstream = { reference: "macOS v2.0", platform: "macos", commit: "b".repeat(40), tag: "macos-v2.0", checkedAt: at }
    const settingId = "device_demo_lock_timeout"
    const versions = [
      { id: "demo-version-one", version: 1, name, note: "Fork of the original release", createdAt: at, policyCount: 1 },
      { id: "demo-version-two", version: 2, name, note: "Shorten idle lock for workstations", createdAt: at, policyCount: 1 },
    ]
    let rebased = false
    const baseline = () => ({ ...stored, id, kind: "baseline", name, status: "active", origin: "oib",
      provenance: rebased ? upstream : original, title: name, summary: "1 Settings Catalog policy",
      currentVersion: versions.length, versions, excluded: [], deployments: [], latestKnownRelease: rebased ? null : upstream })
    const deployment = { ...stored, id: "demo-baseline-deployment", baselineId: id, baselineTenantId: tenantId, baselineName: name,
      title: "Workstation deployment draft", status: "change-set", version: 3, changeSetId: "demo-changes",
      policies: [{ key: "demo-policy", name: policyName, action: "update", reason: null, outcome: null }] }
    const changeSet = { ...stored, id: "demo-changes", title: "Simulated workstation deployment", status: "in-review",
      kind: "change", origin: { workflow: "custom-baseline", recordId: deployment.id }, results: {}, operations: [{
        key: "demo-operation", folder: "ConfigurationPolicies", name: policyName, action: "update", targetId: "demo-lock-screen",
        source: { label: name }, diff: [{ path: settingId, change: "changed", before: "900", after: "600" }],
      }] }
    let rebaseOpen = false
    let choice = ""
    let planned = false
    const rebase = () => ({
      ...stored, id: "demo-rebase", baselineId: id, title: "Rebase to macOS v2.0", fromVersion: 2, toVersion: rebased ? 3 : null, upstream,
      status: rebased ? "applied" : choice ? "ready" : "review", unresolved: choice ? 0 : 1,
      entries: [{ key: "demo-policy", name: policyName, kind: "matched", blockers: [], unresolved: choice ? 0 : 1,
        resolutions: choice ? { [settingId]: choice } : {},
        comparison: { counts: { unchanged: 0 }, settings: [{ key: settingId, kind: "conflict", base: "900", local: "600", upstream: "300", needsResolution: true }] },
      }],
    })
    apiRoutes["/api/custom-baselines"] = request => {
      const body = post(request)
      if (body.tenantId !== tenantId) throw new Error("Unknown custom baseline fixture tenant.")
      if (body.action === "list") return { baselines: [baseline()], comparisons: [], deployments: planned ? [deployment] : [] }
      if (body.action === "snapshots") return { snapshots: [] }
      if (body.action === "get" && body.kind === "deployment" && body.id === deployment.id && planned) return { deployment, changeSets: [changeSet] }
      if (body.action === "get" && body.id === id) {
        const version = versions.find(item => item.version === (body.version ?? versions.length))
        if (!version) throw new Error("Unknown fixture baseline version.")
        return { baseline: baseline(), rebases: rebaseOpen ? [rebase()] : [], version: { ...stored, ...version,
          policies: [{ key: "demo-policy", name: policyName, platforms: "macOS", technologies: "mdm", nonPortable: [],
            settings: [{ key: settingId, definitionId: settingId, label: "Idle lock timeout", leaves: [
              { path: "timeout", definitionId: settingId, kind: "integer", label: "Idle lock timeout", editable: true, value: version.version === 1 ? 900 : 600 },
            ] }],
          }],
        } }
      }
      if (body.action === "rebase-resolve" && body.rebaseId === "demo-rebase" && rebaseOpen && Array.isArray(body.settings)
        && body.settings.length === 1 && body.settings[0]?.settingKey === settingId && body.settings[0]?.choice === "local") {
        choice = "local"
        return { rebase: rebase() }
      }
      if (body.action === "rebase-apply" && body.rebaseId === "demo-rebase" && choice && !rebased) {
        rebased = true
        versions.push({ id: "demo-version-three", version: 3, name, note: "Rebased and kept the local idle timeout", createdAt: at, policyCount: 1 })
        return { baseline: baseline() }
      }
      if (body.id === id && body.action === "rebase-compare" && body.commit === upstream.commit) { rebaseOpen = true; return { rebase: rebase() } }
      if (body.id === id && body.action === "deploy" && body.version === 3 && rebased) { planned = true; return { deployment, changeSet } }
      throw new Error("Unexpected custom baseline fixture action.")
    }
  }, { demoIdentity: true })
}
