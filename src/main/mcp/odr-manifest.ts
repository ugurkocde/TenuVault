import {
  mcpBridgeChannelArguments,
  mcpServerNameForBridgeChannel,
  type McpBridgeChannelName,
} from "./bridge-path"
import { MCPB_READ_TOOL_SUMMARIES } from "./mcpb-bundle"

export interface WindowsOdrManifestInputs {
  odrAppVersionText: string
  odrBridgeChannel: McpBridgeChannelName
  // Absolute path of the installed bridge, e.g. under process.resourcesPath.
  odrBridgeExecutablePath: string
  // The exact initialize result the live server returns. Windows requires
  // static_responses to match the runtime responses exactly, so the
  // caller captures these from the running server instead of duplicating
  // the tool schemas here.
  odrStaticInitializeResult: Record<string, unknown>
  // The exact tools array from the live server's tools/list response.
  odrStaticToolsList: Array<Record<string, unknown>>
}

// Builds the manifest JSON for `odr.exe mcp add <manifest-path>`: an MCP
// Bundle manifest plus the _meta.com.microsoft.windows static_responses
// the Windows On-Device Agent Registry validates against at runtime.
const ODR_BRIDGE_EXECUTABLE_NAME = "tenuvault-mcp.exe"

export function buildWindowsOdrManifest(odrManifestInputs: WindowsOdrManifestInputs) {
  const odrBridgeExecutableName = odrManifestInputs.odrBridgeExecutablePath.split(/[\\/]/).at(-1)
  if (odrBridgeExecutableName !== ODR_BRIDGE_EXECUTABLE_NAME) {
    throw new Error("The Windows ODR manifest must point at tenuvault-mcp.exe.")
  }
  if (typeof odrManifestInputs.odrStaticInitializeResult.protocolVersion !== "string") {
    throw new Error("The Windows ODR manifest needs the live server initialize result.")
  }
  if (odrManifestInputs.odrStaticToolsList.length === 0) {
    throw new Error("The Windows ODR manifest needs the live server tools list.")
  }
  const odrServerName = mcpServerNameForBridgeChannel(odrManifestInputs.odrBridgeChannel)
  return {
    manifest_version: "0.3",
    name: odrServerName,
    display_name: odrManifestInputs.odrBridgeChannel === "lab" ? "TenuVault Lab" : "TenuVault",
    version: odrManifestInputs.odrAppVersionText,
    description: "Chat with your TenuVault Intune and Entra backups from a local AI client, without exporting Microsoft Graph credentials.",
    author: { name: "Ugur Koc" },
    license: "BUSL-1.1",
    server: {
      type: "binary",
      entry_point: odrBridgeExecutableName,
      mcp_config: {
        command: odrManifestInputs.odrBridgeExecutablePath,
        args: mcpBridgeChannelArguments(odrManifestInputs.odrBridgeChannel),
        env: {},
      },
    },
    tools: MCPB_READ_TOOL_SUMMARIES.map(odrToolSummary => ({ ...odrToolSummary })),
    compatibility: { platforms: ["win32"] },
    _meta: {
      "com.microsoft.windows": {
        static_responses: {
          initialize: odrManifestInputs.odrStaticInitializeResult,
          "tools/list": { tools: odrManifestInputs.odrStaticToolsList },
        },
      },
    },
  }
}

export function serializeWindowsOdrManifest(odrManifestInputs: WindowsOdrManifestInputs): string {
  return `${JSON.stringify(buildWindowsOdrManifest(odrManifestInputs), null, 2)}\n`
}
