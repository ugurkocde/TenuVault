import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { transformSync } from "esbuild"
import * as ts from "typescript/ast"
import { API } from "typescript/sync"
import { beforeAll, expect, it } from "vitest"
import { AccessGate } from "../src/main/managed-backup/gate"
import { can, effectiveRights, ROLES, SENSITIVE, WORKLOADS, type Assignment, type Permission, type Workload } from "../src/shared/managed-access"
import type { ManagedStatus } from "../src/shared/managed-backup"
import { setRestoreApprovalStore } from "../src/main/storage/restore-approvals"
import { setRestoreJournalStore, setRestoreJournalAuthorization } from "../src/main/storage/restore-journal"
import { setDirectoryRestoreService } from "../src/main/restore/directory-dispatch"
import { DirectoryRestoreService } from "../src/main/restore/directory-service"
import { RecoveryAccounts } from "../src/main/restore/safety-resolvers"
import { rules } from "../src/main/managed-backup/rules"
import { executionMetadata, type ExecutionMetadata } from "../src/main/api/execution-metadata"

const tenantId = randomUUID(), peer = randomUUID(), runId = randomUUID(), account = "examplestorage"
const backupId = "backup-2026-04-04-010101", folder = "DeviceConfigurations", path = backupId + "/" + folder + "/one.json"
const directoryPath = backupId + "/Groups/one.json", configPath = backupId + "/NamedLocations/one.json"
const credentials = { tenantId, clientSecret: "delegated", appId: randomUUID(), storageAccountName: account }
const tenant = { ...credentials, credentials, resources: credentials }
const intune = "intune", entra = "entra"
type Scope = Workload | "any" | "none" | "both"
type Vars = Record<string, unknown>
type Case = { route: string; scope: Scope; body: Vars }
const rows: Case[] = []
const add = (route: string, scope: Scope, body: Vars) => rows.push({ route, scope, body })

