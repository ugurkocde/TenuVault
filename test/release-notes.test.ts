import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import { expect, it } from "vitest"

it.skipIf(process.platform === "win32")("prepends tag-specific notes only for stable releases and preserves initial notes", () => {
  const script = resolve(".github/scripts/release-notes.sh")
  const cwd = mkdtempSync(join(tmpdir(), "tv-release-notes-"))
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" })
    git("init", "--quiet", "--template=")
    git("config", "user.name", "Test")
    git("config", "user.email", "test@example.com")
    git("config", "commit.gpgsign", "false")
    git("commit", "--allow-empty", "-m", "Previous release")
    git("tag", "v0.6.1")
    git("commit", "--allow-empty", "-m", "New change")

    const highlights = "## Highlights\n\nRelease-specific notes.\n"
    const tag = "v0.6.2"
    const nightly = "v0.6.2-nightly.20261202000000"
    mkdirSync(join(cwd, ".github", "release-notes"), { recursive: true })
    writeFileSync(join(cwd, ".github", "release-notes", `${tag}.md`), highlights)
    writeFileSync(join(cwd, ".github", "release-notes", `${nightly}.md`), highlights)
    writeFileSync(join(cwd, ".github", "initial-release-notes.md"), "## Initial notes\n")
    writeFileSync(join(cwd, "gh"), `#!/usr/bin/env bash
case "$1 $2" in
  "release list") printf '%s' "$PREVIOUS_RELEASE" ;;
  "release view") echo 2026-12-01T00:00:00Z ;;
  "api -X") ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 })

    const notes = (releaseTag: string, channel: string, previous: string) => execFileSync(
      "bash",
      [script, releaseTag, releaseTag.slice(1), "HEAD", channel],
      {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_REPOSITORY: "example/app",
          PATH: [cwd, process.env.PATH].join(delimiter),
          PREVIOUS_RELEASE: previous,
        },
      },
    )

    expect(notes(tag, "stable", "v0.6.1")).toContain(`${highlights}\n## Changes\n\n- New change`)
    expect(notes(nightly, "nightly", "v0.6.1")).toMatch(/^## Changes\n\n- New change/)
    expect(notes("v0.6.1", "stable", "")).toMatch(/^## Initial notes\n\n## Source changes/)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
