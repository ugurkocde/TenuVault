import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { publishFeatures } from "./feature-blob.mjs"

const pdf = "desktop/latest/tenuvault-features.pdf"
const json = "desktop/latest/features.json"
const body = (path, version) => path.endsWith(".json") ? JSON.stringify({ version }) : `/Subject (TenuVault v${version})`
const hash = text => createHash("sha256").update(text).digest("hex")

function setup(t, version, current = {}) {
  const dir = mkdtempSync(join(tmpdir(), "catalog-"))
  t.after(() => rmSync(dir, { recursive: true }))
  const assets = ["pdf", "json"].map(ext => {
    const name = `TenuVault-${version}-features.${ext}`
    const text = body(name, version)
    writeFileSync(join(dir, name), text)
    return { name, digest: `sha256:${hash(text)}` }
  })
  const objects = new Map(Object.entries(current).map(([path, held]) => [path, body(path, held)]))
  const puts = []
  const blob = {
    head: async path => objects.has(path) ? { url: `https://example.org/${path}` } : null,
    get: async path => objects.has(path) ? { blob: { etag: hash(objects.get(path)) }, stream: objects.get(path) } : null,
    put: async (path, file, options) => {
      if (objects.has(path)) assert.equal(options.ifMatch, hash(objects.get(path)))
      else assert.ok(!options.allowOverwrite)
      if (path.includes("/latest/")) assert.equal(options.cacheControlMaxAge, 60)
      puts.push(path)
      objects.set(path, readFileSync(file, "utf8"))
      return blob.head(path)
    },
  }
  const fetchImpl = async url => new Response(objects.get(new URL(url).pathname.slice(1)))
  return { assets, puts, run: () => publishFeatures(version, dir, assets, blob, fetchImpl) }
}

test("immutable files first, then the PDF and finally the JSON, including retries", async t => {
  const { puts, run } = setup(t, "0.10.0", { [pdf]: "0.9.9", [json]: "0.9.9" })
  await run()
  await run()
  assert.deepEqual(puts, ["desktop/v0.10.0/tenuvault-features.pdf", "desktop/v0.10.0/features.json", pdf, json, pdf, json])
})

test("neither alias regresses, even after an interrupted PDF update", async t => {
  for (const newer of [pdf, json]) {
    const { puts, run } = setup(t, "0.9.9", { [newer]: "0.10.0" })
    await run()
    assert.equal(puts.length, 2)
  }
})

test("an unreadable version blocks both aliases", async t => {
  const { puts, run } = setup(t, "0.9.9", { [json]: "unknown" })
  await assert.rejects(run, /invalid stable version/)
  assert.equal(puts.length, 2)
})

test("a mismatched second digest prevents every upload", async t => {
  const { assets, puts, run } = setup(t, "1.0.0")
  assets[1].digest = assets[0].digest
  await assert.rejects(run, /SHA-256/)
  assert.deepEqual(puts, [])
})

test("the release step warns and succeeds in a checkout without the builder", t => {
  const workflow = readFileSync(new URL("../workflows/release.yml", import.meta.url), "utf8")
  const script = workflow.split("id: catalog")[1].split("run: |\n")[1].split("\n      - uses:")[0]
  const cwd = mkdtempSync(join(tmpdir(), "old-release-"))
  t.after(() => rmSync(cwd, { recursive: true }))
  assert.match(execFileSync("bash", ["-euc", script], { cwd, encoding: "utf8" }), /::warning::/)
})