// Compile the actual call-site expressions with component state supplied as locals.
// A new required local or a changed expression fails here instead of silently using an old payload.
type Call = { name: string; arguments: string[]; pos: number; end: number }
const cache = new Map<string, Call[]>()
const initializers = new Map<string, string>()
function calls(file: string, name: string) {
  if (!cache.has(file)) {
    using api = new API()
    using lease = api.createSourceFile(file, readFileSync("src/" + file, "utf8"))
    const source = lease.sourceFile
    const result: Call[] = []
    function visit(node: ts.Node) {
      if (ts.isVariableDeclaration(node) && node.initializer) initializers.set(file + ":" + node.name.getText(source), node.initializer.getText(source))
      if (ts.isCallExpression(node)) result.push({ name: node.expression.getText(source), arguments: node.arguments.map(arg => arg.getText(source)), pos: node.pos, end: node.end })
      node.forEachChild(visit)
    }
    visit(source)
    cache.set(file, result)
  }
  return cache.get(file)!.filter(node => node.name === name)
}
const locals = { definitionIds: [], tenantId, tenant, credentials, selectedTenant: tenant, backupId, path, folder, runId,
  id: runId, source: backupId, backup: { id: backupId }, review: { runId, id: runId }, approvals: {}, stage: "object",
  exactMembers: false, exactOwners: false, mode: "replace", pageId: runId, operation: "update", allowRemoval: false,
  candidateId: peer, selected: [path], selectedPaths: [path], paths: [path], start: 0, listed: [{ path }], PREVIEW_CHUNK: 100,
  baseline: backupId, driftPath: path, driftItem: { path }, driftReview: { path, sourceId: peer, sourceHash: "a".repeat(64) }, groupId: peer, confirmed: true,
  assignments: false, largePage: 0, progressId: runId, polledId: runId, target: peer, confirming: { id: runId, targetTenantId: peer },
  record: { key: "intune" }, value: runId, run: { id: runId, runId }, accounts: peer, approvalId: "intune",
  refresh: true, justification: "", format: "csv", ordinaryOnlyCopy: false, next: 0, term: "", cursor: "", selectedBaseline: backupId,
  previous: [], batch: { paths: [path], items: [{ source: "policy", targetId: peer }] }, copying: false,
  dependencyMappings: [], mappingsConfirmed: true, resolutions: [], targets: [{ tenantId: peer, appId: credentials.appId }],
  fullBackupPath: path, drift: { type: "Device Configuration", configId: peer, configName: "Policy", fromBackup: backupId },
}
function evaluate(node: string, state: Vars = {}) {
  const values = { ...locals, ...state }
  const code = transformSync("const result = (" + node + ")", { loader: "ts" }).code
  return new Function(...Object.keys(values), code + "\nreturn result")(...Object.values(values))
}
const portal = "portal/components/backup/"
function fetchBodies(file: string, route: string) {
  const result = calls(file, "fetch").filter(n => n.arguments[0] === JSON.stringify(route)).map(n =>
    calls(file, "JSON.stringify").find(child => child.pos > n.pos && child.end < n.end)!.arguments[0]!)
  expect(result.length, route).toBeGreaterThan(0)
  return result
}
function direct(file: string, route: string, scope: Scope, state: Vars = {}) {
  for (const body of fetchBodies(file, route)) add(route, scope, evaluate(body, state))
}
for (const action of ["preview", "restore", "resume", "cancel", "reconcile", "discard", "confirm-device", "next"]) {
  const [saved, current] = fetchBodies(portal + "directory-restore.tsx", "/api/restore-directory")
  add("/api/restore-directory", entra, evaluate(current!, { action, path: directoryPath }))
  if (["reconcile", "discard", "cancel", "resume"].includes(action)) add("/api/restore-directory", entra, evaluate(saved!, { action }))
}
for (const action of ["preview", "restore"]) for (const operation of ["create", "update"]) {
  direct(portal + "configuration-restore.tsx", "/api/restore-configuration", entra, { action, operation, path: configPath })
}
for (const action of ["revert", "restore"]) direct("portal/app/portal/drift/page.tsx", "/api/revert-policy", intune, { action })
for (const approvalAction of ["list", "submit", "complete", "dismiss", "withdraw"]) {
  direct(portal + "restore-approvals.tsx", "/api/restore-backup", approvalAction === "list" ? "any" : intune, { approvalAction })
}
direct(portal + "identity-recovery-overview.tsx", "/api/identity-recovery", entra)
direct("renderer/lib/backup-list.ts", "/api/list-backups", "any")
direct(portal + "backup-changes-dialog.tsx", "/api/backup-changes", "any")
direct("portal/app/portal/backup/page.tsx", "/api/download-backup", "none")
for (const [file, route] of [["renderer/components/IdentityRestoreSafety.tsx", "/api/restore-safety"], ["renderer/pages/SettingsPage.tsx", "/api/restore-journal"]] as const) {
  for (const call of calls(file, "request")) {
    const body = evaluate(call.arguments[0]!)
    direct(file, route, route.endsWith("safety") ? entra : body.action === "list" ? "any" : intune, { body })
  }
}
for (const call of calls(portal + "recovery-drill.tsx", "call")) {
  const body = evaluate(call.arguments[0]!)
  add("/api/recovery-drill", body.action === "get-status" ? "any" : intune, body)
}
for (const file of ["restore-wizard", "large-inventory", "recovery-drill"]) {
  for (const call of calls(portal + file + ".tsx", "post")) {
    const route = evaluate(call.arguments[0]!)
    const state = { drillable: [{ path }], ...(file === "large-inventory" ? { backupId: backupId.replace("backup-", "backup-large-"), folder: "Groups" } : {}) }
    const body = evaluate(call.arguments[1]!, state)
    add(route, file === "large-inventory" ? entra : ["/api/restore-validate", "/api/list-backup-contents", "/api/restore-backup/progress"].includes(route) ? "any" : intune, body)
    if (body.selectedPolicies) {
      add(route, intune, evaluate(call.arguments[1]!, { copying: true, driftReview: undefined }))
      add(route, "both", evaluate(call.arguments[1]!, { assignments: true, resolutions: [{ action: "recreate", sourceGroupId: peer }] }))
      add(route, "both", evaluate(call.arguments[1]!, { batch: { paths: [path, directoryPath] } }))
    }
  }
}

