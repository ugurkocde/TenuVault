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

test("a dispatch with compare_base is checked like a pull request, without it everything runs", async () => {
  const { execFileSync } = await import("node:child_process")
  const { mkdtempSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const script = new URL("./ci-packaging.mjs", import.meta.url).pathname
  const repo = mkdtempSync(join(tmpdir(), "ci-packaging-"))
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: repo, encoding: "utf8" }).trim()
  git("init", "-q")
  writeFileSync(join(repo, "README.md"), "base\n")
  git("add", "-A")
  git("commit", "-q", "-m", "base")
  const base = git("rev-parse", "HEAD")
  mkdirSync(join(repo, "docs-site/src/data"), { recursive: true })
  writeFileSync(join(repo, "docs-site/src/data/walkthroughs.json"), "{}\n")
  git("add", "-A")
  git("commit", "-q", "-m", "docs")
  const head = git("rev-parse", "HEAD")
  const run = (env) => {
    const output = join(repo, `out-${Math.random()}`)
    writeFileSync(output, "")
    execFileSync(process.execPath, [script], { cwd: repo, env: { ...process.env, GITHUB_OUTPUT: output, ...env }, stdio: "ignore" })
    return readFileSync(output, "utf8")
  }
  assert.equal(run({ EVENT_NAME: "workflow_dispatch", BASE_SHA: base, HEAD_SHA: head }), "package_required=false\nvideos_required=false\n")
  assert.equal(run({ EVENT_NAME: "workflow_dispatch", BASE_SHA: "", HEAD_SHA: head }), "package_required=true\nvideos_required=true\n")
  assert.throws(() => run({ EVENT_NAME: "workflow_dispatch", BASE_SHA: "not-a-sha", HEAD_SHA: head }))
})
