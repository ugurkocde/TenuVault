import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createReadStream, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { MacUpdater } from "electron-updater"
import { findFile, parseUpdateInfo, resolveFiles } from "electron-updater/out/providers/Provider.js"

// CI builds both architectures concurrently. Use the app's updater to check that
// neither build overwrote the other's entries in the shared feed.
const { productName, version } = JSON.parse(readFileSync("package.json", "utf8"))
const base = new URL("https://example.invalid/")
const feedPath = "dist/latest-mac.yml"
const feed = parseUpdateInfo(readFileSync(feedPath, "utf8"), feedPath, new URL(feedPath, base))
assert.equal(feed.version, version)
const files = resolveFiles(feed, base)
const arches = ["arm64", "x64"]
const expected = arches.flatMap(arch => ["zip", "dmg"].map(ext => `${productName}-${version}-mac-${arch}.${ext}`))
assert.deepEqual(files.map(file => file.info.url).sort(), expected.sort(), "Expected both DMGs and both ZIPs in the macOS update feed")

for (const arch of arches) {
  const zip = findFile(MacUpdater.filterFilesForArch(files, arch === "arm64"), "zip", ["pkg", "dmg"])
  assert.equal(zip?.info.url, `${productName}-${version}-mac-${arch}.zip`)
}
for (const { info } of files) {
  const path = join("dist", info.url)
  assert.equal(statSync(path).size, info.size, `Incorrect size for ${path}`)
  const hash = createHash("sha512")
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  assert.equal(hash.digest("base64"), info.sha512, `Incorrect hash for ${path}`)
}
console.log("Verified the macOS update feed and installer hashes for arm64 and x64.")