const featureBody = calls("renderer/lib/feature-api.ts", "JSON.stringify")[0]!.arguments[0]!
const features = ["sync", "promotion", "baseline-upgrades", "custom-baselines", "standards", "cis-remediation"]
function initializer(file: string, name: string) {
  calls(file, "")
  return initializers.get(file + ":" + name)!
}
const featureState = {
  sourceTenantId: peer, targetTenantId: peer, targetTenantIds: [peer], targetIds: [peer], owner: peer, own: false,
  named: evaluate(initializer("renderer/features/sync/api.ts", "named")),
  source: evaluate(initializer("renderer/features/promotion/api.ts", "source")),
  input: { targets: [peer], items: [{ folder, sourceId: peer }], sourceTenantId: peer, contentHash: "hash" },
  preview: { contentHash: "hash" }, base: { id: runId }, promotion: { id: runId }, deployment: { id: runId },
  kind: "group", ids: [peer], query: "group", contentHash: "hash", acknowledged: true, reason: "", settings: [], policies: [],
  commit: "main", version: 1, versionId: runId, installId: runId, policyKeys: [], platform: "windows", releaseTag: "", name: "test",
  note: "", archived: false, rebaseId: runId, existingPolicyAction: "skip", framework: {}, body: {}, change: {}, why: "",
  fromId: runId, toId: peer, acknowledgeMigration: true, assessment: { runId, findings: [] }, assign: false, target: { id: runId },
  replaceTargets: {}, scope: { base: {} }, choice: { acknowledged: true }, spec: {}, remove: [], confirmRemoval: false, rollback: false,
  reference: "ref", create: [], findings: [], benchmarkName: "", indexes: [], ui: String, remediationTitle: String, deploymentReferenceLabel: String,
}
for (const workflow of features) {
  const files = [workflow + "/api.ts"]
  if (workflow === "cis-remediation") files.push("cis-remediation/CisRemediationHistory.tsx", "cis-remediation/CisRemediationPanel.tsx",
    "cis-hub/FixDialog.tsx", "cis-hub/AssignmentPicker.tsx", "cis-hub/Verification.tsx")
  for (const file of files) for (const call of calls("renderer/features/" + file, "featureCall")) {
    const [, , name, payload] = call.arguments
    const routes = name!.includes("prefix") ? ["baseline-upgrades", "custom-baselines", "standards"] : [workflow]
    for (const route of routes) {
      const action = evaluate(name!, { prefix: route === "standards" ? "standard-" : "" })
      const body = payload ? evaluate(payload, featureState) : {}
      add("/api/" + route, intune, evaluate(featureBody, { body, action }))
    }
  }
}

