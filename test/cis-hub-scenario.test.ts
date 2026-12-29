import { randomUUID } from "node:crypto"
import { expect, it } from "vitest"
import type { GraphCall } from "../src/portal/lib/policies/graph-restore"
import type { Item } from "../src/shared/intune/registry"
import { FakeTenant } from "./feature-change-sets-fakes"
import { TENANT_A } from "./feature-helpers"
import { cisScenario, labFailureReason, labWriteReason } from "./cis-hub-scenario"

const definitions = new Set([
  "device_vendor_msft_policy_config_defender_allowarchivescanning",
  "device_vendor_msft_policy_config_defender_allowemailscanning",
  "device_vendor_msft_policy_config_defender_allowfullscanremovabledrivescanning",
  "com.apple.screensaver_com.apple.screensaver",
  "com.apple.screensaver_askforpassword",
  "com.apple.screensaver_askforpassworddelay",
  "com.apple.screensaver_modulename",
  "com.apple.loginwindow_com.apple.loginwindow",
  "com.apple.loginwindow_showfullname",
  "com.apple.loginwindow_retriesuntilhint",
])
function knownDefinitions(value: unknown): boolean {
  if (!value || typeof value !== "object") return true
  if ("settingDefinitionId" in value && !definitions.has(String(value.settingDefinitionId))) return false
  return Object.values(value).every(knownDefinitions)
}

const missingModule = "Setting group collection doesnt contain required dependent settings. Required dependent settings are com.apple.screensaver_modulename."
const refusal = () => ({ error: { code: "BadRequest", message: JSON.stringify({
  Message: missingModule + " - Operation ID (for customer support): private-operation - Activity ID: private-activity - Url: https://example.invalid/private",
  HttpHeaders: "private-header",
}) } })

function offline(failGroup = false, steps?: string) {
  const tenant = new FakeTenant(TENANT_A)
  const send = tenant.graph(false)
  const replicating = new Map<string, number>()
  const deleted = new Map<string, { row: Item; reads: number }>()
  const catalog = "deviceManagement/configurationPolicies"
  const templates = "deviceManagement/configurationPolicyTemplates"
  const template = { id: "synthetic-template", templateFamily: "endpointSecurityAntivirus", platforms: "windows10", technologies: "mdm", lifecycleState: "active" }
  const instance = { settingDefinitionId: "device_vendor_msft_policy_config_defender_allowarchivescanning", settingInstanceTemplateId: randomUUID(), choiceSettingValueTemplate: { settingValueTemplateId: randomUUID() } }
  const ok = (body: Item, status = 200) => ({ status, body })
  const graph: GraphCall = async (method, path, body) => {
    const [route, query] = path.split("?")
    const params = new URLSearchParams(query)
    const filter = params.get("$filter")
    if (method === "GET" && filter && !params.has("$skiptoken")) {
      return ok({ value: [], "@odata.nextLink": "https://graph.microsoft.com/beta/" + path + "&$skiptoken=second" })
    }
    if (route === templates && method === "GET") return ok({ value: [template] })
    if (route === templates + "/" + template.id + "/settingTemplates" && method === "GET") return ok({ value: [{ settingInstanceTemplate: instance }] })
    if (route === "groups" && method === "POST") {
      const id = randomUUID()
      const group = { ...body, id }
      tenant.groups.set(id, group)
      replicating.set(id, 0)
      return ok(group, 201)
    }
    if (route === "groups" && filter?.startsWith("id in ")) return ok({ value: [...tenant.groups.values()].filter(g => filter.includes(String(g.id))) })
    if (route!.startsWith("groups/")) {
      const id = route!.split("/")[1]!
      if (method === "DELETE") {
        const row = tenant.groups.get(id)
        if (row) deleted.set(id, { row, reads: 0 })
        return ok({}, tenant.groups.delete(id) ? 204 : 404)
      }
      const removed = deleted.get(id)
      if (removed) return ++removed.reads === 3 ? ok(removed.row) : ok({}, 404)
      const reads = replicating.get(id)
      if (reads !== undefined) {
        // First missing, then a good pair, a missing group, then missing members.
        if (reads === 5) replicating.delete(id)
        else replicating.set(id, reads + 1)
        if ([0, 3, 5].includes(reads)) return ok({}, 404)
      }
      if (route!.endsWith("/members") && tenant.groups.has(id)) return ok({ value: [] })
    }
    if (route!.startsWith(catalog) && body?.settings && !knownDefinitions(body.settings)) return ok({ error: { code: "UnknownDefinition" } }, 400)
    if (route!.startsWith(catalog) && Array.isArray(body?.settings)) {
      for (const setting of body.settings as Item[]) {
        const settingInstance = setting.settingInstance as Item | undefined
        if (settingInstance?.settingDefinitionId !== "com.apple.screensaver_com.apple.screensaver") continue
        const groups = settingInstance.groupSettingCollectionValue as Item[]
        if (!groups?.length || groups.some(group => !(group.children as Item[])?.some(child => child.settingDefinitionId === "com.apple.screensaver_modulename"))) return ok(refusal(), 400)
      }
    }
    if (failGroup && method === "POST" && route === catalog && String(body?.name).endsWith("-grouped")) return ok(refusal(), 400)
    const result = await send(method, path, body)
    if (route!.startsWith(catalog + "/") && result.status === 404) return ok({ error: { code: "BadRequest", message: "ResourceNotFound" } }, 400)
    return result
  }
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.origin !== "https://graph.microsoft.com" || !url.pathname.startsWith("/beta/")) throw new Error("Unexpected origin")
    const result = await graph(init!.method as Parameters<GraphCall>[0], url.pathname.slice(6) + url.search, init?.body ? JSON.parse(String(init.body)) : undefined)
    return new Response(result.status === 204 ? null : JSON.stringify(result.body), { status: result.status })
  }
  const lines: string[] = []
  const scenario = cisScenario({ steps, tenant: TENANT_A, prefix: "tv-check-" + randomUUID() + "-", token: "offline", transport, log: line => lines.push(line), pause: async () => {}, report: () => {} })
  return { tenant, scenario, lines, graph, deleted }
}

