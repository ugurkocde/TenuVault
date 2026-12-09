import JSZip from "jszip"
import {
  mcpBridgeChannelArguments,
  mcpBridgeExecutableNameForPlatform,
  mcpServerNameForBridgeChannel,
  type McpBridgeChannelName,
} from "./bridge-path"

// Kept in step with the read tools registered in tools.ts so the Claude
// Desktop install screen describes what the server actually offers.
export const MCPB_READ_TOOL_SUMMARIES = [
  { name: "list_tenants", description: "List connected tenants covered by TenuVault Pro or MSP." },
  { name: "list_backups", description: "List backups for the selected tenant." },
  { name: "get_backup_details", description: "Read a backup manifest and its paginated item inventory." },
  { name: "get_policy_snapshot", description: "Read a backed-up policy and its redacted settings." },
  { name: "search_policies", description: "Search the backup inventory by policy name, ID, or setting value." },
  { name: "diff_backups", description: "Compare two backup inventories and their redacted field changes." },
  { name: "what_changed_since_previous", description: "Compare a backup with the previous comparable backup for each folder." },
  { name: "compare_backup_with_live", description: "Compare up to 25 backed-up items with the live tenant." },
  { name: "get_audit_log", description: "Read tenant audit entries and recent MCP activity." },
  { name: "preview_restore", description: "Preview what restoring up to 10 backed-up items would do, without changing anything." },
  { name: "request_restore", description: "Ask the admin in TenuVault to approve a previewed restore. Never runs without in-app approval." },
  { name: "start_backup", description: "Ask the admin in TenuVault to approve starting a backup, unless auto-allow is on." },
  { name: "get_action_status", description: "Read the live state of an MCP action or a backup job." },
] as const

export interface McpbManifestInputs {
  mcpbAppVersionText: string
  mcpbBridgeChannel: McpBridgeChannelName
  mcpbTargetPlatformName: NodeJS.Platform
}

export interface McpbBundleInputs extends McpbManifestInputs {
  mcpbBridgeBytes: Buffer
}

function mcpbEntryPointForPlatform(mcpbTargetPlatformName: NodeJS.Platform): string {
  if (mcpbTargetPlatformName !== "darwin" && mcpbTargetPlatformName !== "win32") {
    throw new Error("Desktop Extension bundles are only available on macOS and Windows.")
  }
  return `server/${mcpBridgeExecutableNameForPlatform(mcpbTargetPlatformName)}`
}

// Platform-specific MCP Bundle manifest (manifest_version 0.3). The
// embedded bridge still finds TenuVault through mcp-runtime.json, so the
// bundle keeps working if the app moves, but it freezes the bridge build
// for the exported OS and architecture.
export function buildMcpbManifest(mcpbManifestInputs: McpbManifestInputs) {
  const mcpbEntryPoint = mcpbEntryPointForPlatform(mcpbManifestInputs.mcpbTargetPlatformName)
  const mcpbServerName = mcpServerNameForBridgeChannel(mcpbManifestInputs.mcpbBridgeChannel)
  return {
    manifest_version: "0.3",
    name: mcpbServerName,
    display_name: mcpbManifestInputs.mcpbBridgeChannel === "lab" ? "TenuVault Lab" : "TenuVault",
    version: mcpbManifestInputs.mcpbAppVersionText,
    description: "Chat with your TenuVault Intune and Entra backups from a local AI client, without exporting Microsoft Graph credentials.",
    author: { name: "Ugur Koc" },
    license: "BUSL-1.1",
    server: {
      type: "binary",
      entry_point: mcpbEntryPoint,
      mcp_config: {
        command: `\${__dirname}/${mcpbEntryPoint}`,
        args: mcpBridgeChannelArguments(mcpbManifestInputs.mcpbBridgeChannel),
        env: {},
      },
    },
    tools: MCPB_READ_TOOL_SUMMARIES.map(mcpbToolSummary => ({ ...mcpbToolSummary })),
    compatibility: { platforms: [mcpbManifestInputs.mcpbTargetPlatformName] },
  }
}

export async function createMcpbBundleBytes(mcpbBundleInputs: McpbBundleInputs): Promise<Buffer> {
  const mcpbManifest = buildMcpbManifest(mcpbBundleInputs)
  const mcpbEntryPoint = mcpbManifest.server.entry_point
  const mcpbArchive = new JSZip()
  mcpbArchive.file("manifest.json", `${JSON.stringify(mcpbManifest, null, 2)}\n`)
  mcpbArchive.file(mcpbEntryPoint, mcpbBundleInputs.mcpbBridgeBytes, {
    unixPermissions: mcpbBundleInputs.mcpbTargetPlatformName === "win32" ? 0o644 : 0o755,
  })
  return mcpbArchive.generateAsync({ type: "nodebuffer", compression: "DEFLATE" })
}