for (const [file, kind] of [["ReviewDeploy", "deploy"], ["ReviewDeploy", "fix"], ["ManageAssignments", "assign"], ["DeployPanel", "undo"]] as const) {
  const body = calls("renderer/components/oib/" + file + ".tsx", "oibRequest").find(call => call.arguments[0]?.includes('"oib-' + kind + '"'))!.arguments[0]!
  add("/api/oib", intune, evaluate(body, { target: tenant, kind, deployItem: Object, assignment: {}, specFor: Object,
    assignmentTargets: Object, reviewed: new Map(), index: 0, backupRequest: {}, existingPolicyAction: "skip", spec: null, approval: false }))
}
direct("portal/hooks/dashboard/useDashboardStats.ts", "/api/list-backups", "any")
direct("portal/hooks/dashboard/useDashboardStats.ts", "/api/drift-scan", "any")
direct("portal/app/portal/tenants/page.tsx", "/api/detect-drifts", "any", { bulkTenantIds: [tenantId, peer] })
direct("renderer/components/oib/approvals.tsx", "/api/restore-backup", intune)
for (const call of calls("renderer/lib/drift-jobs.tsx", "request")) {
  add("/api/drift-scan", "any", evaluate(call.arguments[0]!, { pair: {}, tenant: tenantId, job: { tenantId, jobId: runId } }))
}
for (const call of calls("portal/app/portal/backup/page.tsx", "call")) {
  const route = evaluate(call.arguments[0]!)
  add(route, route.endsWith("preview") ? intune : "any", evaluate(call.arguments[1]!, {
    credentials: { ...credentials, backupId }, paths: [backupId + "/AutopilotDevices/one.json"],
  }))
}
const cisFile = "renderer/features/cis-hub/FrameworkDetail.tsx"
const cis = { ...featureState, CIS_BENCHMARKS_ID: "cis-benchmarks", framework: { id: "cis-benchmarks" }, pack: {}, jobId: runId, since: 0,
  benchmark: {}, level: 1, chosenReference: "ref", chosenPolicies: [], denominator: false }
direct("renderer/lib/cis-setting-names.ts", "/api/frameworks", intune, cis)
direct("renderer/features/cis-preview/CisBenchmarksPreview.tsx", "/api/frameworks", "any")
direct("renderer/features/scores/api.ts", "/api/frameworks", intune, cis)
for (const call of calls(cisFile, "request")) {
  const arg = call.arguments[0]!
  if (arg.startsWith("{ action: ")) add("/api/frameworks", arg.includes('"load-ncsc"') ? "any" : intune, evaluate(arg, cis))
}
const workspace = calls(cisFile, "request").find(call => call.arguments[0]!.includes("...extra"))!
for (const call of calls(cisFile, "workspaceRequest")) {
  for (const id of call.arguments[0]!.includes("runId") ? [runId, undefined] : [runId]) {
    const state = { ...cis, runId: id, checks: [], KEEP_NEWEST_ASSESSMENTS: 2, finding: {}, work: {}, item: { exception: {} }, items: [], form: {}, list: [] }
    const action = evaluate(call.arguments[0]!, state)
    const extra = call.arguments[1] ? evaluate(call.arguments[1], state) : {}
    const edit = /delete|save|prune|exception/.test(action)
    add("/api/frameworks", edit ? "none" : intune, evaluate(workspace.arguments[0]!, { ...state, action, extra }))
  }
}
for (const call of calls("renderer/components/oib/EarlierComparisons.tsx", "frameworkRequest")) {
  for (const format of ["pdf", "json", "csv"]) add("/api/frameworks", intune, evaluate(call.arguments[0]!, { format }))
}
for (const file of ["standards/StandardsLibrary", "custom-baselines/ComparePanel"]) direct("renderer/features/" + file + ".tsx", "/api/oib", "any")
const oibRow = { policy: { source: "policy" }, match: { tenant: { id: peer }, accepted: { id: runId } } }
const oibState = { ...featureState, platform: "windows", folders: [folder], catalog: {}, selection: {}, items: [], rows: [oibRow], row: oibRow,
  target: tenant, targetId: peer, save: true, reasonInput: "", tag: "", b: { items: [] }, retry: false, selectedId: "setting",
  page: 0, search: "", category: "", scope: null, configured: false, settingId: "setting", appId: credentials.appId }
