import { execFileSync } from "node:child_process"
import { appendFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

// Only known non-packaged paths are exempt. Unknown paths require installers.
export function requiresPackaging(paths) {
  return paths.some(path => !(
    path === ".gitignore" ||
    /^[^/]+\.md$/i.test(path) ||
    path.startsWith("docs/") ||
    path.startsWith("docs-site/")
  ))
}

// Inputs that can break one installer or processor type but not another. Other pull requests build
// only the x64 Windows EXE installer; every nightly and release builds all of them.
export function requiresEveryInstaller(paths) {
  return paths.some(path =>
    /^electron-builder\.|^package(-lock)?\.json$/.test(path) ||
    /^(build|native|\.github)\//.test(path) ||
    // Copied into the packages as they are, so even a file name can break one installer type.
    /^(EULA\.txt$|resources\/(framework-NOTICES\.txt$|licenses\/|mcp\/|settings-catalog\/|tray))/.test(path) ||
    // Everything else in scripts/ is a test, a check or a local tool.
    /^scripts\/(build-|sign-|check-)/.test(path)
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let required = true
  let every = true
  if (process.env.EVENT_NAME === "pull_request") {
    const { BASE_SHA: base, HEAD_SHA: head } = process.env
    if (!/^[a-f0-9]{40}$/.test(base ?? "") || !/^[a-f0-9]{40}$/.test(head ?? "")) {
      throw new Error("Missing or invalid pull request commit IDs")
    }
    // The complete PR diff, including both sides of renames and deleted files.
    // Two-dot diff compares the two tips directly, so it works with the shallow
    // single-commit fetches in CI. It can over-report when the base moved, which
    // only builds installers more often, never less.
    const paths = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", `${base}..${head}`], { encoding: "utf8" })
      .split("\0").filter(Boolean)
    required = requiresPackaging(paths)
    every = requiresEveryInstaller(paths)
  }
  appendFileSync(process.env.GITHUB_OUTPUT, `package_required=${required}\nevery_installer=${every}\n`)
  console.log(required ? `Installer builds required (${every ? "every installer" : "Windows x64 EXE only"}).` : "Only documentation or ignore rules changed; installer builds not needed.")
}
