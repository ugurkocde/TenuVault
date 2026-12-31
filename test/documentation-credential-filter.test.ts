import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import * as ts from "typescript/ast"
import { API } from "typescript/sync"
import { expect, it } from "vitest"
import { safe } from "../src/main/documentation/live-entra-fields"
import { title } from "../src/main/documentation/live-intune-fields"
import { projectSections } from "../src/main/documentation/projection"
import type { Item } from "../src/shared/intune/registry"

async function project(folder: string, source: Item) {
  const { sections } = await projectSections({
    snapshots: new Map([[folder, [{ id: "test", ...source }]]]),
    groupNames: new Map(), signal: new AbortController().signal,
  })
  return sections[0]!.items[0]!
}

const name = async (displayName: string) => (await project("Apps", { displayName })).name
const keywords = ["password", "token", "secret", "key", "authorization"]
const separators = ["\u0000", "\u202e", "\ud800", "\u2028", "\u2029", "\ufffe", "\uffff"]

it.each([
  ...keywords.flatMap(word => [word + ": x", word.toUpperCase() + "  =x"]),
  "client_secret=x", "AccountKey=abc", "https://example.org", "<b>x</b>", "{x}", "a".repeat(64),
  "Bearer abc", "eyJabc.def.ghi", "-----BEGIN KEY-----",
  ...separators.flatMap(s => [`password${s}: x`, `token${s}= x`, `Bearer${s}abc`, `-----BEGIN${s}KEY-----`]),
])("withholds %j across reports", async value => {
  expect.soft(safe(value), "safe").toBe("")
  expect.soft(title(value), "title").toBe("")
  expect(await name(value)).toBe("Name withheld")
})

it.each(["Passcode policy", "Password policy", "a".repeat(63), "Policy 🔐"])("keeps %s visible", async value => {
  expect(safe(value)).toBe(value)
  expect(title(value)).toBe(value)
  expect(await name(value)).toBe(value)
})

it("preserves distinct whitespace, length and name rules", async () => {
  const value = "  A\u0000\u202e\ud800  B  "
  for (const live of [safe, title]) {
    expect(live(value)).toBe("A     B")
    expect(live("<Name>")).toBe("")
    expect(live("a ".repeat(128))).toBe("a ".repeat(128).trim())
    expect(live("a ".repeat(128) + "b")).toBe("")
  }
  expect(await name(value)).toBe("A B")
  expect(await name("A <Name>")).toBe("A <Name>")
  expect(await name("password<Name>: x")).toBe("Name withheld")
  expect(await name("Bearer<Name>abc")).toBe("Bearer<Name>abc")
  expect(await name("🔐".repeat(160))).toBe("🔐".repeat(160))
  expect(await name("🔐".repeat(512))).toBe("🔐".repeat(159) + "…")
  expect(await name("🔐".repeat(512) + "a")).toBe("Name withheld")
  expect(await name("🔐".repeat(161) + " token=x")).toBe("Name withheld")
})

it("renders only finite numbers and booleans as non-string Entra fields", () => {
  const values = [true, false, 0, -1.5, Infinity, NaN, null, {}]
  expect(values.map(safe)).toEqual(["Yes", "No", "0", "-1.5", "", "", "", ""])
  expect(values.map(title)).toEqual(values.map(() => ""))
})

it("checks identifiers for credentials without applying display text limits", async () => {
  const long = "a".repeat(64)
  const jwt = "eyJabc.def.ghi"
  expect((await project("Apps", { id: long })).id).toBe(long)
  expect((await project("Apps", { id: jwt })).id).toMatch(/^opaque-/)
  const catalog = await project("ConfigurationPolicies", {
    settings: [long, jwt].map(settingDefinitionId => ({ settingDefinitionId, simpleSettingValue: { value: 42 } })),
  })
  expect(catalog.fields.filter(f => f.setting).map(f => f.setting?.definitionId)).toEqual([long])
})

const hidden = "Value withheld"
async function settings(definition: string, value: number | boolean, marker: Item = {}) {
  const simple = { value }
  const instance = { settingDefinitionId: definition, simpleSettingValue: simple }
  const catalog = await project("ConfigurationPolicies", { settings: [
    { ...marker, settingInstance: instance },
    { settingInstance: { ...instance, ...marker } },
    { settingInstance: { ...instance, simpleSettingValue: { ...simple, ...marker } } },
  ] })
  const intent = await project("EndpointSecurityIntents", { settings: [{ definitionId: definition, value, ...marker }] })
  return {
    catalog: catalog.fields.filter(f => f.setting).map(f => f.value),
    intent: intent.fields.find(f => f.label === "Setting " + definition)?.value,
  }
}

it.each([
  "password", "passphrase", "secret", "credential", "token", "psk", "apiKey", "privateKey", "preSharedKey",
  "sharedKey", "recoveryKey", "encryptionKey", "accessKey", "masterKey", "signingKey", "connectionString",
  "passCode", "pinValue", "preShared", "certificate", "scriptContent",
])("withholds sensitive definition %s", async word => {
  for (const value of [42, false]) {
    expect.soft(await settings("policy_" + word, value)).toEqual({ catalog: [hidden, hidden, hidden], intent: hidden })
  }
})

it.each(["secret", "credential", "encrypted", "certificate", "scriptContent", "isEncrypted"])(
  "withholds %s on wrappers, instances, entries and intent rows", async kind => {
    const marker: Item = kind === "isEncrypted" ? { isEncrypted: true } : { "@odata.type": `#microsoft.graph.${kind}SettingValue` }
    for (const value of [42, false]) {
      expect.soft(await settings("policy", value, marker)).toEqual({ catalog: [hidden, hidden, hidden], intent: hidden })
    }
  },
)

