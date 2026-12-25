import assert from "node:assert/strict"
import test from "node:test"
import { requiresEveryInstaller, requiresPackaging } from "./ci-packaging.mjs"

test("README and ignore-only PRs do not require installers", () => {
  assert.equal(requiresPackaging(["README.md", ".gitignore"]), false)
  assert.equal(requiresPackaging(["docs/assets/download-macos.svg", "docs-site/package.json"]), false)
})

test("app, dependencies, licensing assets and CI changes require installers", () => {
  for (const path of ["src/main/index.ts", "package.json", "package-lock.json", "EULA.txt", "resources/licenses/LICENSE.txt", "build/icon.png", "electron-builder.config.cjs", ".github/workflows/ci.yml", ".github/scripts/ci-packaging.mjs", "scripts/smoke.mjs", "new-build-input"]) {
    assert.equal(requiresPackaging(["README.md", path]), true, path)
  }
})

test("moving an app file into docs still requires installers", () => {
  assert.equal(requiresPackaging(["src/main/removed.ts", "docs/removed.ts"]), true)
})

test("packaging inputs build every installer", () => {
  for (const path of ["electron-builder.config.cjs", "package.json", "package-lock.json", "build/installer.nsh", "native/mcp-bridge/main.go", "scripts/build-mcp-bridge.mjs", "scripts/sign-capture-helper.cjs", "scripts/check-release-bundle.cjs", ".github/workflows/ci.yml", "EULA.txt", "resources/framework-NOTICES.txt", "resources/licenses/new.txt", "resources/mcp/x64/tenuvault-mcp.exe", "resources/settings-catalog/catalog.json", "resources/tray.png"]) {
    assert.equal(requiresEveryInstaller(["src/main/index.ts", path]), true, path)
  }
})

test("app code and tests build one Windows installer", () => {
  assert.equal(requiresEveryInstaller(["src/main/index.ts", "src/renderer/locales/de.json", "test/license.test.ts", "scripts/smoke.mjs", "resources/runbooks/Invoke-TenuVaultBackup.ps1"]), false)
})
