import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { gunzipSync } from "node:zlib"
import { acquireToken, buildCatalog, catalogStats, GENERIC_GROUP_NAME, graphCollection, GRAPH, settingName, slimCatalog, writeCatalog } from "./settings-catalog.mjs"

const noSleep = async () => {}
const json = (body, init) => new Response(JSON.stringify(body), init)

test("names a definition like the app's Graph lookup, using the first keyword for the generic group name", () => {
  assert.equal(settingName({ displayName: " Allow Telemetry " }), "Allow Telemetry")
  assert.equal(settingName({ displayName: GENERIC_GROUP_NAME, keywords: [" ", "System Policy Control"] }), "System Policy Control")
  assert.equal(settingName({ displayName: GENERIC_GROUP_NAME }), "")
  assert.equal(settingName({}), "")
})

test("slims definitions to sorted names, descriptions, used categories and option labels in Graph's order", () => {
  const categories = [
    { id: "root", displayName: "Defender", parentCategoryId: "00000000-0000-0000-0000-000000000000" },
    { id: "child", displayName: "Network", parentCategoryId: "root" },
    { id: "loop", displayName: "Loop", parentCategoryId: "loop" },
    { id: "unused", displayName: "Unused", parentCategoryId: "root" },
    { id: "nameless", displayName: " " },
  ]
  const definitions = [
    { id: "b_setting", displayName: "Block", description: "Block", categoryId: "child", options: [{ itemId: "b_setting_1", displayName: "Enabled" }, { itemId: "b_setting_0", displayName: "Disabled" }, { itemId: "x", displayName: "" }] },
    { id: "a_setting", displayName: "Allow", description: "Line one\r\n      Line  two\n\n\n\nNext", categoryId: "loop" },
    { id: "c_setting", displayName: "Other", categoryId: "nameless" },
    { id: "d_group", displayName: GENERIC_GROUP_NAME },
    { id: "e_options", displayName: GENERIC_GROUP_NAME, options: [{ itemId: "e_options_1", displayName: "On" }] },
    { displayName: "No id" },
  ]
  const catalog = slimCatalog(definitions, categories)
  assert.deepEqual(catalog, {
    format: 1,
    locale: "en-US",
    categories: { child: { n: "Network", p: "root" }, loop: { n: "Loop" }, root: { n: "Defender" } },
    settings: {
      a_setting: { n: "Allow", d: "Line one\nLine two\n\nNext", c: "loop" },
      b_setting: { n: "Block", c: "child", o: { b_setting_1: "Enabled", b_setting_0: "Disabled" } },
      c_setting: { n: "Other" },
      e_options: { o: { e_options_1: "On" } },
    },
  })
  assert.deepEqual(Object.keys(catalog.settings), ["a_setting", "b_setting", "c_setting", "e_options"])
  assert.deepEqual(Object.keys(catalog.settings.b_setting.o), ["b_setting_1", "b_setting_0"])
  assert.equal(JSON.stringify(slimCatalog([...definitions].reverse(), [...categories].reverse())), JSON.stringify(catalog))
})

test("writes the gzipped catalog with a meta file that verifies it", () => {
  const dir = mkdtempSync(join(tmpdir(), "settings-catalog-"))
  try {
    const catalog = slimCatalog([{ id: "a", displayName: "A", categoryId: "c" }], [{ id: "c", displayName: "C" }])
    const meta = writeCatalog(dir, catalog, "2025-01-02T03:04:05.000Z")
    const gzip = readFileSync(join(dir, "v1", "en-US", "catalog.json.gz"))
    assert.deepEqual(JSON.parse(gunzipSync(gzip).toString("utf8")), catalog)
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "v1", "en-US", "meta.json"), "utf8")), meta)
    assert.deepEqual(meta, {
      format: 1, locale: "en-US", generatedAt: "2025-01-02T03:04:05.000Z", file: "catalog.json.gz",
      sha256: createHash("sha256").update(gzip).digest("hex"), size: gzip.length, settings: 1, categories: 1,
    })
    assert.match(readFileSync(join(dir, "README.md"), "utf8"), /Do not edit/)
    assert.equal(writeCatalog(dir, catalog, "2026-01-01T00:00:00.000Z").sha256, meta.sha256)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("reads every page of a Graph collection and retries throttling", async () => {
  const calls = []
  const sleeps = []
  const answers = [
    json({ error: "throttled" }, { status: 429, headers: { "retry-after": "3" } }),
    json({ value: [{ id: "1" }], "@odata.nextLink": `${GRAPH}/deviceManagement/configurationSettings?$skiptoken=2` }),
    json({}, { status: 503 }),
    json({ value: [{ id: "2" }, { id: "3" }] }),
  ]
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), auth: init.headers.authorization, language: init.headers["accept-language"] })
    return answers.shift()
  }
  const result = await graphCollection("deviceManagement/configurationSettings", { token: "t", fetchImpl, sleep: async (ms) => { sleeps.push(ms) } })
  assert.deepEqual(result.items, [{ id: "1" }, { id: "2" }, { id: "3" }])
  assert.equal(result.pages, 2)
  assert.deepEqual(sleeps, [3000, 2000])
  assert.deepEqual(calls.map((call) => call.url), [
    `${GRAPH}/deviceManagement/configurationSettings`,
    `${GRAPH}/deviceManagement/configurationSettings`,
    `${GRAPH}/deviceManagement/configurationSettings?$skiptoken=2`,
    `${GRAPH}/deviceManagement/configurationSettings?$skiptoken=2`,
  ])
  assert.ok(calls.every((call) => call.auth === "Bearer t" && call.language === "en-US"))
})

