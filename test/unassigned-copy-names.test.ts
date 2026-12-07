import { afterEach, expect, it, vi } from "vitest"
import { routes } from "../src/main/features/custom-baselines"
import { handleOib, setOibStore } from "../src/main/oib/service"
import { resetOibSource } from "../src/main/oib/source"
import { matchesTenantPolicyName } from "../src/shared/intune/policy-name"
import { FakeTenant, setting, wire } from "./feature-change-sets-fakes"
import { call, fakeDeps, fakeOibSources, TENANT_A, TENANT_B } from "./feature-helpers"
import { memoryStore } from "./helpers"

const commit = "a".repeat(40)
const name = "Win - OIB - SC - Test - v3.8"
const source = "WINDOWS/IntuneManagement/SettingsCatalog/Test.json"
const snapshot = {
  "@odata.type": "#microsoft.graph.deviceManagementConfigurationPolicy",
  name, platforms: "windows10", technologies: "mdm", settings: [setting("scan", "scan_1")],
}
const existingPolicyAction = "new-unassigned"

afterEach(() => {
  vi.unstubAllGlobals()
  setOibStore(null)
  resetOibSource()
})

it.each([
  {
    path: "OIB",
    check: async (tenant: FakeTenant, clashName: string) => {
      const targetId = "55555555-5555-5555-5555-555555555555"
      tenant.addPolicy({ id: targetId, name: name.replace("v3.8", "v3.7"), settings: [setting("scan", "scan_2")] })
      const graph = tenant.graph(false)
      const graphRoot = "https://graph.microsoft.com/beta/"
      setOibStore(memoryStore())
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith("/commits/main")) return Response.json({ sha: commit, commit: { committer: { date: "2026-09-01T00:00:00Z" } } })
        if (url.includes("/git/trees/")) return Response.json({ truncated: false, tree: [{ type: "blob", path: source }] })
        if (url.startsWith("https://raw.githubusercontent.com/")) return Response.json(snapshot)
        if (url.includes("oauth2")) return Response.json({ access_token: "test" })
        if (url.startsWith(graphRoot)) {
          const method = init?.method ?? "GET"
          if (method !== "GET" && method !== "POST") throw new Error(`Unexpected Graph method: ${method}`)
          const result = await graph(method, url.slice(graphRoot.length), init?.body ? JSON.parse(String(init.body)) : undefined)
          return Response.json(result.body, { status: result.status })
        }
        throw new Error(`Unexpected request: ${url}`)
      })
      await handleOib({ action: "oib-source" })
      const request = {
        tenantId: TENANT_A, appId: TENANT_B, platform: "windows", commit, backup: { mode: "none" },
        existingPolicyAction, items: [{ source, mode: "update", targetId }],
      }
      const review = await handleOib({ ...request, action: "oib-review-update" })
      const run = await handleOib({ ...request, action: "oib-deploy" })
      const reason = `An unassigned copy named ${clashName} already exists`
      expect(run).toMatchObject({ created: [], updated: [], failed: [], skipped: [{ name, reason }] })
      expect(review).toEqual({ reviews: [], skipped: [{ source, reason }] })
    },
  },
  {
    path: "custom baselines",
    check: async (tenant: FakeTenant) => {
      const deps = fakeDeps()
      wire(deps, [tenant])
      const sources = fakeOibSources([{
        platform: "windows", commit, reference: "v3.8", source: "", license: "GPL-3.0",
        items: [{ folder: "ConfigurationPolicies", name, source, snapshot }],
      }])
      const api = routes(deps, { ...sources, ncsc: async () => ({ reference: "", policies: [] }) })
      const post = (body: Record<string, unknown>) => call(api, "/api/custom-baselines", { tenantId: TENANT_A, ...body })
      const customized = await post({ action: "customize", platform: "windows", commit, name: "Contoso Windows" })
      expect(customized.status).toBe(200)
      const deployment = await post({ action: "deploy", id: customized.body.baseline.id, existingPolicyAction })
      expect(deployment.status).toBe(409)
      expect(deployment.body.error).toContain("A tenant policy already has this exact name, so a new copy would duplicate it.")
      expect((await post({ action: "list" })).body.deployments).toEqual([])
    },
  },
])("$path prevents an unassigned copy with a case-only name clash", async ({ check }) => {
  const tenant = new FakeTenant(TENANT_A)
  const clashName = name.toLowerCase()
  tenant.addPolicy({ name: clashName, settings: [setting("scan", "scan_2")] })
  await check(tenant, clashName)
  expect(tenant.writeCount()).toBe(0)
})

it.each([
  { excludeId: undefined, matches: true },
  { excludeId: "OTHER-ID", matches: true },
  { excludeId: "SAME-ID", matches: false },
])("matches a case-only name clash with excluded ID $excludeId: $matches", ({ excludeId, matches }) => {
  expect(matchesTenantPolicyName({ id: "same-id", name: name.toLowerCase() }, name, excludeId)).toBe(matches)
})