for (const name of ["common.tsx", "ReviewDeploy.tsx", "TenantConflictPanel.tsx", "PolicyValidation.tsx", "LoadProgress.tsx", "jobs.ts",
  "OibOverview.tsx", "ExistingDeployment.tsx", "ManageAssignments.tsx", "DeployPanel.tsx", "AssignmentEditor.tsx",
  "../../pages/OibPage.tsx", "../../pages/SettingsExplorerPage.tsx", "../../features/cis-hub/useScopeNames.ts"]) {
  for (const call of calls("renderer/components/oib/" + name, "oibRequest")) {
    const arg = call.arguments[0]!
    if (/"oib-(assign|undo|deploy|fix)"/.test(arg)) continue
    const body = evaluate(arg, { ...oibState, id: arg.includes("tenantId: id") ? tenantId : runId })
    const catalog = ["oib-versions", "oib-downloads", "settings-explorer-categories", "settings-explorer-get"].includes(body.action) ||
      body.action === "settings-explorer-search" && body.configured !== true
    add("/api/oib", catalog ? "any" : intune, body)
  }
}

const settingsFile = "renderer/components/oib/PolicySettings.tsx"
for (const call of calls(settingsFile, "oibRequest")) {
  const request = evaluate(initializer(settingsFile, "request"))
  add("/api/oib", intune, evaluate(call.arguments[0]!, { ...oibState, request, source: "policy" }))
}
for (const call of calls("renderer/lib/cis-jobs.tsx", "request")) add("/api/frameworks", "any", evaluate(call.arguments[0]!))
for (const call of calls(cisFile, "saveInMain")) {
  if (call.arguments[0]!.startsWith("{")) add("/api/frameworks", intune, evaluate(call.arguments[0]!, cis))
}
const mcp = calls("main/mcp/tools.ts", "dispatch").find(call => call.arguments.some(arg => arg.includes('mcpOp: "approval_status"')))!
add("/api/mcp/action-tools", intune, { ...credentials, ...evaluate(mcp.arguments.at(-1)!, { ids: ["intune"] }) })

const ipc = calls("preload/index.ts", "invoke").filter(call => /^"(appSources:|auth:savedDirectoryRestores)/.test(call.arguments[0]!)).map(call => {
  const [channel, ...args] = call.arguments.map(arg => evaluate(arg, { tenant: tenantId, source: {}, target: peer, appId: peer,
    selection: {}, name: "App", settingsHash: "hash", scriptId: runId }))
  const scope: Scope = channel === "auth:savedDirectoryRestores" ? entra :
    /^appSources:(capture|export|openFolder|downloadScript)$/.test(channel) ? "none" :
    /^appSources:(restore|restoreReview|loadRestoreSettings|assignments|details|printDetails|apps|list)$/.test(channel) ? intune : "any"
  return { channel, args, scope }
})
for (const action of ["openIndex", "file", "recover", "index", "retry", "inspect", "abandon"]) {
  const offline = ["openIndex", "file", "recover"].includes(action)
  ipc.push({ channel: "backups:copies", args: [peer, { action, offline, ...(!offline && { destinationId: runId }) }], scope: "none" })
}
for (const action of ["index", "retryCopies", "discard"]) {
  ipc.push({ channel: "backups:managed", args: [tenantId, { action, destinationId: peer }], scope: "none" })
}

