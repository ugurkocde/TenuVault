import { graphCaller, locateLive, readLive, type GraphCall } from "../../portal/lib/policies/graph-restore"
import { serviceComparison } from "../../shared/redaction"
import { sameSnapshot } from "../../shared/intune/compare"
import { assignmentsUnread } from "../../shared/intune/read"
import { typeForFolder } from "../../shared/intune/registry"
import { backupNeed, meets } from "../../shared/services/modules"
import { mcpGraphGrant } from "./restore-guards"
import { assignmentDiff, liveFields } from "./backup-diff"
import { delegatedToken, publicItem, type BackupItem, type McpBackupReader, type ReadContext } from "./backup-reader"
import { McpRequestError } from "./route-adapter"

const itemType = (folder: string) => typeForFolder(folder === "DeviceCompliancePolicies" ? "CompliancePolicies" : folder)

export function readGraph(token: string, context: ReadContext): GraphCall {
  const caller = graphCaller(token, (input, init) => fetch(input, { ...init, signal: context.signal }), {
    tenant: context.tenantId, refreshToken: () => delegatedToken(context, "graph.microsoft.com", true),
    beforeAttempt: () => context.signal.throwIfAborted(),
  })
  return async (method, path, body, options) => {
    if (method !== "GET") throw new Error("An MCP comparison can only read Graph.")
    const result = await caller(method, path, body, options)
    if (result.status === 401) throw new McpRequestError(401, "Sign in to this tenant in TenuVault.")
    return result
  }
}

export async function auditGraph(context: ReadContext): Promise<GraphCall | null> {
  const token = await delegatedToken(context, "graph.microsoft.com").catch(() => undefined)
  const granted = token ? mcpGraphGrant(token) : undefined
  return token && granted?.kind === "delegated" && granted.permissions.has("AuditLog.Read.All") ? readGraph(token, context) : null
}

export async function compareWithLive(context: ReadContext, backup: McpBackupReader, items: BackupItem[]) {
  const supported = items.some(item => {
    const type = itemType(item.folder)
    return type && type.volume !== "large"
  })
  let graph: GraphCall | undefined
  const permissions = new Set<string>()
  if (supported) {
    try {
      const token = await delegatedToken(context, "graph.microsoft.com")
      const granted = mcpGraphGrant(token)
      if (granted?.kind !== "delegated") throw new McpRequestError(401, "A delegated sign-in is required.")
      for (const scope of granted.permissions) permissions.add(scope)
      graph = readGraph(token, context)
    } catch {
      context.signal.throwIfAborted()
      return { requiresUserAction: "sign_in", missingScopes: [], items: [], warnings: ["Sign in to this tenant in TenuVault."] }
    }
  }
  const missing = new Set<string>()
  const results = []
  const warnings = new Set<string>()
  let signInRequired = false
  for (const item of items) {
    context.signal.throwIfAborted()
    const base = publicItem(item)
    const type = itemType(item.folder)
    const need = type && backupNeed(type.folder, "delegated")
    if (!type || type.volume === "large" || need === "unsupported" || !graph) {
      results.push({ ...base, status: "unsupported" })
      continue
    }
    const missingScopes = (need ?? []).filter(alternatives => !meets([alternatives], permissions)).map(alternatives => alternatives[0]!)
    if (missingScopes.length) {
      missingScopes.forEach(scope => missing.add(scope))
      results.push({ ...base, status: "unsupported", requiresUserAction: "consent_scopes", missingScopes })
      continue
    }
    try {
      const snapshot = await backup.snapshot(item)
      const current = await readLive(graph, type, item.itemId) ?? (backup.owned ? await locateLive(graph, type, snapshot) : undefined)
      if (!current) { results.push({ ...base, status: "missing_in_live" }); continue }
      const { assignments: _a, ...wanted } = typeof current.id === "string" ? { ...snapshot, id: current.id } : snapshot
      const { assignments: _b, ...now } = current
      const hidden = Array.isArray(backup.metadata.RedactedFolders) && backup.metadata.RedactedFolders.includes(item.folder)
      if (hidden) warnings.add("Redacted values were not compared.")
      const fields = liveFields(...serviceComparison(hidden, wanted, now), 4096)
      const assignments = assignmentDiff(type, ...serviceComparison(hidden, snapshot, current))
      const matches = hidden ? !fields.fields.length && !("fields" in assignments && assignments.fields.length) :
        sameSnapshot(wanted, now) && (assignmentsUnread(type, snapshot) || sameSnapshot(snapshot.assignments ?? [], current.assignments ?? []))
      results.push({ ...base, status: matches ? "matches" : "modified", ...fields, assignments })
    } catch (error) {
      context.signal.throwIfAborted()
      if (error instanceof McpRequestError && error.status === 401) signInRequired = true
      const warning = error instanceof McpRequestError && error.status !== 401
        ? "The backup snapshot could not be read."
        : "Graph could not read this item. Check the tenant sign-in and the account's read role."
      warnings.add(warning)
      results.push({ ...base, status: "unsupported", warning })
    }
  }
  if (missing.size) warnings.add("Grant the listed Graph read scopes in TenuVault.")
  return { items: results, missingScopes: [...missing], warnings: [...warnings],
    ...(signInRequired ? { requiresUserAction: "sign_in" } : missing.size ? { requiresUserAction: "consent_scopes" } : {}) }
}
