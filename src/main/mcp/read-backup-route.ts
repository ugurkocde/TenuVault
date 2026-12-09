import { assignmentsUnread } from "../../shared/intune/read"
import { itemName, typeForFolder, type Item } from "../../shared/intune/registry"
import { restoreCapabilities } from "../../shared/intune/restore-plan"
import { settingDefinitionIds } from "../../shared/intune/settings-catalog"
import { describePolicy } from "../../shared/oib/policy-settings"
import { allows, type Plan } from "../../shared/plans"
import { executionMetadata } from "../api/execution-metadata"
import type { RouteModule } from "../api/host"
import { resolveSettingNames } from "../settings-catalog/names"
import { delegatedToken, publicItem, McpBackupReader, type BackupItem, type ReadContext } from "./backup-reader"
import { diffBackupPage } from "./backup-diff"
import { auditGraph, compareWithLive } from "./live-comparison"
import { PolicySearchService } from "./policy-search"
import { cappedRawJson, redactMcpPayload } from "./redactor"
import { McpRequestError } from "./route-adapter"

type DiffOptions = Parameters<typeof diffBackupPage>[2] & { includeActors?: boolean }
type ItemRef = Parameters<McpBackupReader["find"]>[0]
type BackupRead =
  | ({ operation: "snapshot"; includeAssignments?: boolean; includeRawJson?: boolean } & ItemRef)
  | ({ operation: "search" } & Parameters<PolicySearchService["search"]>[1])
  | ({ operation: "diff"; baseBackupId: string } & DiffOptions)
  | ({ operation: "previous"; baselineByFolder: Record<string, string> } & DiffOptions)
  | { operation: "live"; items?: ItemRef[]; folder?: string }

function assignmentSummary(snapshot: Item, type: Parameters<typeof assignmentsUnread>[0]) {
  const assignments = Array.isArray(snapshot.assignments) ? snapshot.assignments : []
  const byTargetType = new Map<string, number>()
  for (const assignment of assignments) {
    const target = assignment && typeof assignment === "object" && !Array.isArray(assignment) ? assignment.target : undefined
    const name = target && typeof target === "object" && !Array.isArray(target) ? target["@odata.type"] : undefined
    const kind = typeof name === "string" && /^#microsoft\.graph\.[a-zA-Z]+AssignmentTarget$/.test(name) ? name.split(".").at(-1)! : "unknown"
    byTargetType.set(kind, (byTargetType.get(kind) ?? 0) + 1)
  }
  return { count: assignments.length, available: !assignmentsUnread(type, snapshot), byTargetType: Object.fromEntries(byTargetType) }
}

async function snapshot(backup: McpBackupReader, input: Extract<BackupRead, { operation: "snapshot" }>) {
  const item = await backup.find(input)
  if (!item) throw new McpRequestError(404, "The selected item is absent from the backup inventory.")
  const raw = await backup.snapshot(item)
  const safe = redactMcpPayload(raw) as Item
  const { assignments: _assignments, ...settings } = safe
  const type = typeForFolder(item.folder === "DeviceCompliancePolicies" ? "CompliancePolicies" : item.folder)
  const name = (type ? itemName(type, safe) : item.displayName).slice(0, 512)
  const catalog = await resolveSettingNames(settingDefinitionIds(settings).slice(0, 500))
  const description = describePolicy({ source: backup.backupId, folder: type?.folder ?? item.folder, name, snapshot: settings }, catalog.names)
  const capabilities = type && restoreCapabilities(type, raw)
  return {
    backupId: backup.backupId, ...publicItem(item), displayName: name,
    metadata: { createdDateTime: safe.createdDateTime, lastModifiedDateTime: safe.lastModifiedDateTime, ownerVerified: backup.owned },
    canCopy: !!capabilities && !capabilities.blocker,
    canReplace: backup.owned && !!capabilities && !capabilities.replaceBlocker,
    settings: description.settings.slice(0, 100).map(({ technical: _technical, ...row }) => row),
    totalSettings: description.total,
    settingsTruncated: description.total > 100,
    ...(input.includeAssignments !== false ? {
      assignments: assignmentSummary(safe, type),
    } : {}),
    ...(input.includeRawJson ? cappedRawJson(input.includeAssignments === false ? settings : safe) : {}),
  }
}

function previousPairs(baselines: Record<string, string>, folder?: string) {
  const pairs = new Map<string, Set<string>>()
  for (const [type, id] of Object.entries(baselines)) {
    if (folder && folder !== type) continue
    const types = pairs.get(id) ?? new Set<string>()
    types.add(type)
    pairs.set(id, types)
  }
  return pairs
}

async function readBackup(context: ReadContext, input: BackupRead & { backupId: string; mcpPlan: Plan }) {
  const { backupId } = input
  const storage = await delegatedToken(context, "storage.azure.com")
  const backup = await McpBackupReader.open(context, storage, backupId)
  const open = (id: string) => McpBackupReader.open(context, storage, id)
  switch (input.operation) {
    case "snapshot":
      return snapshot(backup, input)
    case "search":
      return new PolicySearchService().search(backup, { ...input, signal: context.signal })
    case "diff":
    case "previous": {
      const pairs = input.operation === "diff" ? [{ before: await open(input.baseBackupId) }]
        : await Promise.all([...previousPairs(input.baselineByFolder, input.folder)].map(async ([id, folders]) => ({ before: await open(id), folders })))
      const attribution = input.includeActors && allows(input.mcpPlan, "changeReports") ? () => auditGraph(context) : undefined
      return diffBackupPage(backup, pairs, input, context.tenantId, context.signal, attribution)
    }
    case "live": {
      const items: BackupItem[] = []
      const missing: ItemRef[] = []
      let truncated = false
      if (input.items) {
        for (const ref of input.items) {
          const item = await backup.find(ref)
          if (item) items.push(item)
          else missing.push(ref)
        }
      } else {
        const result = await backup.page(input.folder, 0, 25)
        items.push(...result.items)
        truncated = result.nextOffset !== null
      }
      const result = await compareWithLive(context, backup, items)
      return { backupId, ...result, items: [...result.items, ...missing.map(item => ({ ...item, status: "unsupported", warning: "This item is absent from the backup inventory." }))], truncated }
    }
  }
}

export const mcpBackupRoute: RouteModule = {
  POST: async request => {
    // Main-only metadata cannot be supplied by a renderer or a nested HTTP request.
    if (executionMetadata.getStore()?.trigger !== "mcp") return Response.json({ error: "Forbidden" }, { status: 403 })
    try {
      const body = await request.json()
      const { tenantId, appId, clientSecret, storageAccountName } = body
      const result = await readBackup({ tenantId, appId, clientSecret, storageAccountName, signal: request.signal }, body)
      return Response.json(redactMcpPayload(result))
    } catch (error) {
      if (error instanceof McpRequestError) return Response.json({ error: error.message }, { status: error.status })
      return Response.json({ error: "The backup could not be read or compared." }, { status: 500 })
    }
  },
}
