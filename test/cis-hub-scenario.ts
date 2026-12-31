import { cisAssignmentReview } from "../src/shared/frameworks/cis-assignments"
import { randomUUID } from "node:crypto"
import { LabCheckError, labResources } from "./cis-lab-cleanup"
import { cisSettings } from "../src/main/features/change-sets/cis-settings"
import { graphCaller, type GraphCall } from "../src/portal/lib/policies/graph-restore"
import { typeForFolder, type Item } from "../src/shared/intune/registry"
import { assignmentEvidence } from "../src/shared/frameworks/evidence"
import { parsePolicies, rootMatches } from "../src/shared/frameworks/policies"
import { isGuid } from "../src/shared/security"
import { routes } from "../src/main/features/cis-remediation"
import { recheck } from "../src/main/features/cis-remediation/recheck"
import { getChangeSet } from "../src/main/features/change-sets/engine"
import { graphMessage, listAll, readCurrent } from "../src/main/features/change-sets/graph"
import { snapshotHash, writableBody, type ChangeSetRecord } from "../src/main/features/change-sets/model"
import { assessPolicySet, setCisBenchmarksPlanProvider, setInternalCisBenchmarksEnabled } from "../src/main/frameworks/service"
import { loadWorkspace, saveWorkspace, setFrameworkStore } from "../src/main/frameworks/workspaces"
import { setRestoreJournalStore } from "../src/main/storage/restore-journal"
import { call, fakeDeps } from "./feature-helpers"
import { wire } from "./feature-change-sets-fakes"

const type = typeForFolder("ConfigurationPolicies")!
const catalog = type.path
const frameworkId = "cis-benchmarks"
const reference = "synthetic 1.0"
const archive = "device_vendor_msft_policy_config_defender_allowarchivescanning"
const email = "device_vendor_msft_policy_config_defender_allowemailscanning"
const removable = "device_vendor_msft_policy_config_defender_allowfullscanremovabledrivescanning"
const loginWindow = "com.apple.loginwindow_com.apple.loginwindow"
const choice = (id: string, value: string) => ({
  "@odata.type": "#microsoft.graph.deviceManagementConfigurationChoiceSettingInstance",
  settingDefinitionId: id, choiceSettingValue: { value: id + "_" + value, children: [] },
})
const setting = (id: string, value: string): Item => ({ settingInstance: choice(id, value) })
const grouped = (showFullName: boolean, retries?: number): Item => ({ settingInstance: {
  "@odata.type": "#microsoft.graph.deviceManagementConfigurationGroupSettingCollectionInstance",
  settingDefinitionId: loginWindow, groupSettingCollectionValue: [{ children: [
    choice("com.apple.loginwindow_showfullname", String(showFullName)),
    ...(retries === undefined ? [] : [{
      "@odata.type": "#microsoft.graph.deviceManagementConfigurationSimpleSettingInstance",
      settingDefinitionId: "com.apple.loginwindow_retriesuntilhint",
      simpleSettingValue: { "@odata.type": "#microsoft.graph.deviceManagementConfigurationIntegerSettingValue", value: retries },
    }]),
  ] }],
} })

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new LabCheckError(message)
}

function requestKind(path: string, method: string) {
  const [route, query] = path.split("?")
  if (route === catalog && method === "GET") {
    const params = new URLSearchParams(query)
    return params.has("$top") ? "access" : params.has("$filter") ? "name filter" : "policy list"
  }
  if (route?.startsWith("groups")) return method + " group"
  if (route?.endsWith("/assignments") || route?.endsWith("/assign")) return method + " scope"
  if (route?.startsWith("deviceManagement/configurationPolicyTemplates")) return "template"
  return method + " policy"
}

