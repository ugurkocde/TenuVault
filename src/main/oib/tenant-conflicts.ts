import { cachedSettingUsage, settingUsage } from "./setting-usage"
import { readLive, type GraphCall } from "../../portal/lib/policies/graph-restore"
import { INTUNE_TYPES, type IntuneType, type Item } from "../../shared/intune/registry"
import { mapLimit } from "../../shared/map-limit"
import { extractOibId } from "../../shared/oib/manifest"
import type { OibComparison, OibRun } from "../../shared/oib/types"
import { CONFLICT_FOLDERS, CONFLICT_LIMITATIONS, compareTenantSettings, conflictAssignments, conflictPolicyKey, nativeConflictSettings, type ConflictCoverage, type ConflictScanInput, type TenantConflictScan } from "../../shared/oib/tenant-conflicts"
import { DOMAINS } from "../features/domains"
import type { TenantRecords } from "../features/records"
import type { ChangeSetRecord } from "../features/change-sets/model"
import { FrameworkError } from "../frameworks/service"
import { catalogNames } from "../settings-catalog/catalog"
import { readCurrentAssignments } from "./assignments"

const GRAPH = "https://graph.microsoft.com/beta/"
const MAX_POLICIES = 5000
const MAX_PAGES = 1000
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

interface Identity { origin: "oib" | "other"; evidence: string; at: string }

function identities(tenantId: string, comparisons: OibComparison[], runs: OibRun[], records: TenantRecords): Map<string, Identity> {
  const known = new Map<string, Identity>()
  const add = (folder: string, id: string, identity: Identity) => {
    const key = conflictPolicyKey(folder, id)
    const existing = known.get(key)
    if (!existing || Date.parse(identity.at) >= Date.parse(existing.at)) known.set(key, identity)
  }
  // Observing an OIB match must not override a known custom-baseline write that kept its OIBID.
  for (const comparison of comparisons) {
    const policies = [...comparison.matches.flatMap(match => [...(match.tenant ? [match.tenant] : []), ...(match.matches ?? []), ...match.legacy]), ...comparison.deprecated.map(entry => entry.tenant)]
    for (const policy of policies) add(policy.folder, policy.id, { origin: "oib", evidence: "Stock OIB identity from a saved comparison.", at: new Date(0).toISOString() })
  }
  for (const run of runs) {
    if (run.kind !== "deploy" && run.kind !== "fix") continue
    for (const policy of [...run.created, ...run.updated]) {
      if (policy.partial) continue
      add(policy.folder, policy.id, { origin: "oib", evidence: "Stock OIB deployment recorded on this device.", at: run.createdAt })
    }
  }
  const changes = records.current<ChangeSetRecord>(DOMAINS.changeSets, tenantId, change => change.origin.workflow === "custom-baseline")
  for (const change of changes) for (const operation of change.operations) {
    const result = change.results[operation.key]
    if (operation.action === "delete" || result?.status !== "verified" || !result.objectId) continue
    add(operation.folder, result.objectId, { origin: "other", evidence: "Custom-baseline deployment recorded on this device (even if an OIBID was retained).", at: result.at ?? change.updatedAt })
  }
  return known
}

async function listPolicies(graph: GraphCall, type: IntuneType): Promise<Item[]> {
  const result: Item[] = []
  const ids = new Set<string>()
  let next = `${type.path}?$select=id,${type.nameKey}`
  const seen = new Set<string>()
  while (next) {
    if (seen.has(next) || seen.size >= MAX_PAGES) throw new Error("The policy listing did not finish; no complete inventory was returned.")
    seen.add(next)
    const response = await graph("GET", next)
    if (response.status >= 300) throw new Error(`Policies could not be listed (Graph ${response.status}).`)
    if (!Array.isArray(response.body.value)) throw new Error("Graph did not return a policy collection.")
    for (const entry of response.body.value) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.id !== "string" || typeof entry[type.nameKey] !== "string") throw new Error("Graph returned an invalid policy identity.")
      if (ids.has(entry.id.toLowerCase())) throw new Error("Graph returned a repeated policy identity; the inventory may have changed during the scan.")
      ids.add(entry.id.toLowerCase())
      result.push(entry)
      if (result.length > MAX_POLICIES) throw new Error(`This type exceeds the scan limit of ${MAX_POLICIES} policies.`)
    }
    const link = response.body["@odata.nextLink"]
    if (link != null && link !== "" && !(typeof link === "string" && link.startsWith(GRAPH))) throw new Error("Graph returned an unsupported continuation link.")
    next = typeof link === "string" && link ? link.slice(GRAPH.length) : ""
  }
  return result
}

/** Registry content reads without assignment failures hiding settings or decrypting secret values. */
function contentType(type: IntuneType): IntuneType {
  const { secrets: _secrets, expand: _expand, extras: _extras, ...rest } = type
  const expand = type.expand?.split(",").filter(part => part !== "assignments").join(",")
  return { ...rest, ...(expand ? { expand } : {}), extras: (type.extras ?? []).filter(extra => extra.property !== "assignments") }
}

