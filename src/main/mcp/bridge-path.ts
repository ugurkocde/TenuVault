import { join } from "node:path"

export type McpBridgeChannelName = "stable" | "lab"

export interface McpBridgePathInputs {
  mcpBridgeIsPackaged: boolean
  // process.resourcesPath in the packaged app.
  mcpBridgeResourcesPath: string
  // app.getAppPath() in development.
  mcpBridgeAppPath: string
  mcpBridgePlatformName: NodeJS.Platform
  // process.arch in development ("x64" | "arm64"); the packaged path has
  // no arch segment because the builder maps the matching arch folder in.
  mcpBridgeArchName?: string
}

export function mcpBridgeExecutableNameForPlatform(mcpBridgePlatformName: NodeJS.Platform): string {
  return mcpBridgePlatformName === "win32" ? "tenuvault-mcp.exe" : "tenuvault-mcp"
}

// The bridge ships in extraResources (resources/mcp) when packaged, mapped
// from the per-arch build folder, and is built into resources/mcp/<arch> by
// scripts/build-mcp-bridge.mjs in dev.
export function resolveBundledMcpBridgePath(mcpBridgePathInputs: McpBridgePathInputs): string {
  const mcpBridgeExecutableName = mcpBridgeExecutableNameForPlatform(mcpBridgePathInputs.mcpBridgePlatformName)
  if (mcpBridgePathInputs.mcpBridgeIsPackaged) return join(mcpBridgePathInputs.mcpBridgeResourcesPath, "mcp", mcpBridgeExecutableName)
  return join(mcpBridgePathInputs.mcpBridgeAppPath, "resources", "mcp", mcpBridgePathInputs.mcpBridgeArchName ?? process.arch, mcpBridgeExecutableName)
}

// Client configs register the bridge under this server name, matching the
// LocalMcpServer serverName (tenuvault / tenuvault-lab).
export function mcpServerNameForBridgeChannel(mcpBridgeChannel: McpBridgeChannelName): string {
  return mcpBridgeChannel === "lab" ? "tenuvault-lab" : "tenuvault"
}

export function mcpBridgeChannelArguments(mcpBridgeChannel: McpBridgeChannelName): string[] {
  return ["--channel", mcpBridgeChannel]
}
