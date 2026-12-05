import { readFileSync } from "node:fs"
import { describe, expect, it, vi } from "vitest"
import { WhatsNew, parseReleaseNotes } from "../src/main/whats-new"
import { memoryStore } from "./helpers"

const BODY = `## Changes

- feat(ui): add X ([#200](https://github.com/ugurkocde/TenuVault/pull/200))
- fix: y ([#201](https://github.com/ugurkocde/TenuVault/pull/201))
- fix(backups)!: preserve **backup** \`profiles\`
- chore(release): release TenuVault 0.6.2 ([#436](https://github.com/ugurkocde/TenuVault/pull/436))
- ci: update release workflow
- docs: update the handbook
- feat(seo): add per-page og images to docs
- fix(ci): repair the release test job
- Install zsh in the release test job ([#422](https://github.com/ugurkocde/TenuVault/pull/422))

[Compare with 0.3.0](https://github.com/ugurkocde/TenuVault/compare/v0.3.0...v0.3.1)

## Issues resolved

- Backups stall on large tenants ([#55](https://github.com/ugurkocde/TenuVault/issues/55))

## Downloads

| Platform | Installer |
|---|---|
| Windows | [\`TenuVault-0.3.1-win.exe\`](https://example.invalid/dl) |
`

const release = (tag: string, at: string, body = BODY) => ({
  tag_name: tag,
  name: tag.replace(/^v/, ""),
  prerelease: tag.includes("-nightly."),
  draft: false,
  published_at: at,
  html_url: `https://github.com/ugurkocde/TenuVault/releases/tag/${tag}`,
  body,
})

const RELEASES = [
  release("v0.3.2-nightly.20261030031217", "2026-10-30T03:24:50Z"),
  release("v0.3.2-nightly.20261030010752", "2026-10-30T01:23:19Z"),
  release("v0.3.1", "2026-10-21T14:15:11Z"),
  release("v0.3.0", "2026-10-01T10:00:00Z"),
]

const fetchOk = () => vi.fn(async () => Response.json(RELEASES))

function service(currentVersion: string, seen?: string, fetchImpl: typeof fetch = fetchOk() as unknown as typeof fetch) {
  const store = memoryStore()
  if (seen !== undefined) store.set("app.whatsNewSeenVersion", seen)
  return { store, whatsNew: new WhatsNew(store, { currentVersion: () => currentVersion, fetchImpl }) }
}

describe("parseReleaseNotes", () => {
  it("shows the curated 0.6.3 highlights and keeps the release credit on GitHub", () => {
    const notes = readFileSync(".github/release-notes/v0.6.3.md", "utf8")
    const parsed = parseReleaseNotes(`${notes}\n${BODY}`)

    expect(parsed.changes.map((change) => change.text)).toEqual(
      notes.split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2)),
    )
    expect(parsed.changes[0]?.text).toContain("backup profiles")
    expect(parsed.changes.some((change) => change.text.includes("James Robinson"))).toBe(false)
    expect(parsed.issues).toEqual(parseReleaseNotes(BODY).issues)
  })

  it("prefers the grouped 0.6.2 notes to generated PR titles", () => {
    const notes = readFileSync(".github/release-notes/v0.6.2.md", "utf8")
    const parsed = parseReleaseNotes(`${notes}\n${BODY}`)
    const groups = [
      ...Array(4).fill("Flexible backup schedules"),
      ...Array(4).fill("Backups when TenuVault is closed"),
      ...Array(2).fill("Azure cloud backups"),
      "Windows notifications",
    ]

    expect(parsed.changes).toEqual(
      notes.split("\n").filter((line) => line.startsWith("- ")).map((line, index) => ({
        text: line.slice(2), group: groups[index], reference: null, url: null,
      })),
    )
    expect(parsed.issues).toEqual(parseReleaseNotes(BODY).issues)
  })

  it("recognizes curly apostrophes and mixed case, and ends each group at the next section", () => {
    const parsed = parseReleaseNotes(`## WHAT’S NEW
### Backups
- Use **named** __profiles__ in \`Settings\`.
## Downloads
- Ignore this
## Highlights
- Ungrouped note
`)
    expect(parsed.changes).toEqual([
      { text: "Use named profiles in Settings.", group: "Backups", url: null, reference: null },
      { text: "Ungrouped note", url: null, reference: null },
    ])
  })

  it("keeps only customer-facing features and fixes from generated changes, and preserves issue links", () => {
    const parsed = parseReleaseNotes(BODY)
    expect(parsed.changes).toEqual([
      { text: "Add X", url: null, reference: null },
      { text: "Y", url: null, reference: null },
      { text: "Preserve backup profiles", url: null, reference: null },
    ])
    expect(parsed.issues).toEqual([
      { text: "Backups stall on large tenants", url: "https://github.com/ugurkocde/TenuVault/issues/55", reference: "#55" },
    ])
  })
})

