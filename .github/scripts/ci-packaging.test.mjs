import assert from "node:assert/strict"
import test from "node:test"
import { requiresPackaging, requiresSetupVideos } from "./ci-packaging.mjs"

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

test("installer, setup and video tooling changes require setup videos", () => {
  for (const path of ["tools/setup-videos/cli.mjs", "build/icon.png", "resources/New-TenuVaultDesktopApp.ps1", "native/mcp-bridge/main.go", "electron-builder.config.cjs", "electron-builder.lab.config.cjs", ".github/workflows/ci.yml", ".github/actions/setup-videos-env/action.yml", "docs-site/src/lib/walkthrough-embed.mjs", "docs-site/src/styles/custom.css", ".github/scripts/ci-packaging.mjs"]) {
    assert.equal(requiresSetupVideos(["src/main/index.ts", path]), true, path)
  }
})

test("app, dependency and docs changes skip setup videos", () => {
  assert.equal(requiresSetupVideos(["src/renderer/pages/McpPage.tsx", "test/renderer-hooks/mcp-page.test.ts", "package.json", "package-lock.json", "docs-site/src/content/docs/mcp.md", "README.md"]), false)
  assert.equal(requiresSetupVideos([]), false)
})