it("runs every isolated lab step and cleanup through the offline transport", async () => {
  const { tenant, scenario, lines, deleted } = offline()
  try { await scenario.run() } finally { await scenario.cleanup() }
  expect(tenant.policies.size).toBe(0)
  expect(tenant.groups.size).toBe(0)
  expect([...deleted.values()].map(item => item.reads)).toEqual([6, 6, 6, 6])
  expect(lines.at(-1)).toMatch(/Cleanup verified/)
  const outcomes = lines.filter(line => line.includes(" | "))
  console.log(outcomes.join("\n"))
  expect(outcomes).toEqual(["unrelated edit", "selected edit", "mixed bulk and choice", "gone", "blocked", "partial",
    "group collection", "double lost response", "broad refusals and lost response", "assignments and guarded delete", "group exception", "template"].map(step => step + " | ok"))
  const mixed = scenario.metrics.filter(row => row.step === "mixed bulk and choice" && row.operation === "fix")
  expect(mixed.find(row => row.kind === "policy list")?.requests).toBe(2)
  expect(mixed.some(row => row.kind === "name filter")).toBe(false)
  expect(mixed[0]!.requests).toBe(mixed.slice(1).reduce((sum, row) => sum + row.requests, 0))
  expect(mixed.every(row => row.ms >= 0)).toBe(true)
  console.table(mixed)
})

it("continues independent cases after a failure, cleans up and fails the run", async () => {
  const { tenant, scenario, lines } = offline(true)
  try { await expect(scenario.run()).rejects.toThrow(/failed/) } finally { await scenario.cleanup() }
  expect(lines).toContain("POST policy 400: " + missingModule)
  expect(lines.join("\n")).not.toMatch(/private|https:|Operation ID|Activity ID/)
  expect(lines).toContain("group collection | failed | setup | Seed failed 400")
  expect(lines.some(line => line.includes("template | ok"))).toBe(true)
  expect(tenant.policies.size + tenant.groups.size).toBe(0)
})

it("runs just the selected macOS case and verifies both recovery cycles", async () => {
  const { scenario, lines, tenant } = offline(false, "group collection")
  try { await scenario.run() } finally { await scenario.cleanup() }
  expect(lines.filter(line => line.includes(" | "))).toEqual(["group collection | ok"])
  const writes = tenant.calls.filter(call => call.method === "PUT")
  expect(writes).toHaveLength(6)
  expect(writes.every(call => call.body?.platforms === "macOS")).toBe(true)
  expect(writes.every(call => JSON.stringify(call.body).includes("com.apple.loginwindow_retriesuntilhint"))).toBe(true)
})

it("rejects unknown case names before starting and rejects unknown nested definitions offline", async () => {
  expect(() => offline(false, "gone,missing step")).toThrow(/Unknown/)
  const { graph } = offline()
  const response = await graph("POST", "deviceManagement/configurationPolicies", { settings: [{ settingInstance: {
    settingDefinitionId: "com.apple.screensaver_com.apple.screensaver", groupSettingCollectionValue: [{ children: [{ settingDefinitionId: "unknown" }] }],
  } }] })
  expect(response.status).toBe(400)
  expect(response.body.error).toEqual({ code: "UnknownDefinition" })
})

it("requires the screen saver module in each collection entry", async () => {
  const { graph } = offline()
  const response = await graph("POST", "deviceManagement/configurationPolicies", { settings: [{ settingInstance: {
    settingDefinitionId: "com.apple.screensaver_com.apple.screensaver",
    groupSettingCollectionValue: [{ children: [{ settingDefinitionId: "com.apple.screensaver_askforpassword" }] }],
  } }] })
  expect(response).toEqual({ status: 400, body: refusal() })
})

it("limits plain refusal messages to diagnostic words and public setting IDs", () => {
  const message = "Invalid policy name Example Private tenant@example.invalid " + TENANT_A + " https://example.invalid/details"
  expect(labWriteReason({ error: { message } }, 400)).toBe("Invalid policy name [redacted]")
})

it("reports exception classes and safe diagnostics without tenant details", () => {
  const error = new TypeError("fetch failed " + TENANT_A + " https://example.invalid/private")
  error.name = "private"
  expect(labFailureReason(error)).toBe("TypeError: fetch failed [redacted]")
  expect(labFailureReason(new Error("Group missing"))).toBe("Error: Group missing")
  expect(labFailureReason(new Error("private@example.invalid"))).toBe("Error: No safe diagnostic message")
})