// Graph can echo names, policy values and request metadata. Only emit
// diagnostic vocabulary and public setting identifiers from these scenarios.
const diagnosticWords = new Set(("a an and are as at be been by can cannot collection configuration contain could dependent does doesnt duplicate " +
  "error exist exists failed for found from group has have identifier in insufficient invalid is it least missing must no not occurred of on one " +
  "or permission permissions policy provided request required resource setting settings specified supported template the this to type unable " +
  "unknown valid validation value values was were with write access denied forbidden badrequest authorization privileges operation " +
  "allowed already assignment assignments conflict definition definitions device id instance instances name object parameter property target " +
  "fetch network timeout timed out connection reset aborted signal response read server closed socket disconnected parsing malformed body " +
  "com.apple.screensaver_modulename com.apple.loginwindow_showfullname com.apple.loginwindow_retriesuntilhint").split(" "))
for (const id of [archive, email, removable, loginWindow]) diagnosticWords.add(id)

export function labWriteReason(body: Item, status: number) {
  const fallback = "No safe diagnostic message"
  if (typeof (body?.error as Item | undefined)?.message !== "string") return fallback
  let message: string
  try { message = graphMessage(body, status) } catch { return fallback }
  return diagnosticMessage(message)
}

function diagnosticMessage(message: string) {
  const short = message.split(/(?:operation|activity|request|correlation)\s*id\b|https?:|url:|[\r\n]/i)[0]!.replace(/[ -]+$/, "")
  const reason = short.split(/\s+/).slice(0, 40).map(word =>
    diagnosticWords.has(word.toLowerCase().replace(/[.,:]$/, "")) ? word : "[redacted]"
  ).join(" ").replace(/(?:\[redacted\] ?)+/g, "[redacted] ").trim().slice(0, 240)
  return reason && reason !== "[redacted]" ? reason : "No safe diagnostic message"
}

export function labFailureReason(error: unknown) {
  if (error instanceof LabCheckError) return error.message
  const name = error instanceof Error ? error.constructor.name : "Unexpected failure"
  const kind = /^[A-Za-z]{1,36}Error$|^Error$|^DOMException$/.test(name) ? name : "Unexpected failure"
  return kind + ": " + diagnosticMessage(error instanceof Error ? error.message : typeof error === "string" ? error : "")
}

/** Both runs exercise the same journal, routes, live reads and ownership checks.
 * Only the transport and the wait between replication checks differ. */
