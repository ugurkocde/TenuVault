import { join } from "node:path"

export type McpBridgeChannelName = "stable" | "lab"

export interface McpBridgePathInputs {
  mcpBridgeIsPackaged: boolean
  // process.resourcesPath in the packaged app.
  mcpBridgeResourcesPath: string
  // app.getAppPath() in development.
  mcpBridgeAppPath: string
  mcpBridgePlatformName: NodeJS.Platform
}

export function mcpBridgeExecutableNameForPlatform(mcpBridgePlatformName: NodeJS.Platform): string {
  return mcpBridgePlatformName === "win32" ? "tenuvault-mcp.exe" : "tenuvault-mcp"
}

// The bridge ships in extraResources (resources/mcp) when packaged and is
// built into the same folder by scripts/build-mcp-bridge.mjs in dev.
export function resolveBundledMcpBridgePath(mcpBridgePathInputs: McpBridgePathInputs): string {
  const mcpBridgeExecutableName = mcpBridgeExecutableNameForPlatform(mcpBridgePathInputs.mcpBridgePlatformName)
  if (mcpBridgePathInputs.mcpBridgeIsPackaged) return join(mcpBridgePathInputs.mcpBridgeResourcesPath, "mcp", mcpBridgeExecutableName)
  return join(mcpBridgePathInputs.mcpBridgeAppPath, "resources", "mcp", mcpBridgeExecutableName)
}

// Client configs register the bridge under this server name, matching the
// LocalMcpServer serverName (tenuvault / tenuvault-lab).
export function mcpServerNameForBridgeChannel(mcpBridgeChannel: McpBridgeChannelName): string {
  return mcpBridgeChannel === "lab" ? "tenuvault-lab" : "tenuvault"
}

export function mcpBridgeChannelArguments(mcpBridgeChannel: McpBridgeChannelName): string[] {
  return ["--channel", mcpBridgeChannel]
}
