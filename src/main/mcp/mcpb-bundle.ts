import JSZip from "jszip"
import {
  mcpBridgeChannelArguments,
  mcpBridgeExecutableNameForPlatform,
  mcpServerNameForBridgeChannel,
  type McpBridgeChannelName,
} from "./bridge-path"
import { mcpToolSummaries } from "./tool-catalog"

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
    display_name: `TenuVault${mcpbManifestInputs.mcpbBridgeChannel === "lab" ? " Lab" : ""} Local MCP`,
    version: mcpbManifestInputs.mcpbAppVersionText,
    description: "Local MCP connects this client to selected TenuVault backups on this computer. Cloud models receive tool results outside your Microsoft tenant.",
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
    tools: mcpToolSummaries(),
    compatibility: { platforms: [mcpbManifestInputs.mcpbTargetPlatformName] },
  }
}

export async function createMcpbBundleBytes(mcpbBundleInputs: McpbBundleInputs): Promise<Buffer> {
  const mcpbManifest = buildMcpbManifest(mcpbBundleInputs)
  const mcpbEntryPoint = mcpbManifest.server.entry_point
  const mcpbArchive = new JSZip()
  mcpbArchive.file("manifest.json", `${JSON.stringify(mcpbManifest, null, 2)}\n`)
  mcpbArchive.file(mcpbEntryPoint, mcpbBundleInputs.mcpbBridgeBytes, {
    // Anthropic's unpacker creates parents from file paths. A standalone
    // "server/" directory entry is otherwise treated as a file.
    createFolders: false,
    unixPermissions: mcpbBundleInputs.mcpbTargetPlatformName === "win32" ? 0o644 : 0o755,
  })
  return mcpbArchive.generateAsync({ type: "nodebuffer", platform: "UNIX", compression: "DEFLATE" })
}
