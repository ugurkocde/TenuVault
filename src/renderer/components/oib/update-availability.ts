import { compareVersions } from "../../../shared/oib/match"
import type { OibVersions, OibPlatform, OibComparison, OibRun } from "../../../shared/oib/types"
import { defaultSelection, tagVersion } from "../../../shared/oib/versions"

export function availablePolicyUpdate(versions: OibVersions, platform: OibPlatform, comparison?: OibComparison, run?: OibRun) {
  const selection = defaultSelection(versions, platform)
  if (!selection.tag) return null
  const latest = versions.releases.find(release => release.platform === platform && release.tag === selection.tag)
  if (!latest) return null
  const older = versions.releases.find(release => release.platform === platform && release.commit === (comparison?.commit ?? run?.commit))
  const newerRelease = !!older && Date.parse(latest.releaseDate) > Date.parse(older.releaseDate)
  const outdated = comparison?.matches.some(match => match.status === "outdated" && match.tenant && !match.accepted)
  const deployed = comparison?.matches.some(match => match.tenant && !match.accepted && match.status !== "newer")
  if (comparison ? (latest.commit === comparison.commit ? outdated : deployed && newerRelease) : newerRelease) return latest
  return null
}

export function availableBaselineUpdate(versions: OibVersions | null, base: { platform?: OibPlatform | null; commit: string | null; reference: string }) {
  if (!versions || !base.platform) return null
  const selection = defaultSelection(versions, base.platform)
  const latest = versions.releases.find(release => release.platform === base.platform && release.tag === selection.tag)
  if (!latest || latest.commit === base.commit) return null
  const installed = versions.releases.find(release => release.platform === base.platform && release.commit === base.commit)
  if (installed && Date.parse(latest.releaseDate) > Date.parse(installed.releaseDate)) return latest
  const currentVersion = /\bv(\d+(?:\.\d+)*)/i.exec(base.reference)?.[1]
  const nextVersion = tagVersion(latest.tag)?.slice(1)
  return currentVersion && nextVersion && compareVersions(nextVersion, currentVersion) > 0 ? latest : null
}
