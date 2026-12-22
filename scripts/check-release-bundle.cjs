const { existsSync, readdirSync, readFileSync } = require("node:fs")
const { join } = require("node:path")
const { runInNewContext } = require("node:vm")

const labMarkers = /__TV_LAB_|TENUVAULT_LAB_|com\.tenuvault\.desktop\.lab|TenuVault Lab|Lab build|backup\.lab-copy-key/
const labFixture = /TV06-TEST-[a-z0-9-]+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const labVersion = /\b\d+\.\d+\.\d+-lab\b/i
// The backup schemas and setup tooling share scope names with restore. These markers belong
// only to the privileged restore adapters, temporary consent and cleanup.
const privilegedRestoreMarkers = /entra-app-metadata|entra-privileged|function directory9bIO\b|\bAppMetadataAccess\b|Application restore uses a broad permission\./
// The comment Rolldown writes before every module unless attachDebugInfo is "none".
const sourceRegion = /^\s*\/\/ ?(?:#region )?(?:\.\.\/)*(?:src|node_modules)\/\S+\.[cm]?[jt]sx?$/m
const sourceFile = /\.(?:[cm]?js|json|html|map|css)$/

function checkPrivilegedRestoreOff(contents, path) {
  if (privilegedRestoreMarkers.test(contents)) throw new Error(`Privileged Entra restore path found in bundle: ${path}`)
}

function checkReleaseBundle(root, version = require("../package.json").version) {
  if (labVersion.test(version)) throw new Error("A lab version cannot be used for a release build.")
  const main = readFileSync(join(root, "main/index.js"), "utf8")
  for (const required of ["preload/index.cjs", "renderer/index.html"]) readFileSync(join(root, required))
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !sourceFile.test(entry.name)) continue
    const path = join(entry.parentPath, entry.name)
    const contents = readFileSync(path, "utf8")
    checkPrivilegedRestoreOff(contents, path)
    if (sourceRegion.test(contents)) throw new Error(`Source file paths found in release bundle: ${path}`)
    // Dispatch checks and the stable pack snapshot in test/final-scope.test.ts enforce the stable scope.
    if (contents.includes("expanded-entra-lab-scope")) throw new Error(`Expanded Entra scope found in release bundle: ${path}`)
    if (labMarkers.test(contents) || labFixture.test(contents) || labVersion.test(contents)) throw new Error(`Lab build content found in release bundle: ${path}`)
  }
  if (process.env.TENUVAULT_RELEASE_BUILD === "1") {
    const { checkLicensePublicKey, ROTATION_LICENSE_PUBLIC_KEYS } = require("./license-public-key.ts")
    // The bundler chooses the declaration keyword.
    if (!/^(?:const|let|var) LICENSE_API_BASE = "https:\/\/www\.tenuvault\.com";$/m.test(main)) {
      throw new Error("The release bundle must contain the production license origin.")
    }
    const serialized = main.match(/^(?:const|let|var) LICENSE_PUBLIC_KEYS = JSON\.parse\(("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\);$/m)?.[1]
    const keys = serialized ? JSON.parse(runInNewContext(serialized)) : null
    if (!Array.isArray(keys) || keys.length !== ROTATION_LICENSE_PUBLIC_KEYS.length + 1 ||
        ROTATION_LICENSE_PUBLIC_KEYS.some((key, index) => key !== keys[index + 1])) {
      throw new Error("The release bundle must contain the expected license verification keys.")
    }
    checkLicensePublicKey(keys[0], true)
  }
}

// Packaging must never ship without the MCP stdio bridge that extraResources copies
// from resources/mcp/<arch>. electron-builder's beforePack calls this for every
// platform and arch (context.arch is the numeric builder-util Arch enum), so an
// arm64 installer can never silently pick up the x64 binary, or the reverse.
const MCP_BRIDGE_ARCH_BY_BUILDER_VALUE = { 0: "ia32", 1: "x64", 2: "armv7l", 3: "arm64", 4: "universal" }

// Linux and macOS share a filename. Inspect the executable itself so that
// switching targets in one checkout cannot silently ship the last build.
function bridgeMachine(bytes) {
  if (bytes.length < 64) return
  if (bytes.readUInt32LE(0) === 0xfeedfacf) {
    return { 0x01000007: "darwin/x64", 0x0100000c: "darwin/arm64" }[bytes.readUInt32LE(4)]
  }
  if (bytes.readUInt32BE(0) === 0x7f454c46 && bytes[4] === 2 && bytes[5] === 1) {
    return { 0x3e: "linux/x64", 0xb7: "linux/arm64" }[bytes.readUInt16LE(18)]
  }
  if (bytes.readUInt16LE(0) === 0x5a4d) {
    const pe = bytes.readUInt32LE(0x3c)
    if (pe + 6 <= bytes.length && bytes.readUInt32LE(pe) === 0x4550) {
      return { 0x8664: "win32/x64", 0xaa64: "win32/arm64" }[bytes.readUInt16LE(pe + 4)]
    }
  }
}

function checkMcpBridgePresent(electronPlatformName, electronArch, mcpResourcesDir = join(__dirname, "..", "resources", "mcp")) {
  // Tolerate the former (platform, resourcesDir) call shape.
  if (typeof electronArch === "string" && (electronArch.includes("/") || electronArch.includes("\\"))) {
    mcpResourcesDir = electronArch
    electronArch = undefined
  }
  const bridgeArch = typeof electronArch === "number"
    ? MCP_BRIDGE_ARCH_BY_BUILDER_VALUE[electronArch]
    : (electronArch || process.arch)
  const bridgeName = electronPlatformName === "win32" ? "tenuvault-mcp.exe" : "tenuvault-mcp"
  const file = bridgeArch && join(mcpResourcesDir, bridgeArch, bridgeName)
  if (!file || !existsSync(file)) {
    throw new Error(`The MCP stdio bridge is missing: resources/mcp/${bridgeArch}/${bridgeName}. Run node scripts/build-mcp-bridge.mjs --all-arches before packaging.`)
  }
  const machine = bridgeMachine(readFileSync(file))
  if (machine !== `${electronPlatformName}/${bridgeArch}`) {
    throw new Error(`Wrong MCP bridge for ${electronPlatformName}/${bridgeArch}: ${machine ?? "unknown binary"}. Rebuild the bridge for the target platform.`)
  }
  if (electronPlatformName === "win32" || electronPlatformName === "darwin") {
    const verifier = join(mcpResourcesDir, bridgeArch, electronPlatformName === "win32" ? "tenuvault-verify.exe" : "tenuvault-verify")
    if (!existsSync(verifier) || bridgeMachine(readFileSync(verifier)) !== machine) {
      throw new Error(`Missing or incompatible device verifier for ${machine}. Build the MCP helpers on the target operating system.`)
    }
  }
}

module.exports = { checkReleaseBundle, checkPrivilegedRestoreOff, checkMcpBridgePresent }

if (require.main === module) {
  checkReleaseBundle(process.argv[2] ?? "out")
  console.log("Release bundle contains no lab build markers or privileged Entra restore paths.")
}