describe("WhatsNew", () => {
  it("seeds the seen version silently on first run", async () => {
    const { store, whatsNew } = service("0.3.1")
    const state = await whatsNew.state()
    expect(state.hasUnseen).toBe(false)
    expect(state.announceStable).toBe(false)
    expect(state.entries.every((entry) => !entry.unseen)).toBe(true)
    expect(store.get("app.whatsNewSeenVersion")).toBe("0.3.1")
  })

  it("lists newer releases of both channels for the pending update notes without calling them news", async () => {
    const { whatsNew } = service("0.3.0", "0.3.0")
    const state = await whatsNew.state()
    expect(state.entries.map((entry) => [entry.version, entry.installed, entry.unseen])).toEqual([
      ["0.3.2-nightly.20261030031217", false, false],
      ["0.3.2-nightly.20261030010752", false, false],
      ["0.3.1", false, false],
      ["0.3.0", true, false],
    ])
    // A stable build downloading a nightly update finds that version's notes.
    expect(state.entries.find((entry) => entry.version === "0.3.2-nightly.20261030010752")).toMatchObject({ channel: "nightly" })
    expect(state.hasUnseen).toBe(false)
    expect(state.announceStable).toBe(false)
  })

  it("keeps installed releases listed when many newer releases precede them", async () => {
    const newer = Array.from({ length: 12 }, (_, index) => release(`v0.3.2-nightly.202610${String(index + 10)}010000`, "2026-10-30T03:24:50Z"))
    const { whatsNew } = service("0.3.0", "0.3.0", (async () => Response.json([...newer, release("v0.3.0", "2026-10-01T10:00:00Z")])) as unknown as typeof fetch)
    const state = await whatsNew.state()
    expect(state.entries.filter((entry) => entry.installed).map((entry) => entry.version)).toEqual(["0.3.0"])
  })

  it("shows stable users only stable installed entries and announces a new stable release", async () => {
    const { whatsNew } = service("0.3.1", "0.3.0")
    const state = await whatsNew.state()
    const installed = state.entries.filter((entry) => entry.installed)
    expect(installed.map((entry) => entry.version)).toEqual(["0.3.1", "0.3.0"])
    expect(installed[0]).toMatchObject({ channel: "stable", unseen: true })
    expect(installed[1]!.unseen).toBe(false)
    expect(state.hasUnseen).toBe(true)
    expect(state.announceStable).toBe(true)
  })

  it("includes nightly entries for nightly users without announcing them", async () => {
    const { whatsNew } = service("0.3.2-nightly.20261030031217", "0.3.2-nightly.20261030010752")
    const state = await whatsNew.state()
    expect(state.entries.map((entry) => entry.version)).toContain("0.3.2-nightly.20261030031217")
    expect(state.entries[0]).toMatchObject({ channel: "nightly", unseen: true })
    expect(state.hasUnseen).toBe(true)
    expect(state.announceStable).toBe(false)
  })

  it("lists every skipped version between the seen and current one", async () => {
    const { whatsNew } = service("0.3.2-nightly.20261030031217", "0.3.0")
    const state = await whatsNew.state()
    expect(state.entries.filter((entry) => entry.unseen).map((entry) => entry.version)).toEqual([
      "0.3.2-nightly.20261030031217",
      "0.3.2-nightly.20261030010752",
      "0.3.1",
    ])
  })

  it("marking seen records the current version and clears the flags", async () => {
    const { store, whatsNew } = service("0.3.1", "0.3.0")
    await whatsNew.state()
    const seen = await whatsNew.markSeen()
    expect(seen.hasUnseen).toBe(false)
    expect(seen.announceStable).toBe(false)
    expect(store.get("app.whatsNewSeenVersion")).toBe("0.3.1")
  })

  it("falls back to the cached releases when GitHub cannot be reached", async () => {
    const { store, whatsNew } = service("0.3.1", "0.3.0")
    await whatsNew.state()
    const offline = new WhatsNew(store, {
      currentVersion: () => "0.3.1",
      fetchImpl: (async () => { throw new Error("offline") }) as unknown as typeof fetch,
    })
    const state = await offline.state()
    expect(state.entries.filter((entry) => entry.installed).map((entry) => entry.version)).toEqual(["0.3.1", "0.3.0"])
    expect(state.error).toBeNull()
  })

  it("reports when the notes cannot be loaded at all", async () => {
    const { whatsNew } = service("0.3.1", "0.3.0", (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch)
    const state = await whatsNew.state()
    expect(state.entries).toEqual([])
    expect(state.error).toMatch(/503|could not/i)
  })
})
