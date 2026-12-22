import {
  mcpBridgeChannelArguments,
  mcpServerNameForBridgeChannel,
  type McpBridgeChannelName,
} from "./bridge-path"
import type { McpMode } from "./config"
import { MCP_TOOL_DESCRIPTIONS } from "./tool-catalog"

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
  const info = odrManifestInputs.odrStaticInitializeResult.serverInfo as { name?: unknown; version?: unknown } | undefined
  if (info?.name !== odrServerName || info.version !== odrManifestInputs.odrAppVersionText) {
    throw new Error("The running server does not match this TenuVault installation.")
  }
  // ODR validates the summary against tools/list. Do not advertise action tools
  // when the live server has hidden them in read-only mode.
  const tools = odrManifestInputs.odrStaticToolsList.map(({ name, description }) => {
    if (typeof name !== "string" || !Object.hasOwn(MCP_TOOL_DESCRIPTIONS, name) || typeof description !== "string") {
      throw new Error("The live server returned an invalid Windows tool description.")
    }
    return { name, description }
  })
  return {
    manifest_version: "0.3",
    name: odrServerName,
    display_name: `TenuVault${odrManifestInputs.odrBridgeChannel === "lab" ? " Lab" : ""} Local MCP`,
    version: odrManifestInputs.odrAppVersionText,
    description: "Local MCP connects this client to selected TenuVault backups on this computer. Cloud models receive tool results outside your Microsoft tenant.",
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
    tools,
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

/** A Windows registration captures a fixed server version, command and set of tools. */
export function windowsOdrRegistrationMatches(
  text: string, version: string, channel: McpBridgeChannelName, command: string, mode: McpMode,
): boolean {
  const saved = JSON.parse(text) as ReturnType<typeof buildWindowsOdrManifest>
  const config = saved.server?.mcp_config
  const responses = saved._meta?.["com.microsoft.windows"]?.static_responses
  const tools = responses?.["tools/list"]?.tools
  const expected = Object.entries(MCP_TOOL_DESCRIPTIONS).filter(([name]) =>
    mode === "guarded-actions" || (name !== "start_backup" && name !== "request_restore"))
  if (saved.name !== mcpServerNameForBridgeChannel(channel) || saved.version !== version ||
      config?.command !== command || JSON.stringify(config.args) !== JSON.stringify(mcpBridgeChannelArguments(channel)) ||
      !Array.isArray(saved.tools) || !Array.isArray(tools) || saved.tools.length !== expected.length || tools.length !== expected.length) return false
  return expected.every(([name, description]) =>
    saved.tools.some(item => item.name === name && item.description === description) &&
    tools.some(item => item.name === name && item.description === description))
}

export function serializeWindowsOdrManifest(odrManifestInputs: WindowsOdrManifestInputs): string {
  return `${JSON.stringify(buildWindowsOdrManifest(odrManifestInputs), null, 2)}\n`
}
