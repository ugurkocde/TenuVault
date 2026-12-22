const assert = require("node:assert/strict")
const { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs")
const { tmpdir } = require("node:os")
const { dirname, join } = require("node:path")
const { checkReleaseBundle, checkPrivilegedRestoreOff, checkMcpBridgePresent } = require("./check-release-bundle.cjs")

const lab = "out-lab"
if (!["main/version.json", "main/index.js", "preload/index.cjs", "renderer/index.html"].every(file => existsSync(join(lab, file)))) {
  console.error("Lab build is missing or incomplete. Run npm run build:lab before npm run test:release-bundle.")
  process.exit(1)
}
checkReleaseBundle("out")
assert.throws(() => checkReleaseBundle("out", "0.6.0-lab.202611241530"), /lab version cannot be used/)
const version = JSON.parse(readFileSync(join(lab, "main/version.json"), "utf8"))
assert.match(version, /^\d+\.\d+\.\d+-lab\.\d{12}$/)
assert.equal(version.split("-lab.")[0], require("../package.json").version)
assert.equal(require("../electron-builder.lab.config.cjs").extraMetadata.version, version)
const labMain = readFileSync(join(lab, "main/index.js"), "utf8")
const releaseMain = readFileSync(join("out", "main/index.js"), "utf8")
assert.match(releaseMain, /const stableFolder = join\(app.getPath\("documents"\), "TenuVault Backups"\)/)
assert.match(releaseMain, /get\(LOCAL_FOLDER_KEY\) \?\? stableFolder/)
assert.match(labMain, /const labFolder = join\(app.getPath\("documents"\), "TenuVault Lab Backups"\)/)
assert.match(labMain, /get\(LOCAL_FOLDER_KEY\) \?\? labFolder/)
assert.match(labMain, /guardLabBackupWrites\(stableFolder\)/)
assert.doesNotMatch(releaseMain, /guardLabBackupWrites/)
assert.match(labMain, /TV06-TEST-[a-z0-9-]+/i)
checkPrivilegedRestoreOff(labMain, lab)
assert.throws(() => checkReleaseBundle(lab), /Lab build content found/)
const fixture = mkdtempSync(join(tmpdir(), "tv-release-guard-"))
try {
  for (const file of ["main/index.js", "preload/index.cjs", "renderer/index.html"]) {
    const path = join(fixture, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, "")
  }
  checkReleaseBundle(fixture)
  writeFileSync(join(fixture, "main/index.js"), 'const restorePack = "entra-app-metadata"')
  assert.throws(() => checkReleaseBundle(fixture), /Privileged Entra restore path found/)
  writeFileSync(join(fixture, "main/index.js"), "")
  writeFileSync(join(fixture, "renderer/index.html"), "expanded-entra-lab-scope")
  assert.throws(() => checkReleaseBundle(fixture), /Expanded Entra scope found/)
  writeFileSync(join(fixture, "renderer/index.html"), "")
  for (const comment of ["// src/main/backup/lab-folder.ts", "//#region ../node_modules/react/index.js"]) {
    writeFileSync(join(fixture, "main/index.js"), `const before = 1\n${comment}\nconst after = 2\n`)
    assert.throws(() => checkReleaseBundle(fixture), /Source file paths found/)
  }
  writeFileSync(join(fixture, "main/index.js"), "")
  for (const marker of ["backup.lab-copy-key", "__TV_LAB_BUILD__", "TENUVAULT_LAB_LICENSE_ORIGIN", "TENUVAULT_LAB_LICENSE_PUBLIC_KEY", "TV06-TEST-run-12f51c29-1e42-4e15-8079-68fb1f05535e", "tv06-test-RUN-12F51C29-1E42-4E15-8079-68FB1F05535E", "Lab build", version]) {
    writeFileSync(join(fixture, "renderer/index.html"), marker)
    assert.throws(() => checkReleaseBundle(fixture), /Lab build content found/)
  }
} finally {
  rmSync(fixture, { recursive: true, force: true })
}
const bridgeFixture = mkdtempSync(join(tmpdir(), "tv-mcp-bridge-guard-"))
try {
  assert.throws(() => checkMcpBridgePresent("darwin", "arm64", bridgeFixture), /MCP stdio bridge is missing/)
  assert.throws(() => checkMcpBridgePresent("win32", "arm64", bridgeFixture), /arm64\/tenuvault-mcp\.exe/)
  mkdirSync(join(bridgeFixture, "arm64"), { recursive: true })
  const armBridge = join(bridgeFixture, "arm64", "tenuvault-mcp")
  writeFileSync(armBridge, "")
  assert.throws(() => checkMcpBridgePresent("darwin", "arm64", bridgeFixture), /unknown binary/)
  const elf = Buffer.alloc(64)
  elf.writeUInt32BE(0x7f454c46)
  elf[4] = 2
  elf[5] = 1
  elf.writeUInt16LE(0xb7, 18)
  writeFileSync(armBridge, elf)
  checkMcpBridgePresent("linux", "arm64", bridgeFixture)
  assert.throws(() => checkMcpBridgePresent("darwin", "arm64", bridgeFixture), /Wrong MCP bridge/)
  const mach = Buffer.alloc(64)
  mach.writeUInt32LE(0xfeedfacf)
  mach.writeUInt32LE(0x01000007, 4)
  writeFileSync(armBridge, mach)
  assert.throws(() => checkMcpBridgePresent("darwin", "arm64", bridgeFixture), /darwin\/x64/)
  mach.writeUInt32LE(0x0100000c, 4)
  writeFileSync(armBridge, mach)
  assert.throws(() => checkMcpBridgePresent("darwin", "arm64", bridgeFixture), /device verifier/)
  writeFileSync(join(bridgeFixture, "arm64", "tenuvault-verify"), elf)
  assert.throws(() => checkMcpBridgePresent("darwin", "arm64", bridgeFixture), /device verifier/)
  writeFileSync(join(bridgeFixture, "arm64", "tenuvault-verify"), mach)
  checkMcpBridgePresent("darwin", "arm64", bridgeFixture)
  // An arm64 binary never satisfies an x64 package (or the reverse).
  assert.throws(() => checkMcpBridgePresent("darwin", "x64", bridgeFixture), /x64\/tenuvault-mcp/)
  assert.throws(() => checkMcpBridgePresent("win32", "x64", bridgeFixture), /x64\/tenuvault-mcp\.exe/)
  mkdirSync(join(bridgeFixture, "x64"), { recursive: true })
  const pe = Buffer.alloc(128)
  pe.writeUInt16LE(0x5a4d)
  pe.writeUInt32LE(64, 0x3c)
  pe.writeUInt32LE(0x4550, 64)
  pe.writeUInt16LE(0x8664, 68)
  writeFileSync(join(bridgeFixture, "x64", "tenuvault-mcp.exe"), pe)
  assert.throws(() => checkMcpBridgePresent("win32", "x64", bridgeFixture), /device verifier/)
  writeFileSync(join(bridgeFixture, "x64", "tenuvault-verify.exe"), pe)
  checkMcpBridgePresent("win32", "x64", bridgeFixture)
  // beforePack passes the numeric builder-util Arch enum (x64=1, arm64=3).
  checkMcpBridgePresent("win32", 1, bridgeFixture)
  checkMcpBridgePresent("darwin", 3, bridgeFixture)
} finally {
  rmSync(bridgeFixture, { recursive: true, force: true })
}
console.log("Release grep passed and rejected the built lab bundle and injected lab markers.")