beforeAll(() => {
  const values = new Map([
    ["restore.directory.review." + tenantId + "." + runId, JSON.stringify({ run: { id: runId, tenant: tenantId, source: { path: directoryPath } } })],
    ["restore.approvals", JSON.stringify(["intune", "entra"].map(id => ({ id, tenantId, folder: id === intune ? folder : "Groups" })))],
    ["restore.write-journal", JSON.stringify([{ key: intune, tenant: tenantId, path: "deviceManagement/deviceConfigurations" },
      { key: entra, tenant: tenantId, path: "groups" }, { key: "unknown", tenant: tenantId, path: "newCollection" }])],
    ["restore.guarded." + tenantId, JSON.stringify({ [runId]: { version: 1, tenant: tenantId, id: runId, mappings: [],
      source: { path: configPath }, entries: [{ step: { folder: "NamedLocations" } }] } })],
  ])
  const store = { get: (key: string) => values.get(key) ?? null, set: (key: string, value: string) => values.set(key, value), delete: (key: string) => values.delete(key) }
  setRestoreApprovalStore(store)
  setRestoreJournalStore(store)
  setRestoreJournalAuthorization(async () => {})
  const offline = async () => { throw new Error("Saved-run authorization must be local") }
  setDirectoryRestoreService(new DirectoryRestoreService({ ...store, partitioned: true }, new RecoveryAccounts(store), offline, offline))
})
const scopes = [[intune], [entra], WORKLOADS] as const
const assignment = (workloads: readonly Workload[]): Assignment => ({ sid: tenantId, role: "restoreOperator", workloads })
function gateFor(assignments: Assignment[]) {
  const rights = effectiveRights(assignments, [tenantId])
  return new AccessGate({ enabled: true, mode: async () => "roles", read: async () => ({
    mode: "roles", protocolVersion: 2, schemaVersion: 3, serviceVersion: "1.0.0", account, rights,
  } as ManagedStatus), tenants: () => [tenantId], account: () => account, selection: () => ({ services: ["intune"] }), jobTenant: () => undefined })
}
const req = (row: Case) => new Request("https://desktop" + row.route, { method: "POST", body: JSON.stringify(row.body) })
function expected(scope: Scope, workloads: readonly Workload[]) {
  return scope === "any" || (scope === "both" ? workloads.length === 2 : scope !== "none" && workloads.includes(scope))
}
for (const workloads of scopes) for (const extra of [false, true]) {
  it("checks actual callers for " + workloads.join("+") + (extra ? " plus Auditor" : ""), async () => {
    const assignments = [assignment(workloads)]
    if (extra) assignments.push({ sid: tenantId, role: "auditor", workloads: WORKLOADS })
    const gate = gateFor(assignments)
    for (const row of rows) {
      const blocked = await gate.guard(req(row), undefined, {})
      expect.soft(blocked === null, row.route + " " + (row.body.action ?? row.body.approvalAction ?? "")).toBe(expected(row.scope, workloads))
    }
    for (const { channel, args, scope } of ipc) {
      const allowed = await gate.ipc(channel, args).then(() => true, () => false)
      expect.soft(allowed, channel).toBe(expected(scope, workloads))
    }
  })
}

it("filters stored lists and rejects mismatched or unavailable stored actions", async () => {
  const gate = gateFor([assignment([intune])])
  for (const [route, field] of [["/api/restore-backup", "approvalAction"], ["/api/restore-journal", "action"]] as const) {
    const row = rows.find(row => row.route === route && row.body[field] === "list")!
    const metadata: ExecutionMetadata = {}
    const list = { ...row, body: { ...row.body, refresh: false } }
    expect(await gate.guard(req(list), undefined, metadata)).toBeNull()
    const handler = route.endsWith("journal") ? await import("../src/portal/app/api/restore-journal/route") : await import("../src/portal/app/api/restore-backup/route")
    const response = await executionMetadata.run(metadata, () => handler.POST(req(list) as import("next/server").NextRequest))
    const { records } = await response.json()
    expect(records.map((record: { id?: string; key?: string }) => record.id ?? record.key)).toEqual([intune])
    const action = rows.find(item => item.route === route && item.body[field] === (route.endsWith("journal") ? "applied" : "submit"))!
    for (const id of ["entra", "unknown", "missing"]) {
      expect((await gate.guard(req({ ...action, body: { ...action.body, folder, key: id, approvalId: id } })))?.status).toBe(403)
    }
  }
  const saved = rows.find(row => row.body.action === "cancel")!
  expect((await gate.guard(req({ ...saved, body: { ...saved.body, path, selectedPolicies: [path] } })))?.status).toBe(403)
})

