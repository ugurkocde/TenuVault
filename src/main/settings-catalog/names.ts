import type { SettingNames } from "../../shared/intune/drift"
import { readSettingNamesReport } from "../../portal/lib/drift/setting-names"
import type { GraphCall } from "../../portal/lib/policies/graph-restore"
import { catalogNames } from "./catalog"

/**
 * Names of Settings Catalog settings: from the published catalog first, then from Graph for the
 * settings it does not hold (newer than the catalog, or no catalog could be read). `graph` is only
 * called when Graph is needed, so a view whose names the catalog covers needs no token.
 *
 * `failed` says some names may be missing because a lookup failed; those settings fall back to
 * names derived from their IDs. Catalog names never enter Graph's verified-definition cache.
 */
export async function resolveSettingNames(ids: Iterable<string>, graph?: () => Promise<GraphCall>, signal?: AbortSignal): Promise<{ names: SettingNames; failed: boolean }> {
  const unique = [...new Set(ids)]
  if (!unique.length) return { names: { settings: {}, options: {} }, failed: false }
  const catalog = await catalogNames(unique)
  const missing = catalog ? catalog.missing : unique
  const names: SettingNames = catalog?.names ?? { settings: {}, options: {} }
  if (!missing.length) return { names, failed: false }
  if (!graph) return { names, failed: !catalog }
  try {
    const report = await readSettingNamesReport(missing, await graph(), signal)
    // The catalog answers first; Graph only fills what the catalog does not hold.
    return { names: { ...names, settings: { ...report.names.settings, ...names.settings }, options: { ...report.names.options, ...names.options } }, failed: report.failed }
  } catch (error) {
    if (signal?.aborted) throw error
    return { names, failed: true }
  }
}

/** Only the names and option labels, for results that are saved or sent where nothing else is shown. */
export function labelsOnly(names: SettingNames): SettingNames {
  return { settings: names.settings, options: names.options }
}