export function cisScenario({ tenant: lab, token, prefix, transport, log, pause, report = console.table, deadline, steps }: {
  tenant: string
  token: string
  prefix: string
  transport: typeof fetch
  log: (line: string) => void
  pause?: (ms: number) => Promise<void>
  report?: typeof console.table
  deadline?: AbortSignal
  steps?: string
}) {
  const names = ["unrelated edit", "selected edit", "mixed bulk and choice", "gone", "blocked", "partial",
    "group collection", "double lost response", "broad refusals and lost response", "assignments and guarded delete", "group exception", "template"] as const
  const selection = steps === undefined ? null : new Set(steps.split(",").map(name => name.trim()))
  if (selection) for (const name of selection) check(names.some(valid => valid === name), "Unknown lab step. Choose from " + names.join(", "))
  const requests: { kind: string; ms: number }[] = []
  const timed: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const start = performance.now()
    const kind = requestKind(url.pathname.slice("/beta/".length) + url.search, init?.method ?? "GET")
    try { return await transport(input, init) }
    finally { requests.push({ kind, ms: performance.now() - start }) }
  }
  const metrics: { step: string; operation: string; status: string; kind: string; requests: number; ms: number }[] = []
  const reportWrites = (call: GraphCall): GraphCall => async (method, path, body, options) => {
    const result = await call(method, path, body, options)
    if (method !== "GET" && result.status >= 400) log(requestKind(path, method) + " " + result.status + ": " + labWriteReason(result.body, result.status))
    return result
  }
  const raw = reportWrites(graphCaller(token, timed))
  const journal = reportWrites(graphCaller(token, timed, { tenant: lab }))
  let cleanupGraph: GraphCall | undefined
  const run = labResources(prefix, (...args) => (cleanupGraph ?? raw)(...args), log, pause, labFailureReason)
  async function cleanup(cleanupTransport = transport) {
    cleanupGraph = reportWrites(graphCaller(token, cleanupTransport))
    await run.cleanup()
  }
  let refuseUpdate = false, loseResponse = false
  let stepName = ""
  let phase = ""
  const failed: string[] = []
  // Each case has a fresh inventory. A failed case stays in the cleanup
  // registry but cannot become a target in a later case.
  const scoped = new Set<string>()
  async function step(name: typeof names[number], scenario: () => Promise<void>) {
    if (selection && !selection.has(name)) return
    stepName = name
    phase = "setup"
    scoped.clear()
    // Each case uses its own disposable history so a full run cannot exhaust the application limit.
    saveWorkspace({ ...loadWorkspace(lab, frameworkId), history: [] })
    refuseUpdate = loseResponse = false
    try {
      deadline?.throwIfAborted()
      await scenario()
      log(name + " | ok")
    } catch (error) {
      failed.push(name)
      const reason = labFailureReason(error)
      log(name + " | failed | " + phase + " | " + reason)
    }
  }
  const deps = fakeDeps({ plans: { [lab]: "msp" }, now: () => new Date() })
  setRestoreJournalStore(deps.store)
  setFrameworkStore(deps.store)
  const { policies, owns, readOwned, emptyGroup, remove } = run
  const graph: GraphCall = async (method, path, body, options) => {
    check(!options?.version || options.version === "beta", "Unexpected API version")
    const route = path.split("?")[0]!
    if (method === "GET") {
      if (route === catalog) {
        // Keep the real list query, paging and filters. Expose only run-owned IDs to the engine.
        const result = await raw(method, path, body, options)
        if (Array.isArray(result.body.value)) result.body.value = (result.body.value as Item[]).filter(row => scoped.has(String(row.id)) && (row.name === undefined || owns(row.name)))
        return result
      }
      check(route === "groups" || route.startsWith("groups/") || route.startsWith(catalog + "/"), "Unexpected read")
      if (route.startsWith(catalog + "/")) check(scoped.has(route.split("/")[2]!), "Foreign policy read")
      return raw(method, path, body, options)
    }
    check(route === path, "Unexpected write query")
    const creating = method === "POST" && route === catalog
    if (creating) check(owns(body?.name) && !body?.assignments, "Unexpected policy creation")
    else {
      const id = route.split("/")[2]!
      check(route === catalog + "/" + id + (method === "POST" ? "/assign" : "") && ["PUT", "DELETE", "POST"].includes(method), "Unexpected write")
      check(scoped.has(id) && await readOwned(catalog, id), "Policy missing")
      if (method === "PUT") check(owns(body?.name) && !body?.assignments, "Unsafe replacement")
      if (method === "POST") {
        check(Array.isArray(body?.assignments), "Only explicit assignments allowed")
        for (const item of body.assignments as Item[]) {
          const target = item.target as Item
          check(["#microsoft.graph.groupAssignmentTarget", "#microsoft.graph.exclusionGroupAssignmentTarget"].includes(String(target["@odata.type"])), "Broad or unknown assignment refused")
          await emptyGroup(String(target.groupId))
        }
      }
    }
    if (refuseUpdate && method === "PUT") {
      refuseUpdate = false
      return { status: 400, body: { error: { code: "SimulatedRefusal" } } }
    }
    const result = await journal(method, path, body, { ...options, version: "beta", noRetry: true })
    if (result.status < 300) {
      if (creating) {
        check(isGuid(result.body.id), "No policy ID returned")
        scoped.add(result.body.id)
        run.record(catalog, result.body.id)
      }
      if (loseResponse && (creating || method === "PUT")) { loseResponse = false; throw new Error("Simulated response loss") }
    }
    return result
  }
  async function live(id: string) {
    const item = await readCurrent(graph, type, id)
    check(item && owns(item.name) && Array.isArray(item.settings) && Array.isArray(item.assignments), "Incomplete live policy")
    return item
  }
  async function inventory() {
    const result = []
    for (const id of scoped) {
      if (!policies.has(id) || !await readOwned(catalog, id)) continue
      const row = await live(id)
      result.push({ ...parsePolicies(row)[0]!, id, targeting: assignmentEvidence(row.assignments as Item[]) })
    }
    return result
  }
  // Back up exactly the disposable objects to the in-memory store before
  // reporting completion through the backup adapter used by the engine.
  wire(deps, [])
  const backupApi = deps.api
  deps.api = async (path, tenant, ...args) => {
    check(tenant === lab, "Wrong backup tenant")
    if (path === "/api/backup/start") {
      const snapshots = []
      for (const id of scoped) if (policies.has(id) && await readOwned(catalog, id)) snapshots.push(await live(id))
      deps.store.set("lab-backup-" + randomUUID(), JSON.stringify(snapshots))
    }
    return backupApi(path, tenant, ...args)
  }
  deps.graph = async tenant => { check(tenant === lab, "Wrong tenant"); return graph }
  const handlers = routes(deps)
  const post = async (action: string, body: Record<string, unknown>, expected = 200) => {
    phase = action
    const start = Date.now(), initial = requests.length
    const result = await call(handlers, "/api/cis-remediation", { action, tenantId: lab, ...body })
    if (["fix", "retry", "rollback-apply"].includes(action)) {
      const row = { step: stepName, operation: action, status: String(result.body.changeSet?.status ?? result.status) }
      const calls = requests.slice(initial)
      metrics.push({ ...row, kind: "total", requests: calls.length, ms: Date.now() - start })
      for (const kind of new Set(calls.map(call => call.kind))) {
        const entries = calls.filter(call => call.kind === kind)
        metrics.push({ ...row, kind, requests: entries.length, ms: Math.round(entries.reduce((sum, entry) => sum + entry.ms, 0)) })
      }
    }
    check(result.status === expected, action + " returned " + result.status + ", expected " + expected)
    return result.body
  }
  const policy = (name: string, settings: Item[]): Item => ({ name: prefix + name, description: "Disposable validation", platforms: "windows10", technologies: "mdm", settings })
  const templateList = async () => {
    const templates = "deviceManagement/configurationPolicyTemplates"
    const available = await listAll(raw, templates)
    for (const template of available) {
      if (template.templateFamily !== "endpointSecurityAntivirus" || !String(template.platforms).includes("windows10") || template.lifecycleState !== "active") continue
      check(typeof template.id === "string" && /^[\w-]+$/.test(template.id), "Invalid template ID")
      const rows = await listAll(raw, templates + "/" + template.id + "/settingTemplates")
      const instance = rows.map(t => t.settingInstanceTemplate as Item).find(i => i?.settingDefinitionId === archive)
      if (instance?.settingInstanceTemplateId) return { template, instance }
    }
    throw new LabCheckError("No archive choice in an active Windows antivirus template")
  }
  const seed = async (body: Item) => {
    const result = await graph("POST", catalog, body)
    check(result.status === 201, "Seed failed " + result.status)
    return String(result.body.id)
  }
  const edit = async (id: string, settings: Item[]) => {
    const result = await graph("PUT", catalog + "/" + id, writableBody(type, { ...await live(id), settings }))
    check(result.status < 300, "Intervening edit failed " + result.status)
  }
  const save = async (pack: Item[]) => {
    const parsed = parsePolicies(pack)
    const assessment = assessPolicySet({ tenantId: lab, frameworkId, policies: parsed, reference, current: await inventory() })
    const workspace = loadWorkspace(lab, frameworkId)
    workspace.history.unshift({ assessment, policies: parsed })
    saveWorkspace(workspace)
    return { runId: assessment.runId, reference, policies: parsed, findings: assessment.findings }
  }
  const plan = async (...pack: Item[]) => {
    const run = await save(pack)
    const selectedFindingKeys = run.findings.filter(f => f.status !== "Present").map(f => f.key)
    const { deployment } = await post("plan", { ...run, title: prefix + "review", selectedFindingKeys })
    return String(deployment.id)
  }
  const review = async (id: string) => {
    const { changeSet } = await post("preview", { id })
    return { id, confirm: true, contentHash: changeSet.contentHash, targetFingerprint: changeSet.targetFingerprint }
  }
  const verify = async (set: ChangeSetRecord & { id: string }) => {
    phase = "verification"
    check(set.cisCheck, "Missing comparable run")
    await recheck(deps, lab, set.id, inventory)
    check(getChangeSet(deps, lab, set.id).cisCheck?.state === "checked", "Re-check failed")
    for (const op of set.operations) {
      const r = set.results[op.key]!
      if (r.status === "verified" && op.action !== "delete") check(r.readBackHash === snapshotHash(type, await live(r.objectId!)), "Read-back hash mismatch")
    }
  }
  const fix = async (id: string) => {
    const { changeSet } = await post("fix", await review(id))
    check(changeSet.status === "applied", "Fix incomplete")
    await verify(changeSet)
    return changeSet as ChangeSetRecord
  }
  const undo = async (id: string, between?: () => Promise<void>, expected: "partial" | "uncertain" | "applied" = "applied") => {
    const preview = await post("rollback-preview", { id })
    check(!preview.acknowledgement, "Unexpected change to a created policy")
    check(!JSON.stringify(preview.operations).includes("changed since the fix"), "Untouched fix flagged as edited")
    await post("rollback-create", { id })
    const { contentHash, targetFingerprint } = await post("rollback-review", { id })
    await post("rollback-approve", { id, contentHash, targetFingerprint })
    await between?.()
    const result = await post("rollback-apply", { id, confirm: true, contentHash }, between ? 409 : 200)
    if (!between) {
      check(result.changeSet.status === expected, "Unexpected Undo result")
      await verify(result.changeSet)
    }
    return result.changeSet
  }
  // Only this run's empty groups. Never target a real user, device or broad audience.
  const createGroup = async (label: string) => {
    const displayName = prefix + label
    const result = await raw("POST", "groups", { displayName, securityEnabled: true, mailEnabled: false, mailNickname: displayName.replaceAll("-", ""), groupTypes: [] }, { noRetry: true })
    check(result.status === 201 && isGuid(result.body.id), "Group creation failed")
    run.record("groups", result.body.id)
    await run.waitForGroup(result.body.id)
    return result.body.id
  }
  const setScope = async (id: string, ids: string[]) => {
    const response = await graph("POST", catalog + "/" + id + "/assign", { assignments: ids.map(groupId => ({ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId } })) })
    check(response.status < 300, "Scope edit failed")
  }
  const original = [setting(archive, "0"), setting(email, "0")]
  const replacement = [setting(archive, "1"), setting(email, "0")]
  const other = [setting(archive, "0"), setting(email, "1")]
  const desired = policy("replacement", [setting(archive, "1")])
  // Exercise the real read-back shapes without sending invalid child
  // definitions to the lab. A switched option must never inherit children.
  const blockedSubtree = (before: Item, applied: Item, later: Item, root: string) => {
    try { cisSettings({ settings: [later] }, { settings: [before] }, [root], { settings: [applied] }) }
    catch (error) {
      check(error instanceof Error && error.message.includes(root) && error.message.includes("manually"), "Missing manual instructions")
      return
    }
    throw new LabCheckError("Ambiguous subtree was restored")
  }
  async function execute() {
    setInternalCisBenchmarksEnabled(true)
    setCisBenchmarksPlanProvider(tenant => tenant === lab ? "msp" : null)
    try {
      for (const changed of [other, replacement]) {
        await step(changed === other ? "unrelated edit" : "selected edit", async () => {
          const target = await seed(policy(stepName, original))
          const request = await review(await plan(desired))
          await edit(target, changed)
          await post("fix", request, 409)
          await edit(target, original)
          const id = await plan(desired)
          await fix(id)
          await undo(id, () => edit(target, changed === other ? [setting(archive, "1"), setting(email, "1")] : original))
          await remove(catalog, target)
        })
      }
      await step("mixed bulk and choice", async () => {
        const target = await seed(policy("original", original))
        const mixed = await plan(desired, policy("extra", [setting(removable, "1")]))
        const applied = await fix(mixed)
        check(applied.operations.length === 2, "Expected mixed bulk")
        await edit(target, [setting(archive, "1"), setting(email, "1")])
        await undo(mixed)
        const restored = await live(target)
        check(other.every(s => (restored.settings as Item[]).some(t => rootMatches(s.settingInstance!, t.settingInstance!))), "Unrelated edit lost")
        const withChild = (row: Item, child: Item) => {
          const instance = row.settingInstance as Item
          return { settingInstance: { ...instance, choiceSettingValue: { ...instance.choiceSettingValue as Item, children: [child.settingInstance!] } } }
        }
        const actual = (restored.settings as Item[]).find(row => (row.settingInstance as Item).settingDefinitionId === archive)!
        blockedSubtree(withChild(actual, original[1]!), replacement[0]!, withChild(replacement[0]!, setting(removable, "1")), archive)

        await remove(catalog, target)
      })
      for (const mode of ["gone", "blocked", "partial"] as const) {
        await step(mode, async () => {
          const target = await seed(policy("target-" + mode, original))
          const id = await plan(desired, policy(mode, [setting(removable, "1")]))
          const set = await fix(id)
          const op = set.operations.find(entry => entry.action === "create")!
          const createdId = set.results[op.key]!.objectId!
          if (mode === "gone") await remove(catalog, createdId)
          if (mode === "blocked") await edit(target, [setting(email, "1")])
          if (mode === "partial") {
            refuseUpdate = true
            await undo(id, undefined, "partial")
            await edit(target, [setting(archive, "1"), setting(email, "1")])
          }
          const preview = await post("rollback-preview", { id })
          check(preview.operations.filter((item: Item) => !item.blocked).length === 1, "Expected one safe operation")
          const result = await undo(id)
          check(result.operations.length === 1 && result.operations[0].action === (mode === "blocked" ? "delete" : "update"), "Wrong Undo subset")
          // remove() already confirmed three consecutive missing reads and
          // retired this ID. All other cases still require a live check.
          if (mode === "gone") check(!policies.has(createdId) && preview.completed?.length === 1, "Removal was not confirmed")
          else check(!await readOwned(catalog, createdId), "Undo left the created policy")
          const remaining = (await live(target)).settings as Item[]
          const expected = mode === "partial" ? other : mode === "gone" ? original : [setting(email, "1")]
          check(expected.length === remaining.length && expected.every(s => remaining.some(t => rootMatches(s.settingInstance!, t.settingInstance!))), "Undo affected an unrelated setting")
          await remove(catalog, target)
        })
      }
      await step("group collection", async () => {
        const mac = (name: string, root: Item) => ({ ...policy(name, [root]), platforms: "macOS", technologies: "mdm,appleRemoteManagement" })
        const groupPolicy = await seed(mac("grouped", grouped(false, 3)))
        const expectGroup = async (showFullName: boolean, retries: number) => {
          const root = ((await live(groupPolicy)).settings as Item[])[0]!
          check(rootMatches(grouped(showFullName, retries).settingInstance!, root.settingInstance!), "Unexpected login window choice or retry count")
          return root
        }
        // The pack specifies only the choice. The existing retry count must survive
        // both replacement and Undo, including a second review after an edit.
        const applyChoice = async () => {
          const id = await plan(mac("group-fix", grouped(true)))
          await fix(id)
          await expectGroup(true, 3)
          return id
        }
        await undo(await applyChoice())
        await expectGroup(false, 3)
        const groupFix = await applyChoice()
        await edit(groupPolicy, [grouped(true, 5)])
        const changedGroup = await expectGroup(true, 5)
        blockedSubtree(grouped(false, 3), grouped(true, 3), changedGroup, loginWindow)
        const groupPreview = await post("rollback-preview", { id: groupFix })
        check(groupPreview.operations[0]?.blocked?.includes(loginWindow) && groupPreview.operations[0].blocked.includes("manually"), "Missing manual collection recovery")
        await post("rollback-create", { id: groupFix }, 409)
        await expectGroup(true, 5)
        await edit(groupPolicy, [grouped(true, 3)])
        await undo(groupFix)
        await expectGroup(false, 3)
        await remove(catalog, groupPolicy)
      })
      await step("double lost response", async () => {
        const target = await seed(policy("double-loss", original))
        const restored = async () => {
          const settings = (await live(target)).settings as Item[]
          return settings.length === original.length && original.every(expected => settings.some(actual =>
            rootMatches(expected.settingInstance!, actual.settingInstance!)))
        }
        const request = await review(await plan(desired))
        loseResponse = true
        const lost = await post("fix", request)
        check(!loseResponse && lost.changeSet.status === "uncertain", "Expected an uncertain replacement")
        await verify(lost.changeSet)
        loseResponse = true
        const rollback = await undo(request.id, undefined, "uncertain")
        check(!loseResponse && await restored(), "Undo did not restore the original settings")
        const start = requests.length
        const refused = await post("retry", request, 409)
        check(refused.error.includes("Reconcile the undo first"), "Missing Undo guidance")
        check(await restored(), "Retry repeated the replacement")
        const reconciled = await post("rollback-apply", { id: request.id, contentHash: rollback.contentHash, confirm: true })
        check(reconciled.changeSet.status === "applied", "Undo could not reconcile")
        await verify(reconciled.changeSet)
        await post("retry", request, 409)
        check(!requests.slice(start).some(row => row.kind === "PUT policy"), "Retry sent another write")
        await remove(catalog, target)
      })
      await step("broad refusals and lost response", async () => {
        const pack = policy("retry", [setting(archive, "1")])
        const created = await plan(pack)
        const request = await review(created)
        for (const audience of ["allDevices", "allUsers"]) await post("fix", { ...request, assignment: { [audience]: true }, assignmentTitle: "Scope" }, 400)
        loseResponse = true
        const lost = await post("fix", request)
        check(lost.changeSet.status === "uncertain" && !loseResponse, "Lost response was not preserved")
        await verify(lost.changeSet)
        const retried = await post("retry", request)
        check(retried.changeSet.status === "applied" && (await inventory()).length === 1, "Duplicate or unresolved create")
        const policyId = String(retried.changeSet.results["op-1"].objectId)
        check(retried.changeSet.results["op-1"].readBackHash === snapshotHash(type, await live(policyId)), "Create hash mismatch")
        await remove(catalog, policyId)
      })
      await step("assignments and guarded delete", async () => {
        const pack = policy("scope", [setting(archive, "1")])
        const a = await createGroup("pilot")
        const b = await createGroup("exclude")
        const created = await plan(pack)
        const applied = await fix(created)
        const policyId = applied.results["op-1"]!.objectId!
        const assign = async (include: string[], exclude: string[] = []) => {
          const { runId, findings } = await save([pack])
          const context = { policyId, findingKey: findings[0]!.key, runId }
          const { base } = await post("assignment-scope", context)
          const { deployment } = await post("assignment-plan", { ...context, base, assignmentTitle: "Pilot", assignment: { deviceGroups: include.map(id => ({ id })), excludeDeviceGroups: exclude.map(id => ({ id })) } })
          return String(deployment.id)
        }
        const stale = await review(await assign([a]))
        await setScope(policyId, [b])
        await post("fix", stale, 409)
        await setScope(policyId, [])
        const first = await assign([a])
        await fix(first)
        const second = await assign([b])
        await fix(second)
        check(((await live(policyId)).assignments as Item[]).length === 2, "Existing group lost")
        await undo(second)
        await undo(first)
        const excluded = await assign([a], [b])
        await fix(excluded)
        const changed = await post("rollback-preview", { id: created })
        check(changed.acknowledgement && changed.assignmentNames?.[a] && changed.assignmentNames?.[b], "Assigned delete lacks group names or acknowledgement")
        await post("rollback-create", { id: created }, 409)
        await undo(excluded)
        await edit(policyId, [setting(archive, "0")])
        const edited = await post("rollback-preview", { id: created })
        check(edited.acknowledgement && edited.operations[0]?.diff.length, "Edited deletion lacked a diff")
        await post("rollback-create", { id: created, acknowledged: changed.acknowledgement }, 409)
        await post("rollback-create", { id: created, acknowledged: edited.acknowledgement })
        const deletion = await post("rollback-review", { id: created })
        await post("rollback-approve", { id: created, contentHash: deletion.contentHash, targetFingerprint: deletion.targetFingerprint })
        await setScope(policyId, [a])
        await post("rollback-apply", { id: created, contentHash: deletion.contentHash, confirm: true }, 409)
        check(await readOwned(catalog, policyId), "Changed policy was deleted")
        await remove(catalog, policyId)
      })
      await step("group exception", async () => {
        const include = await createGroup("general")
        const exclude = await createGroup("exception")
        const generalId = await seed(policy("general", replacement))
        const exceptionId = await seed(policy("exception", original))
        const extraId = await seed(policy("unassigned", original))
        const unassigned = await save([desired])
        check(cisAssignmentReview(unassigned.findings[0]!)?.state === "unassigned", "Unassigned conflict not recognized")
        await setScope(generalId, [include])
        await setScope(exceptionId, [include])
        const overlap = await save([desired])
        check(cisAssignmentReview(overlap.findings[0]!)?.state === "sharedTarget", "Shared target not recognized")
        await setScope(exceptionId, [exclude])
        const unknown = await save([desired])
        check(cisAssignmentReview(unknown.findings[0]!)?.state === "unknown", "Different groups assumed disjoint")
        const result = await graph("POST", catalog + "/" + generalId + "/assign", { assignments: [
          { target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId: include } },
          { target: { "@odata.type": "#microsoft.graph.exclusionGroupAssignmentTarget", groupId: exclude } },
        ] })
        check(result.status < 300, "Exclusion failed")
        const assessed = await save([desired])
        const finding = assessed.findings[0]!
        check(finding.status === "Different" && cisAssignmentReview(finding)?.state === "excludedGroup", "Exclusion pattern not recognized")
        const request = { ...assessed, title: prefix + "group exception", selectedFindingKeys: [finding.key] }
        await post("plan", request, 400)
        await post("plan", { ...request, replaceTargets: { [finding.key]: [generalId] } }, 400)
        const { deployment } = await post("plan", { ...request, replaceTargets: { [finding.key]: [extraId] } })
        const before = snapshotHash(type, await live(exceptionId))
        const applied = await fix(deployment.id)
        check(applied.operations.length === 1 && applied.operations[0]?.targetId === extraId, "Unexpected target")
        check(snapshotHash(type, await live(exceptionId)) === before, "Intentional exception overwritten")
        await undo(deployment.id)
        check(snapshotHash(type, await live(exceptionId)) === before, "Undo overwrote exception")
      })
      await step("template", async () => {
        // Resolve the current Windows antivirus template and instance IDs from
        // the lab catalog. A missing template fails this case, never substitutes
        // an ordinary Settings Catalog PUT.
        const { template, instance } = await templateList()
        const value = instance.choiceSettingValueTemplate as Item
        check(value?.settingValueTemplateId, "Template value ID missing")
        const templatePolicy = (v: string) => ({ ...policy("template", [{ settingInstance: {
          ...choice(archive, v), settingInstanceTemplateReference: { settingInstanceTemplateId: instance.settingInstanceTemplateId! },
          choiceSettingValue: { ...choice(archive, v).choiceSettingValue, settingValueTemplateReference: { settingValueTemplateId: value.settingValueTemplateId!, useTemplateDefault: false } },
        } }]), templateReference: { templateId: template.id! }, technologies: template.technologies! })
        const templateId = await seed(templatePolicy("0"))
        const templateFix = await plan(templatePolicy("1"))
        await fix(templateFix)
        await undo(templateFix)
        check(((await live(templateId)).templateReference as Item).templateId === template.id, "Template binding changed")
      })
    } finally {
      setInternalCisBenchmarksEnabled(null)
      setCisBenchmarksPlanProvider(null)
      report(metrics)
    }
    if (failed.length) throw new Error("Lab steps failed: " + failed.join(", "))
  }
  return { run: execute, cleanup, metrics }
}