test("does not send the token to a next page link outside Graph, and reports other failures", async () => {
  await assert.rejects(
    graphCollection("x", { token: "t", fetchImpl: async () => json({ value: [], "@odata.nextLink": "https://example.com/steal" }), sleep: noSleep }),
    /unexpected next page link/,
  )
  await assert.rejects(
    graphCollection("deviceManagement/configurationSettings", { token: "t", fetchImpl: async () => new Response("Forbidden by policy", { status: 403 }), sleep: noSleep }),
    /GET \/beta\/deviceManagement\/configurationSettings answered HTTP 403: Forbidden by policy/,
  )
})

test("builds the catalog from categories and definitions", async () => {
  const fetchImpl = async (url) => String(url).endsWith("configurationCategories")
    ? json({ value: [{ id: "c", displayName: "C" }] })
    : json({ value: [{ id: "s", displayName: "S", categoryId: "c" }] })
  const { catalog, graphBytes } = await buildCatalog({ token: "t", fetchImpl, sleep: noSleep })
  assert.deepEqual(catalog.settings, { s: { n: "S", c: "c" } })
  assert.ok(graphBytes > 0)
  const stats = catalogStats(catalog, graphBytes)
  assert.equal(stats.settings, 1)
  assert.ok(stats.namesOnly.json < stats.full.json)
})

test("signs in with a client secret, or with a GitHub federated credential", async () => {
  const requests = []
  const fetchImpl = async (url, init) => {
    requests.push({ url: String(url), init })
    if (String(url).startsWith("https://actions.example")) return json({ value: "github-jwt" })
    return json({ access_token: "graph-token" })
  }
  const base = { SETTINGS_CATALOG_TENANT_ID: "contoso.onmicrosoft.com", SETTINGS_CATALOG_CLIENT_ID: "client" }
  assert.equal(await acquireToken({ ...base, SETTINGS_CATALOG_CLIENT_SECRET: "secret" }, fetchImpl), "graph-token")
  assert.equal(requests[0].url, "https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/token")
  const secretForm = requests[0].init.body
  assert.equal(secretForm.get("client_secret"), "secret")
  assert.equal(secretForm.get("scope"), "https://graph.microsoft.com/.default")

  requests.length = 0
  assert.equal(await acquireToken({ ...base, ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.example/token?x=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req" }, fetchImpl), "graph-token")
  assert.equal(new URL(requests[0].url).searchParams.get("audience"), "api://AzureADTokenExchange")
  assert.equal(requests[0].init.headers.authorization, "Bearer req")
  assert.equal(requests[1].init.body.get("client_assertion"), "github-jwt")
  assert.equal(requests[1].init.body.has("client_secret"), false)
})

test("refuses to sign in without credentials and reports the sign-in error", async () => {
  await assert.rejects(acquireToken({}), /SETTINGS_CATALOG_TENANT_ID/)
  await assert.rejects(acquireToken({ SETTINGS_CATALOG_TENANT_ID: "t/../x", SETTINGS_CATALOG_CLIENT_ID: "c", SETTINGS_CATALOG_CLIENT_SECRET: "s" }), /tenant ID or domain/)
  await assert.rejects(acquireToken({ SETTINGS_CATALOG_TENANT_ID: "t", SETTINGS_CATALOG_CLIENT_ID: "c" }), /CLIENT_SECRET/)
  const denied = async () => json({ error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret.\r\nTrace ID: x" }, { status: 401 })
  await assert.rejects(
    acquireToken({ SETTINGS_CATALOG_TENANT_ID: "t", SETTINGS_CATALOG_CLIENT_ID: "c", SETTINGS_CATALOG_CLIENT_SECRET: "s" }, denied),
    /Sign-in failed with HTTP 401 \(invalid_client: AADSTS7000215: Invalid client secret.\)/,
  )
})
