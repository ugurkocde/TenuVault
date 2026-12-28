import { readTextCapped } from "../shared/capped-body"
import type { WhatsNewChange, WhatsNewEntry, WhatsNewState } from "../shared/ipc"
import type { KeyValueStore } from "./storage/secure-store"
import { compareVersions, RELEASE_FEED } from "./update-provider"

/**
 * Release notes for the What's new views, read from the GitHub releases the updater already
 * follows, with the Atom feed as a fallback for the releases API. The release script
 * includes curated highlights when available. Stable builds see stable releases and
 * nightly builds see both channels. The newest version whose
 * notes were shown is remembered on this machine;
 * the first run seeds it to the installed version, so notes announce future updates only.
 */

const SEEN_KEY = "app.whatsNewSeenVersion"
const CACHE_KEY = "app.whatsNewCache.v2"
const CACHE_TTL_MS = 6 * 60 * 60 * 1000
const MAX_RELEASES = 40
const MAX_ENTRIES = 10
const MAX_CHANGES = 100
const MAX_RESPONSE_BYTES = 3_000_000
const INTERNAL_SCOPES = new Set(["ci", "release", "docs", "seo", "test", "tests", "build", "deps", "e2e", "lab", "catalog"])

const repository = `${RELEASE_FEED.owner}/${RELEASE_FEED.repo}`
export const RELEASES_PAGE_URL = `https://github.com/${repository}/releases`

interface RawRelease {
  version: string
  channel: "stable" | "nightly"
  title: string
  publishedAt: string
  url: string
  changes: WhatsNewChange[]
  issues: WhatsNewChange[]
}