export async function scanTenantConflicts(
  caller: GraphCall,
  tenantId: string,
  records: TenantRecords,
  comparisons: OibComparison[],
  runs: OibRun[],
): Promise<TenantConflictScan> {
  const startedAt = new Date().toISOString()
  const graph: GraphCall = async (...args) => {
    const response = await caller(...args)
    for (const [key, link] of Object.entries(response.body)) {
      if (key.endsWith("@odata.nextLink") && link != null && link !== "" && !(typeof link === "string" && link.startsWith(GRAPH))) throw new Error("Graph returned an unsupported continuation link.")
    }
    return response
  }
  const known = identities(tenantId, comparisons, runs, records)
  const items: ConflictScanInput[] = []
  const usages: Array<{ policyKey: string; settings: Item[] }> = []
  const coverage: ConflictCoverage[] = []
  const types = INTUNE_TYPES.filter(type => (CONFLICT_FOLDERS as readonly string[]).includes(type.folder))
  for (const type of types) {
    const covered: ConflictCoverage = { folder: type.folder, label: type.label, status: "read", listed: 0, read: 0, settings: 0, notes: [] }
    coverage.push(covered)
    let policies: Item[]
    try {
      policies = await listPolicies(graph, type)
      covered.listed = policies.length
    } catch (error) {
      covered.status = "unreadable"
      covered.notes.push(message(error))
      continue
    }
    const results = await mapLimit(policies, 4, async (entry): Promise<{ item?: ConflictScanInput; usage?: Item[]; notes: string[] }> => {
      const id = String(entry.id)
      const name = String(entry[type.nameKey])
      const notes: string[] = []
      try {
        const snapshot = await readLive(graph, contentType(type), id)
        if (!snapshot) throw new Error("The policy no longer exists.")
        if (snapshot.id !== id) throw new Error("Graph returned a different policy identity.")
        const key = conflictPolicyKey(type.folder, id)
        const marker = extractOibId(snapshot.description)
        const identity = known.get(key)
        const origin = identity?.origin ?? (marker ? "oib" : "other")
        let assignments
        try {
          const read = await readCurrentAssignments(graph, type, id)
          assignments = conflictAssignments(read?.assignments, read ? undefined : "The policy disappeared while reading assignments.")
        } catch (error) {
          assignments = conflictAssignments(undefined, message(error))
        }
        if (assignments.state === "unknown") notes.push(`${name}: ${assignments.error ?? "Unsupported assignment targets; assignment status is unknown."}`)
        const native = nativeConflictSettings(type.folder, snapshot)
        if (native.skipped) notes.push(`${name}: ${native.skipped} setting(s) or shapes were not comparable (structured, repeated, masked, missing metadata or unsupported).`)
        return {
          ...(type.folder === "ConfigurationPolicies" ? { usage: settingUsage(snapshot.settings) } : {}),
          item: {
            policy: { key, folder: type.folder, id, name: String(snapshot[type.nameKey] ?? name), origin, identity: identity?.evidence ?? (marker ? `OIBID:${marker} in the current policy description.` : "No OIB marker or recorded stock identity."), assignments },
            native,
          },
          notes,
        }
      } catch (error) {
        return { notes: [`${name}: policy settings could not be read. ${message(error)}`] }
      }
    })
    for (const result of results) {
      if (result.item) {
        items.push(result.item)
        covered.read++
        covered.settings += result.item.native.settings.size
        if (result.usage) usages.push({ policyKey: result.item.policy.key, settings: result.usage })
      }
      covered.notes.push(...result.notes)
    }
    if (covered.notes.length || covered.read < covered.listed) covered.status = "partial"
  }
  if (coverage.every(entry => entry.status === "unreadable") || (!items.length && coverage.some(entry => entry.listed > 0))) {
    throw new FrameworkError("No policy settings could be read. The previous conflict scan was kept. Check tenant access and retry.", 502)
  }
  for (const type of INTUNE_TYPES.filter(type => ["Device configuration", "Endpoint security", "Windows updates", "App protection and configuration", "Compliance", "Scripts and remediations"].includes(type.area) && !(CONFLICT_FOLDERS as readonly string[]).includes(type.folder))) {
    const note = type.folder === "EndpointSecurityIntents"
      ? "Legacy Endpoint Security intents do not share the modern setting definitions and are outside scan coverage."
      : "This type has no compatible native-setting comparison. Compliance evaluates device state. Scripts and opaque payloads require manual review."
    coverage.push({ folder: type.folder, label: type.label, status: "unsupported", listed: 0, read: 0, settings: 0, notes: [note] })
  }
  const ids = usages.flatMap(item => item.settings.map(setting => String(setting.id)))
  const names = ids.length ? await catalogNames(ids) : null
  for (const { policy, native } of items) {
    let unconfigured = 0
    for (const [key, setting] of native.settings) {
      if (!setting.catalog || typeof setting.value !== "string" || !setting.value.startsWith(`${setting.id}_`)) continue
      const label = names?.names.options[setting.value] ?? setting.value.slice(setting.id.length + 1)
      if (!/^not[ _-]?(configured|set)$/i.test(label.trim())) continue
      native.settings.delete(key)
      unconfigured++
      const children = `${key}=${JSON.stringify(setting.value)}/`
      for (const child of native.settings.keys()) if (child.startsWith(children)) {
        native.settings.delete(child)
        unconfigured++
      }
    }
    if (!unconfigured) continue
    const covered = coverage.find(entry => entry.folder === policy.folder)!
    covered.settings -= unconfigured
    covered.notes.push(`${policy.name}: ${unconfigured} setting(s) explicitly marked Not configured were excluded.`)
    covered.status = "partial"
  }
  const limitations = [...CONFLICT_LIMITATIONS, ...(!names && ids.length ? ["Settings Catalog display names were unavailable; derived labels and option labels are shown."] : names?.missing.length ? [`${names.missing.length} Settings Catalog definitions were not in the display-name catalog; their labels are derived from identifiers.`] : [])]
  return { version: 1, tenantId, startedAt, scannedAt: new Date().toISOString(), policies: items.map(item => item.policy), coverage, limitations, ...compareTenantSettings(items, names?.names), ...cachedSettingUsage(usages, names?.names) }
}
