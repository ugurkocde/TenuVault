import { randomUUID } from "node:crypto"
import { describe, it } from "vitest"
import { graphCaller, type GraphCall } from "../src/portal/lib/policies/graph-restore"
import { typeForFolder, type Item } from "../src/shared/intune/registry"
import { assignmentEvidence } from "../src/shared/frameworks/evidence"
import { parsePolicies, rootMatches } from "../src/shared/frameworks/policies"
import { isGuid } from "../src/shared/security"
import { routes } from "../src/main/features/cis-remediation"
import { recheck } from "../src/main/features/cis-remediation/recheck"
import { getChangeSet } from "../src/main/features/change-sets/engine"
import { getOne, listAll, readCurrent } from "../src/main/features/change-sets/graph"
import { snapshotHash, writableBody, type ChangeSetRecord } from "../src/main/features/change-sets/model"
import { assessPolicySet, setCisBenchmarksPlanProvider, setInternalCisBenchmarksEnabled } from "../src/main/frameworks/service"
import { loadWorkspace, saveWorkspace, setFrameworkStore } from "../src/main/frameworks/workspaces"
import { setRestoreJournalStore } from "../src/main/storage/restore-journal"
import { call, fakeDeps } from "./feature-helpers"
import { wire } from "./feature-change-sets-fakes"

const enabled = !process.env.CI && !process.env.GITHUB_ACTIONS && process.env.TENUVAULT_CIS_LAB === "isolated-write"
const lab = "ffc10f05-e837-4803-81b1-7c4dee678c2a"
const type = typeForFolder("ConfigurationPolicies")!
const catalog = type.path
const frameworkId = "cis-benchmarks"
const reference = "synthetic 1.0"
const archive = "device_vendor_msft_policy_config_defender_allowarchivescanning"
const email = "device_vendor_msft_policy_config_defender_allowemailscanning"
const removable = "device_vendor_msft_policy_config_defender_allowfullscanremovabledrivescanning"
const domain = "vendor_msft_firewall_mdmstore_domainprofile"
const choice = (id: string, value: string) => ({
  "@odata.type": "#microsoft.graph.deviceManagementConfigurationChoiceSettingInstance",
  settingDefinitionId: id, choiceSettingValue: { value: id + "_" + value, children: [] },
})
const setting = (id: string, value: string): Item => ({ settingInstance: choice(id, value) })
const grouped = (logging: string, sibling: string): Item => ({ settingInstance: {
  "@odata.type": "#microsoft.graph.deviceManagementConfigurationGroupSettingCollectionInstance",
  settingDefinitionId: domain, groupSettingCollectionValue: [{ children: [
    choice(domain + "_enablelogdroppedpackets", logging), choice(domain + "_enablelogsuccessconnections", sibling),
  ] }],
} })
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function labToken() {
  const tenant = process.env.TENUVAULT_E2E_TENANT_ID?.toLowerCase()
  const token = process.env.LAB_GRAPH_TOKEN
  check(enabled && tenant === lab && token, "Missing lab-only opt-in, lab tenant or token")
  let claims: { tid?: string; exp?: number; aud?: string }
  try { claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) }
  catch { throw new Error("Cannot verify the lab token tenant") }
  check(claims.tid?.toLowerCase() === tenant && Number(claims.exp) > Date.now() / 1000 &&
    ["00000003-0000-0000-c000-000000000000", "https://graph.microsoft.com", "https://graph.microsoft.com/"].includes(claims.aud ?? ""), "Wrong or expired lab token")
  return token
}

