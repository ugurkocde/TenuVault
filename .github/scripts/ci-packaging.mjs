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

// Setup videos record the built desktop app, but only installer, setup and
// video tooling changes alter what they show. App-only changes skip them.
export function requiresSetupVideos(paths) {
  return paths.some(path =>
    path.startsWith("tools/setup-videos/") ||
    path.startsWith("build/") ||
    path.startsWith("resources/") ||
    path.startsWith("native/") ||
    /^electron-builder(\.[^/]+)?\.config\.cjs$/.test(path) ||
    path === ".github/workflows/ci.yml" ||
    path.startsWith(".github/actions/setup-videos-env/") ||
    // The video tools render the docs player with the docs styles to verify each embed.
    path.startsWith("docs-site/src/lib/walkthrough-embed") ||
    path === "docs-site/src/styles/custom.css" ||
    path.startsWith(".github/scripts/ci-packaging"),
  )
}

function changedPaths(base, head) {
  // The complete diff, including both sides of renames and deleted files.
  // Two-dot diff compares the two tips directly, so it works with the shallow
  // single-commit fetches in CI. It can over-report when the base moved, which
  // only runs more checks, never fewer.
  return execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", `${base}..${head}`], { encoding: "utf8" })
    .split("\0").filter(Boolean)
}

const sha = value => /^[a-f0-9]{40}$/.test(value ?? "") && !/^0+$/.test(value)

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let required = true
  let videos = true
  const { EVENT_NAME: event, BASE_SHA: base, HEAD_SHA: head } = process.env
  if (event === "pull_request" || (event === "workflow_dispatch" && base)) {
    // A dispatch with compare_base (for example from the docs videos workflow, whose pull
    // requests cannot start CI themselves) is checked like a pull request against that base.
    if (!sha(base) || !sha(head)) throw new Error("Missing or invalid pull request or compare_base commit IDs")
    const paths = changedPaths(base, head)
    required = requiresPackaging(paths)
    videos = requiresSetupVideos(paths)
  } else if (event === "push" && sha(base) && sha(head)) {
    // A new branch or force push without a usable previous tip runs everything.
    videos = requiresSetupVideos(changedPaths(base, head))
  }
  appendFileSync(process.env.GITHUB_OUTPUT, `package_required=${required}\nvideos_required=${videos}\n`)
  console.log(required ? "Installer builds required." : "Only documentation or ignore rules changed; installer builds not needed.")
  console.log(videos ? "Setup videos required." : "No installer, setup or video tooling changes; setup videos not needed.")
}