const grants = [[], [SENSITIVE[0]], [SENSITIVE[1]], SENSITIVE] as const
const arbitrary = ROLES.flatMap(role => scopes.flatMap(workloads => grants.map(sensitive => ({ sid: tenantId, role, workloads, sensitive }))))

it("adding any role, workload set and sensitive grant preserves effective permissions", () => {
  for (const first of arbitrary) for (const next of arbitrary) {
    const before = effectiveRights([first], [tenantId]), after = effectiveRights([first, next], [tenantId])
    for (const permission of Object.keys(before) as Permission[]) expect(can(after, permission, before[permission])).toBe(true)
  }
})

it.each(ROLES)("preserves admitted caller requests for %s after adding any assignment", role => {
  return checkAdditions(role)
})

async function checkAdditions(role: Assignment["role"]) {
  for (const workloads of scopes) {
    const base = { ...assignment(workloads), role }
    const gate = gateFor([base])
    const admitted = []
    for (const row of rows) if (!await gate.guard(req(row), undefined, {})) admitted.push(row)
    const channels = []
    for (const call of ipc) if (await gate.ipc(call.channel, call.args).then(() => true, () => false)) channels.push(call)
    for (const next of arbitrary) {
      const expanded = gateFor([base, next])
      for (const row of admitted) expect(await expanded.guard(req(row), undefined, {}), row.route).toBeNull()
      for (const { channel, args } of channels) await expanded.ipc(channel, args)
    }
  }
}
it("covers every mapped change action from these workflows", () => {
  const sent = new Set(rows.map(({ route, body }) => [route, body.approvalAction ?? body.action].filter(Boolean).join("/")))
  for (const [key, permission] of rules) {
    if (permission === "restore" && /^\/api\/(restore-|revert-|recovery-drill|oib|frameworks|baseline-upgrades|custom-baselines|standards|sync|promotion|cis-remediation)/.test(key)
      && key.split("/").length === 4) expect(sent.has(key), key).toBe(true)
  }
})

it.each(ROLES)("checks personal alert callers and watcher actions as %s", async role => {
  const gate = gateFor([{ sid: tenantId, role, workloads: WORKLOADS }])
  const config = ["push-watcher-alerts", "revoke-pause-watcher", "watcher-preflight", "get-watcher-deploy", "export-watcher-alerts", "portfolio-copy-rules"]
  const deploy = ["watcher-deploy-start", "watcher-deploy-resume", "watcher-deploy-confirm", "revoke-watcher-deploy"]
  const actions = calls("renderer/features/notifications/api.ts", "featureCall").map(call => evaluate(call.arguments[2]!))
  expect(actions).toEqual(expect.arrayContaining([...config, ...deploy, "get-status", "revoke-disable-channel", "revoke-rule", "revoke-audit-watch", "get-delivery", "retry-delivery"]))
  for (const action of actions) {
    const metadata: ExecutionMetadata = {}
    const blocked = await gate.guard(req({ route: "/api/notifications", scope: "any", body: { tenantId, action } }), undefined, metadata)
    const allowed = config.includes(action) ? role === "administrator" :
      action === "revoke-watcher-deploy" ? role === "restoreOperator" : !deploy.includes(action)
    expect(blocked === null, action).toBe(allowed)
    if (allowed) expect(metadata.historyView, action).toBeDefined()
  }
  await expect(gate.ipc("backups:saveChannels", [tenantId]).then(() => true, () => false)).resolves.toBe(role === "administrator")
})

it("requires both roles for the watcher deployment callers, including both restore workloads", async () => {
  for (const workloads of scopes) {
    const gate = gateFor([assignment(workloads), { sid: tenantId, role: "administrator", workloads: WORKLOADS }])
    for (const action of ["watcher-deploy-start", "watcher-deploy-resume", "watcher-deploy-confirm"]) {
      const blocked = await gate.guard(req({ route: "/api/notifications", scope: "any", body: { tenantId, action } }))
      expect(blocked === null, action).toBe(workloads.length === 2)
    }
  }
})