// The default project excludes *.e2e.test.ts. Even the e2e project requires
// the independent write switch. The app's record store and backup inventory
// are restricted to this run. No tokens or policy contents are printed.
describe.skipIf(!enabled)("CIS hub isolated lab", () => {
  it("reviews, applies, verifies and undoes disposable policies", async () => {
    const token = labToken()
    const prefix = "tv-check-" + randomUUID() + "-"
    const owns = (name: unknown) => typeof name === "string" && (name.startsWith(prefix) || name.startsWith("[Baseline] " + prefix))
    const policies = new Set<string>()
    const groups = new Set<string>()
    const metrics: { operation: string; requests: number; ms: number; status: string }[] = []
    let requests = 0
    let loseResponse = false
    const transport: typeof fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input)
      check(url.origin === "https://graph.microsoft.com" && url.pathname.startsWith("/beta/"), "Outside lab Graph beta")
      requests++
      return fetch(input, { ...init, redirect: "error", signal: AbortSignal.timeout(45000) })
    }
    const deps = fakeDeps({ plans: { [lab]: "msp" }, now: () => new Date() })
    setRestoreJournalStore(deps.store)
    setFrameworkStore(deps.store)
    const raw = graphCaller(token, transport)
    const journal = graphCaller(token, transport, { tenant: lab })
    async function readOwned(collection: string, id: string) {
      check((collection === catalog ? policies : groups).has(id) && isGuid(id), "Object is outside this run")
      const result = await getOne(raw, collection + "/" + id)
      if (!result) return null
      const row = collection === catalog && result.value && typeof result.value === "object" && !Array.isArray(result.value) ? result.value : result
      check(row.id === id && owns(collection === catalog ? row.name : row.displayName), "Ownership check failed")
      return row
    }
    async function emptyGroup(id: string) {
      check(await readOwned("groups", id), "Group missing")
      const members = await raw("GET", "groups/" + id + "/members?$top=1&$select=id")
      check(members.status === 200 && Array.isArray(members.body.value) && !members.body.value.length && !members.body["@odata.nextLink"], "Group is not verifiably empty")
    }
    const graph: GraphCall = async (method, path, body, options) => {
      check(!options?.version || options.version === "beta", "Unexpected API version")
      const route = path.split("?")[0]!
      if (method === "GET") {
        if (route === catalog) {
          // Keep the real list query, paging and filters. Expose only run-owned IDs to the engine.
          const result = await raw(method, path, body, options)
          if (Array.isArray(result.body.value)) result.body.value = (result.body.value as Item[]).filter(row => policies.has(String(row.id)) && owns(row.name))
          return result
        }
        check(route === "groups" || route.startsWith("groups/") || route.startsWith(catalog + "/"), "Unexpected read")
        if (route.startsWith(catalog + "/")) check(policies.has(route.split("/")[2]!), "Foreign policy read")
        return raw(method, path, body, options)
      }
      check(route === path, "Unexpected write query")
      const creating = method === "POST" && route === catalog
      if (creating) check(owns(body?.name) && !body?.assignments, "Unexpected policy creation")
      else {
        const id = route.split("/")[2]!
        check(route === catalog + "/" + id + (method === "POST" ? "/assign" : "") && ["PUT", "DELETE", "POST"].includes(method), "Unexpected write")
        check(await readOwned(catalog, id), "Policy missing")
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
      const result = await journal(method, path, body, { ...options, version: "beta", noRetry: true })
      if (result.status < 300) {
        if (creating) {
          check(isGuid(result.body.id), "No policy ID returned")
          policies.add(result.body.id)
        }
        if (loseResponse && creating) { loseResponse = false; throw new Error("Simulated response loss") }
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
      for (const id of policies) {
        if (!await readOwned(catalog, id)) continue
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
        for (const id of policies) if (await readOwned(catalog, id)) snapshots.push(await live(id))
        deps.store.set("lab-backup-" + randomUUID(), JSON.stringify(snapshots))
      }
      return backupApi(path, tenant, ...args)
    }
    deps.graph = async tenant => { check(tenant === lab, "Wrong tenant"); return graph }
    const handlers = routes(deps)
    const post = async (action: string, body: Record<string, unknown>, expected = 200) => {
      const start = Date.now(), initial = requests
      const result = await call(handlers, "/api/cis-remediation", { action, tenantId: lab, ...body })
      if (["fix", "retry", "rollback-apply"].includes(action)) metrics.push({ operation: action, requests: requests - initial, ms: Date.now() - start, status: result.body.changeSet?.status ?? String(result.status) })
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
      throw new Error("No archive choice in an active Windows antivirus template")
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
    const undo = async (id: string, between?: () => Promise<void>) => {
      const preview = await post("rollback-preview", { id })
      check(!preview.acknowledgement, "Unexpected change to a created policy")
      check(!JSON.stringify(preview.operations).includes("changed since the fix"), "Untouched fix flagged as edited")
      await post("rollback-create", { id })
      const { contentHash, targetFingerprint } = await post("rollback-review", { id })
      await post("rollback-approve", { id, contentHash, targetFingerprint })
      await between?.()
      const result = await post("rollback-apply", { id, confirm: true, contentHash }, between ? 409 : 200)
      if (!between) {
        check(result.changeSet.status === "applied", "Undo incomplete")
        await verify(result.changeSet)
      }
    }
    const setScope = async (id: string, ids: string[]) => {
      const response = await graph("POST", catalog + "/" + id + "/assign", { assignments: ids.map(groupId => ({ target: { "@odata.type": "#microsoft.graph.groupAssignmentTarget", groupId } })) })
      check(response.status < 300, "Scope edit failed")
    }
    const remove = async (collection: string, id: string) => {
      if (await readOwned(collection, id)) {
        if (collection === "groups") await emptyGroup(id)
        check(await readOwned(collection, id), "Delete ownership check failed")
        const result = await raw("DELETE", collection + "/" + id, undefined, { noRetry: true })
        check(result.status < 300 || result.status === 404, "Cleanup refused")
      }
      for (let i = 0; i < 10; i++) {
        if (!await readOwned(collection, id)) {
          ;(collection === catalog ? policies : groups).delete(id)
          return
        }
        await wait(1000)
      }
      throw new Error("Deletion was not confirmed")
    }
    const left: string[] = []
    setInternalCisBenchmarksEnabled(true)
    setCisBenchmarksPlanProvider(tenant => tenant === lab ? "msp" : null)
    try {
      for (const label of ["pilot", "exclude"]) {
        const displayName = prefix + label
        const result = await raw("POST", "groups", { displayName, securityEnabled: true, mailEnabled: false, mailNickname: displayName.replaceAll("-", ""), groupTypes: [] }, { noRetry: true })
        check(result.status === 201 && isGuid(result.body.id), "Group creation failed")
        groups.add(result.body.id)
        await emptyGroup(result.body.id)
      }
      const [a, b] = [...groups] as [string, string]
      const original = [setting(archive, "0"), setting(email, "0")]
      const replacement = [setting(archive, "1"), setting(email, "0")]
      const other = [setting(archive, "0"), setting(email, "1")]
      const target = await seed(policy("original", original))
      const desired = policy("replacement", [setting(archive, "1")])
      for (const changed of [other, replacement]) {
        const request = await review(await plan(desired))
        await edit(target, changed)
        await post("fix", request, 409)
        await edit(target, original)
        const id = await plan(desired)
        await fix(id)
        await undo(id, () => edit(target, changed === other ? [setting(archive, "1"), setting(email, "1")] : original))
        await edit(target, original)
      }
      const mixed = await plan(desired, policy("extra", [setting(removable, "1")]))
      const applied = await fix(mixed)
      check(applied.operations.length === 2, "Expected mixed bulk")
      await edit(target, [setting(archive, "1"), setting(email, "1")])
      await undo(mixed)
      const restored = await live(target)
      check(other.every(s => (restored.settings as Item[]).some(t => rootMatches(s.settingInstance!, t.settingInstance!))), "Unrelated edit lost")
      await remove(catalog, target)

      const groupPolicy = await seed(policy("grouped", [grouped("false", "false")]))
      const groupFix = await plan(policy("group-fix", [grouped("true", "false")]))
      await fix(groupFix)
      await edit(groupPolicy, [grouped("true", "true")])
      await undo(groupFix)
      check(rootMatches(grouped("false", "true").settingInstance!, ((await live(groupPolicy)).settings as Item[])[0]!.settingInstance!), "Sibling lost")
      await remove(catalog, groupPolicy)

      const pack = policy("scope", [setting(archive, "1")])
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
    } finally {
      setInternalCisBenchmarksEnabled(null)
      setCisBenchmarksPlanProvider(null)
      for (const [collection, ids] of [[catalog, policies], ["groups", groups]] as const) {
        for (const id of ids) {
          try { await remove(collection, id) } catch { left.push(collection + "/" + id) }
        }
      }
      console.table(metrics)
      if (left.length) console.error("Cleanup unconfirmed for " + left.join(", "))
    }
    check(!left.length, "Lab cleanup incomplete")
  }, 1_200_000)
})
