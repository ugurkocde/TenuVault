const { readdirSync, readFileSync } = require("node:fs")
const { join } = require("node:path")

function findUpdateConfigs(distDir) {
  const paths = []
  for (const entry of readdirSync(distDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const appDir = join(distDir, entry.name)
    if (entry.name.startsWith("mac")) {
      for (const app of readdirSync(appDir, { withFileTypes: true })) {
        if (app.isDirectory() && app.name.endsWith(".app")) {
          paths.push(join(appDir, app.name, "Contents", "Resources", "app-update.yml"))
        }
      }
    } else if (/^win.*-unpacked$/.test(entry.name)) {
      paths.push(join(appDir, "resources", "app-update.yml"))
    }
  }
  return paths
}

function checkAppUpdateConfig(distDir = "dist", env = process.env) {
  const paths = findUpdateConfigs(distDir)
  if (paths.length === 0) throw new Error(`${distDir}: no packaged app found`)

  const nightly = env.TENUVAULT_RELEASE_CHANNEL === "nightly"
  const expected = {
    provider: "github",
    owner: "ugurkocde",
    repo: "TenuVault",
    channel: nightly ? "nightly" : "latest",
    releaseType: nightly ? "prerelease" : "release",
  }
  for (const path of paths) {
    const config = new Map()
    for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
      const field = /^(\w+):(?:[ \t]+(.*))?$/.exec(line)
      if (field) config.set(field[1], (field[2] ?? "").trim().replace(/^("|')(.*)\1$/, "$2"))
    }
    for (const [key, value] of Object.entries(expected)) {
      const actual = config.get(key)
      if (actual !== value) {
        throw new Error(`${path}: expected ${key} to be ${value}, got ${JSON.stringify(actual) ?? "a missing field"}`)
      }
    }
    if (!config.get("updaterCacheDirName")?.trim()) {
      throw new Error(`${path}: expected a non-empty updaterCacheDirName`)
    }
    console.log(`OK: ${path}`)
  }
}

module.exports = { checkAppUpdateConfig }

if (require.main === module) {
  try {
    checkAppUpdateConfig(process.argv[2])
  } catch (error) {
    console.error(`::error::${error.message}`)
    process.exitCode = 1
  }
}