it.each(["passwordMinimumLength", "tokenLifetimeMinutes", "limit"])("shows ordinary %s values", async definition => {
  for (const value of [42, false]) {
    const shown = String(value)
    expect(await settings(definition, value, { isEncrypted: false, "@odata.type": "#microsoft.graph.simpleSettingValue" }))
      .toEqual({ catalog: [shown, shown, shown], intent: shown })
  }
})

const vocabulary = /password|passphrase|passcode|pinvalue|token|secret|credential|authorization|privatekey|preshared|certificate|scriptcontent|bearer/i
const bareWord = new RegExp(`^(?:${vocabulary.source}|key|encrypted|apiKey|clientSecret|accessToken)$`, "i")

function violations(api: API, file: string, source: string) {
  using lease = api.createSourceFile(file, source)
  const tree = lease.sourceFile
  const errors: string[] = []
  function patternText(node: ts.Node): string {
    if (ts.isStringLiteral(node) || ts.isTemplateLiteralLikeNode(node) || ts.isRegularExpressionLiteral(node)) return node.text
    let text = ""
    node.forEachChild(child => { text += patternText(child) })
    return text
  }
  function visit(node: ts.Node) {
    function report(reason: string) {
      const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree))
      errors.push(`${file}:${line + 1} ${reason}`)
    }
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const path = node.moduleSpecifier
      if (path && ts.isStringLiteral(path) && /(?:mcp\/redactor|compliance\/export)$/.test(path.text)) report("direct dependency on " + path.text)
    }
    const constructor = (ts.isNewExpression(node) || ts.isCallExpression(node)) && node.expression.getText(tree) === "RegExp"
    const pattern = ts.isRegularExpressionLiteral(node) ? node : constructor && node.arguments?.[0]
    if (pattern) {
      const text = patternText(pattern)
      if (vocabulary.test(text) || text.includes("[a-z0-9+/]{64}")) report("credential pattern")
    }
    if (ts.isArrayLiteralExpression(node) && node.elements.length >= 2 &&
      node.elements.every(e => ts.isStringLiteralLikeNode(e) && bareWord.test(e.text))) report("credential word list")
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { expression, name } = node.expression
      const arg = node.arguments[0]
      if (arg && ts.isStringLiteralLikeNode(arg)) {
        if (["includes", "startsWith", "endsWith"].includes(name.text) && bareWord.test(arg.text)) report("credential comparison")
        if (name.text === "split" && ts.isStringLiteralLikeNode(expression)) {
          const words = expression.text.split(arg.text)
          if (words.length >= 2 && words.every(word => bareWord.test(word))) report("credential word list")
        }
      }
    }
    node.forEachChild(visit)
  }
  visit(tree)
  return errors
}

it("detects duplicated filters while ignoring comments and Graph vocabulary", () => {
  using api = new API()
  const fixture = [
    'import { redactMcpPayload as redact, REDACTED } from "../mcp/redactor"',
    'import { isSecretKey } from "../../shared/compliance/export"',
    '/passcode|pinvalue|privatekey|preshared|certificate|scriptcontent/i.test(definition)',
    'new RegExp("secret|credential|encrypted|certificate|scriptcontent", "i")',
    'RegExp("[a-z0-9+/]{64}")',
    'const keys = ["password", "token"]',
    'const words = new Set(["Bearer", "secret"])',
    'const split = new Set("secret token".split(" "))',
    'import * as policy from "../mcp/redactor"',
    'export { redactSecrets } from "../../shared/compliance/export"',
    'import { redactSecrets } from "../../shared/compliance/export"',
    'name.includes("secret")',
    'name.startsWith("apiKey")',
    'name.endsWith("accessToken")',
    'RegExp(`password${x}`)',
    'RegExp(`${x}secret${y}`)',
    'RegExp(`${x}token`)',
    'const compound = ["apiKey", "privateKey", "clientSecret", "accessToken"]',
    'RegExp(tokenPattern)',
    'const single = ["password"]',
    'const one = "password".split(" ")',
    'new RegExp("ok" + /* password */ "other")',
    'const factors = ["password", "voice", "sms"]',
    '// /password/ and ["token"]',
    'const paths = ["passwordRequired", "passwordMinimumLength"]',
    'const modes = new Set("password voice sms".split(" "))',
  ]
  expect(violations(api, "sample.ts", fixture.join("\n"))).toEqual([
    "sample.ts:1 direct dependency on ../mcp/redactor",
    "sample.ts:2 direct dependency on ../../shared/compliance/export",
    "sample.ts:3 credential pattern",
    "sample.ts:4 credential pattern", "sample.ts:5 credential pattern",
    "sample.ts:6 credential word list", "sample.ts:7 credential word list", "sample.ts:8 credential word list",
    "sample.ts:9 direct dependency on ../mcp/redactor",
    "sample.ts:10 direct dependency on ../../shared/compliance/export",
    "sample.ts:11 direct dependency on ../../shared/compliance/export",
    "sample.ts:12 credential comparison", "sample.ts:13 credential comparison", "sample.ts:14 credential comparison",
    "sample.ts:15 credential pattern", "sample.ts:16 credential pattern", "sample.ts:17 credential pattern",
    "sample.ts:18 credential word list",
  ])
})

it("keeps credential checks in credential-filter.ts", () => {
  using api = new API()
  const root = "src/main/documentation"
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(file => file.endsWith(".ts") && file !== "credential-filter.ts")
  expect(files.flatMap(file => violations(api, file, readFileSync(join(root, file), "utf8")))).toEqual([])
})
