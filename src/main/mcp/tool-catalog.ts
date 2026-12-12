/** Shared by the SDK registry and the install manifests shown by local clients. */
export const MCP_TOOL_DESCRIPTIONS = {
  list_tenants: "List the tenants the admin has shared through Local MCP.",
  list_backups: "List backups for the selected tenant.",
  get_backup_details: "Read a backup manifest and its paginated item inventory.",
  get_policy_snapshot: "Read a backed-up policy and its redacted settings.",
  search_policies: "Search the backup inventory by policy name, ID, or setting value.",
  diff_backups: "Compare two backup inventories and their redacted field changes.",
  what_changed_since_previous: "Compare a backup with the previous comparable backup for each folder.",
  compare_backup_with_live: "Compare up to 25 backed-up items with the live tenant.",
  get_audit_log: "Read tenant audit entries and recent MCP activity.",
  preview_restore: "Preview what restoring up to 10 backed-up items would do, without changing anything.",
  request_restore: "Ask the admin in TenuVault to approve a previewed restore. Never runs without in-app approval.",
  start_backup: "Request a backup with in-app approval unless auto-allowed. Use get_action_status with the returned jobId to check the backup.",
  get_action_status: "Read the live state of an MCP action or a backup job.",
} as const

export type McpToolName = keyof typeof MCP_TOOL_DESCRIPTIONS

export function mcpToolSummaries() {
  return Object.entries(MCP_TOOL_DESCRIPTIONS).map(([name, description]) => ({ name, description }))
}
