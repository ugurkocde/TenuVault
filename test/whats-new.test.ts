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

const ATOM_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/ugurkocde/TenuVault/releases/tag/v0.3.1"/>
    <title>Backups &amp; schedules</title>
    <updated>2026-10-21T14:15:11Z</updated>
    <content type="html">&lt;h2&gt;Highlights&lt;/h2&gt;
&lt;h3&gt;Backups&lt;/h3&gt;
&lt;ul&gt;
&lt;li&gt;Keep the tenant&amp;#39;s &lt;strong&gt;backup&lt;/strong&gt; settings &amp;amp; schedules (&lt;a href=&quot;https://github.com/ugurkocde/TenuVault/pull/123&quot;&gt;#123&lt;/a&gt;)&lt;/li&gt;
&lt;/ul&gt;
&lt;h2&gt;Issues resolved&lt;/h2&gt;
&lt;ul&gt;&lt;li&gt;Fix a stalled backup (&lt;a href=&quot;https://github.com/ugurkocde/TenuVault/issues/55&quot;&gt;#55&lt;/a&gt;)&lt;/li&gt;&lt;/ul&gt;</content>
  </entry>
  <entry>
    <link href="https://github.com/ugurkocde/TenuVault/releases/tag/v0.3.2-nightly.20261030031217" rel="alternate" type="text/html"/>
    <title></title>
    <updated>2026-10-30T03:24:50Z</updated>
    <content type="html">&lt;h2&gt;Changes&lt;/h2&gt;&lt;ul&gt;&lt;li&gt;fix: show &amp;lt;empty&amp;gt; for &amp;#x22;blank&amp;#34; names&lt;/li&gt;&lt;/ul&gt;</content>
  </entry>
</feed>`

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

  it("leaves out installed releases without notes, so they show no dot and use no list places", async () => {
    const empty = "## Changes\n\n- ci: update release workflow\n"
    const builds = Array.from({ length: 12 }, (_, index) => release(`v0.3.2-nightly.202610${String(30 - index)}010000`, "2026-10-30T03:24:50Z", empty))
    const issuesOnly = release("v0.3.0", "2026-10-01T10:00:00Z", "## Issues resolved\n\n- Backups stall\n")
    const fetchImpl = (async () => Response.json([...builds, release("v0.3.1", "2026-10-21T14:15:11Z"), issuesOnly])) as unknown as typeof fetch
    const seen = await service("0.3.2-nightly.20261030010000", "0.3.1", fetchImpl).whatsNew.state()
    expect(seen.entries.map((entry) => entry.version)).toEqual(["0.3.1", "0.3.0"])
    expect(seen).toMatchObject({ hasUnseen: false, maintenanceOnly: false })

    const skipped = await service("0.3.2-nightly.20261030010000", "0.3.0", fetchImpl).whatsNew.state()
    expect(skipped.hasUnseen).toBe(true)
  })

  it("reports when every installed release is a maintenance update, and keeps an empty pending update", async () => {
    const fetchImpl = (async () => Response.json([release("v0.3.2", "2026-10-30T03:24:50Z", ""), release("v0.3.1", "2026-10-21T14:15:11Z", "")])) as unknown as typeof fetch
    const state = await service("0.3.1", "0.3.0", fetchImpl).whatsNew.state()
    expect(state.entries.map((entry) => entry.version)).toEqual(["0.3.2"])
    expect(state).toMatchObject({ maintenanceOnly: true, hasUnseen: false, announceStable: false, error: null })
  })

  it("marking seen records the current version and clears the flags", async () => {
    const { store, whatsNew } = service("0.3.1", "0.3.0")
    await whatsNew.state()
    const seen = await whatsNew.markSeen()
    expect(seen.hasUnseen).toBe(false)
    expect(seen.announceStable).toBe(false)
    expect(store.get("app.whatsNewSeenVersion")).toBe("0.3.1")
  })

  it("uses and caches the Atom feed when the API rate limit is exhausted", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } }))
      .mockResolvedValueOnce(new Response(ATOM_FEED))
    const { store, whatsNew } = service("0.3.2-nightly.20261030031217", "0.3.0", fetchImpl)
    const state = await whatsNew.state()

    expect(fetchImpl).toHaveBeenNthCalledWith(1, "https://api.github.com/repos/ugurkocde/TenuVault/releases?per_page=40", expect.any(Object))
    expect(fetchImpl).toHaveBeenNthCalledWith(2, "https://github.com/ugurkocde/TenuVault/releases.atom", {
      headers: { Accept: "application/atom+xml", "User-Agent": "TenuVault/0.3.2-nightly.20261030031217" },
      signal: expect.any(AbortSignal),
    })
    expect(state.error).toBeNull()
    expect(state.entries).toMatchObject([
      {
        version: "0.3.2-nightly.20261030031217",
        channel: "nightly",
        title: "0.3.2-nightly.20261030031217",
        changes: [{ text: 'Show <empty> for "blank" names' }],
      },
      {
        version: "0.3.1",
        channel: "stable",
        title: "Backups & schedules",
        publishedAt: "2026-10-21T14:15:11Z",
        url: "https://github.com/ugurkocde/TenuVault/releases/tag/v0.3.1",
        changes: [{
          text: "Keep the tenant's backup settings & schedules",
          group: "Backups",
          reference: "#123",
          url: "https://github.com/ugurkocde/TenuVault/pull/123",
        }],
        issues: [{
          text: "Fix a stalled backup",
          reference: "#55",
          url: "https://github.com/ugurkocde/TenuVault/issues/55",
        }],
      },
    ])
    expect(JSON.parse(store.get("app.whatsNewCache.v2") ?? "null")?.releases).toMatchObject([
      { version: "0.3.2-nightly.20261030031217" },
      { version: "0.3.1" },
    ])
    expect(await whatsNew.state()).toEqual(state)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("keeps older cached releases when the Atom feed only has newer entries", async () => {
    const fetchReleases = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json(RELEASES.filter((entry) => !entry.prerelease)),
    )
    const { store, whatsNew } = service("0.3.1", "0.3.0", fetchReleases)
    await whatsNew.state()

    const feed = `<feed xmlns="http://www.w3.org/2005/Atom"><entry>
      <link rel="alternate" href="https://github.com/ugurkocde/TenuVault/releases/tag/v0.3.2"/>
      <title>0.3.2</title>
      <updated>2026-10-30T03:24:50Z</updated>
    </entry></feed>`
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(feed))
    const state = await new WhatsNew(store, { currentVersion: () => "0.3.1", fetchImpl }).state()

    expect(state.entries.map((entry) => entry.version)).toEqual(["0.3.2", "0.3.1", "0.3.0"])
    expect(JSON.parse(store.get("app.whatsNewCache.v2") ?? "null")?.releases).toMatchObject([
      { version: "0.3.2" },
      { version: "0.3.1" },
      { version: "0.3.0" },
    ])
  })

  it("falls back to the cached releases when GitHub cannot be reached", async () => {
    const { store, whatsNew } = service("0.3.1", "0.3.0")
    await whatsNew.state()
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"))
    const offline = new WhatsNew(store, {
      currentVersion: () => "0.3.1",
      fetchImpl,
    })
    const state = await offline.state()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(state.entries.filter((entry) => entry.installed).map((entry) => entry.version)).toEqual(["0.3.1", "0.3.0"])
    expect(state.error).toBeNull()
  })

  it.each([403, 429, 500])("shows a friendly message when the API returns %i and Atom also fails", async (status) => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
    const { whatsNew } = service("0.3.1", "0.3.0", fetchImpl)
    const state = await whatsNew.state()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(state.entries).toEqual([])
    expect(state.error).toBe(status === 500
      ? "The release notes could not be loaded right now. You can read them on GitHub."
      : "GitHub is limiting how often the release notes can be loaded. Try again later, or read them on GitHub.")
    expect(state.error).not.toContain(String(status))
  })
})