interface Cache {
  fetchedAt: number
  releases: RawRelease[]
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseBullet(line: string): WhatsNewChange | null {
  const text = line.replace(/^-\s+/, "").trim()
  if (!text) return null
  const link = /\((\[([^\]]+)\]\((https:[^)]+)\))\)\s*$/.exec(text)
  if (link) return { text: text.slice(0, link.index).trim().replace(/`/g, ""), reference: link[2] ?? null, url: link[3] ?? null }
  const commit = /\(\[([0-9a-f]{7,})\]\((https:[^)]+)\)\)\s*$/.exec(text)
  if (commit) return { text: text.slice(0, commit.index).trim().replace(/`/g, ""), reference: commit[1] ?? null, url: commit[2] ?? null }
  return { text: text.replace(/`/g, ""), url: null, reference: null }
}

/**
 * Prefer curated highlights when present, with generated changes as a fallback.
 * Resolved issues use their own section.
 */
export function parseReleaseNotes(body: string): { changes: WhatsNewChange[]; issues: WhatsNewChange[] } {
  const highlights: WhatsNewChange[] = []
  const changes: WhatsNewChange[] = []
  const issues: WhatsNewChange[] = []
  let target: WhatsNewChange[] | undefined
  let group: string | undefined
  for (const line of body.split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (heading) {
      group = undefined
      const name = heading[1]!.toLowerCase()
      if (name === "highlights" || /^what['’]s new\b/.test(name)) {
        target = highlights
      } else {
        switch (name) {
          case "changes":
          case "source changes": target = changes; break
          case "issues resolved": target = issues; break
          default: target = undefined
        }
      }
      continue
    }
    if (target === highlights) {
      const subheading = /^###\s+(.+?)\s*$/.exec(line)
      if (subheading) {
        group = subheading[1]
        continue
      }
    }
    if (!target || target.length >= MAX_CHANGES || !line.startsWith("- ")) continue
    const bullet = parseBullet(line)
    if (!bullet) continue
    if (target === issues) {
      issues.push(bullet)
      continue
    }
    const text = bullet.text.replace(/\*\*|__/g, "").trim()
    if (!text) continue
    if (target === highlights) {
      highlights.push(group ? { ...bullet, text, group } : { ...bullet, text })
    } else {
      const subject = /^(?:feat|fix)(?:\(([^()]+)\))?!?:\s+(.+)$/i.exec(text)
      if (!subject || INTERNAL_SCOPES.has(subject[1]?.trim().toLowerCase() ?? "")) continue
      const title = subject[2]!
      changes.push({ text: title.charAt(0).toUpperCase() + title.slice(1), reference: null, url: null })
    }
  }
  return { changes: highlights.length ? highlights : changes, issues }
}

function parseRelease(value: unknown): RawRelease | null {
  if (!record(value)) return null
  const tag = typeof value.tag_name === "string" ? value.tag_name : ""
  const version = tag.replace(/^v/, "")
  if (!/^\d+\.\d+\.\d+(-nightly\.[\d.]+)?$/.test(version) || value.draft === true) return null
  const nightly = version.includes("-nightly.") || value.prerelease === true
  const notes = parseReleaseNotes(typeof value.body === "string" ? value.body : "")
  return {
    version,
    channel: nightly ? "nightly" : "stable",
    title: typeof value.name === "string" && value.name.trim() ? value.name.trim() : version,
    publishedAt: typeof value.published_at === "string" ? value.published_at : "",
    url: typeof value.html_url === "string" && value.html_url.startsWith("https://github.com/") ? value.html_url : RELEASES_PAGE_URL,
    ...notes,
  }
}

function decodeEntities(text: string): string {
  const named: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" }
  return text.replace(/&(lt|gt|amp|quot|apos|#\d+|#[xX][\da-fA-F]+);/g, (entity, value: string) => {
    if (!value.startsWith("#")) return named[value] ?? entity
    const hex = value[1]?.toLowerCase() === "x"
    const code = Number.parseInt(value.slice(hex ? 2 : 1), hex ? 16 : 10)
    return code <= 0x10ffff ? String.fromCodePoint(code) : entity
  })
}

function atomNotes(content: string): string {
  const html = decodeEntities(content)
  return Array.from(html.matchAll(/<(h[23]|li)\b[^>]*>([\s\S]*?)<\/\1>/g), ([, tag, body]) => {
    const text = decodeEntities(body!
      .replace(/<a\b[^>]*?\shref=(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi, "[$3]($2)")
      .replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim()
    const prefix = tag === "h2" ? "##" : tag === "h3" ? "###" : "-"
    return `${prefix} ${text}`
  }).join("\n")
}

function parseAtomReleases(feed: string): RawRelease[] {
  if (!/<feed\b[^>]*>[\s\S]*<\/feed>\s*$/.test(feed)) throw new Error("Invalid Atom feed.")
  return Array.from(feed.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/g)).flatMap(([, entry]) => {
    const xml = entry!
    const link = Array.from(xml.matchAll(/<link\b([^>]*)>/g), (match) => match[1]!)
      .find((attributes) => /\srel=(["'])alternate\1/.test(attributes))
    const href = decodeEntities(/\shref=(["'])(.*?)\1/.exec(link ?? "")?.[2] ?? "")
    const release = parseRelease({
      tag_name: /\/releases\/tag\/(v[^/?#]+)$/.exec(href)?.[1],
      name: decodeEntities(/<title\b[^>]*>([\s\S]*?)<\/title>/.exec(xml)?.[1] ?? ""),
      published_at: /<updated>([^<]*)<\/updated>/.exec(xml)?.[1]?.trim(),
      html_url: href,
      body: atomNotes(/<content\b[^>]*>([\s\S]*?)<\/content>/.exec(xml)?.[1] ?? ""),
    })
    return release ? [release] : []
  })
}

export class WhatsNew {
  private cache: Cache | null = null
  private loading: Promise<{ releases: RawRelease[]; error: string | null }> | null = null
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number

  constructor(
    private readonly store: KeyValueStore,
    private readonly options: { currentVersion: () => string; fetchImpl?: typeof fetch; now?: () => number },
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? Date.now
  }

  async state(): Promise<WhatsNewState> {
    const currentVersion = this.options.currentVersion()
    const seen = this.seenVersion(currentVersion)
    const { releases, error } = await this.releases()
    const nightlyBuild = currentVersion.includes("-nightly.")
    const mapped: WhatsNewEntry[] = releases.map((release) => {
      const installed = compareVersions(release.version, currentVersion) <= 0
      // A release newer than the build is a pending update, not news about
      // this install: it stays listed for the update card but never unseen.
      return { ...release, installed, unseen: installed && compareVersions(release.version, seen) > 0 }
    })
    // The dialog lists installed releases of this build's channel. Newer
    // releases of either channel ride along so the update card can show a
    // pending update's notes, also when it comes from the other channel.
    // Installed releases without notes are left out: they are not news, so they
    // neither show the dot nor use up the limit. The limit applies to the
    // installed group alone, so a run of newer releases can never push the
    // installed ones out of the list.
    const installed = mapped.filter((entry) => entry.installed && (nightlyBuild || entry.channel === "stable"))
    const withNotes = installed.filter((entry) => entry.changes.length > 0 || entry.issues.length > 0)
    const entries: WhatsNewEntry[] = [
      ...mapped.filter((entry) => !entry.installed),
      ...withNotes.slice(0, MAX_ENTRIES),
    ]
    return {
      currentVersion,
      lastSeenVersion: seen,
      entries,
      hasUnseen: entries.some((entry) => entry.unseen),
      maintenanceOnly: installed.length > 0 && withNotes.length === 0,
      announceStable: !nightlyBuild && entries.some((entry) => entry.unseen && entry.channel === "stable" && compareVersions(entry.version, currentVersion) <= 0),
      error: entries.length ? null : error,
    }
  }

  async markSeen(): Promise<WhatsNewState> {
    this.store.set(SEEN_KEY, this.options.currentVersion())
    return this.state()
  }

  /** First run ever: the installed version counts as seen, so only later updates announce. */
  private seenVersion(currentVersion: string): string {
    const seen = this.store.get(SEEN_KEY)
    if (seen && /^\d+\.\d+\.\d+(-nightly\.[\d.]+)?$/.test(seen)) return seen
    this.store.set(SEEN_KEY, currentVersion)
    return currentVersion
  }

  private releases(): Promise<{ releases: RawRelease[]; error: string | null }> {
    if (this.cache && this.now() - this.cache.fetchedAt < CACHE_TTL_MS) return Promise.resolve({ releases: this.cache.releases, error: null })
    this.loading ??= this.load().finally(() => { this.loading = null })
    return this.loading
  }

  private async load(): Promise<{ releases: RawRelease[]; error: string | null }> {
    const userAgent = `TenuVault/${this.options.currentVersion()}`
    let rateLimited = false
    let releases: RawRelease[]
    try {
      const response = await this.fetchImpl(`https://api.github.com/repos/${repository}/releases?per_page=${MAX_RELEASES}`, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": userAgent },
        signal: AbortSignal.timeout(20_000),
      })
      rateLimited = response.status === 403 || response.status === 429
      if (!response.ok) throw new Error("GitHub releases request failed.")
      const text = await readTextCapped(response, MAX_RESPONSE_BYTES)
      if (text === null) throw new Error("The release list was larger than expected.")
      const payload: unknown = JSON.parse(text)
      if (!Array.isArray(payload)) throw new Error("GitHub returned an unexpected release list.")
      releases = payload.flatMap((value) => {
        const release = parseRelease(value)
        return release ? [release] : []
      })
    } catch {
      try {
        const response = await this.fetchImpl(`${RELEASES_PAGE_URL}.atom`, {
          headers: { Accept: "application/atom+xml", "User-Agent": userAgent },
          signal: AbortSignal.timeout(20_000),
        })
        if (!response.ok) throw new Error("GitHub Atom request failed.")
        const text = await readTextCapped(response, MAX_RESPONSE_BYTES)
        if (text === null) throw new Error("The Atom feed was larger than expected.")
        releases = parseAtomReleases(text)
        const atomVersions = new Set(releases.map((release) => release.version))
        const cached = this.cache ?? this.storedCache()
        if (cached) releases.push(...cached.releases.filter((release) => !atomVersions.has(release.version)))
      } catch {
        const cached = this.storedCache()
        if (cached) {
          this.cache = cached
          return { releases: cached.releases, error: null }
        }
        const error = rateLimited
          ? "GitHub is limiting how often the release notes can be loaded. Try again later, or read them on GitHub."
          : "The release notes could not be loaded right now. You can read them on GitHub."
        return { releases: [], error }
      }
    }
    releases.sort((a, b) => compareVersions(b.version, a.version))
    this.cache = { fetchedAt: this.now(), releases }
    try { this.store.set(CACHE_KEY, JSON.stringify(this.cache)) } catch { /* The in-memory copy still serves this run. */ }
    return { releases, error: null }
  }

  private storedCache(): Cache | null {
    try {
      const parsed: unknown = JSON.parse(this.store.get(CACHE_KEY) ?? "null")
      if (!record(parsed) || typeof parsed.fetchedAt !== "number" || !Array.isArray(parsed.releases)) return null
      const releases = parsed.releases.filter((value): value is RawRelease =>
        record(value) && typeof value.version === "string" && (value.channel === "stable" || value.channel === "nightly") &&
        typeof value.title === "string" && typeof value.publishedAt === "string" && typeof value.url === "string" &&
        Array.isArray(value.changes) && Array.isArray(value.issues))
      return releases.length ? { fetchedAt: parsed.fetchedAt, releases } : null
    } catch {
      return null
    }
  }
}
