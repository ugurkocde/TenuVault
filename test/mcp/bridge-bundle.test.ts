import { join } from "node:path"
import JSZip from "jszip"
import { describe, expect, it } from "vitest"
import {
  mcpBridgeChannelArguments,
  mcpBridgeExecutableNameForPlatform,
  mcpServerNameForBridgeChannel,
  resolveBundledMcpBridgePath,
} from "../../src/main/mcp/bridge-path"
import { buildMcpbManifest, createMcpbBundleBytes } from "../../src/main/mcp/mcpb-bundle"
import { MCP_TOOL_DESCRIPTIONS } from "../../src/main/mcp/tool-catalog"
import { buildWindowsOdrManifest, serializeWindowsOdrManifest, type WindowsOdrManifestInputs } from "../../src/main/mcp/odr-manifest"

describe("bundled MCP bridge path", () => {
  it("resolves the packaged bridge under resourcesPath/mcp", () => {
    expect(resolveBundledMcpBridgePath({
      mcpBridgeIsPackaged: true,
      mcpBridgeResourcesPath: "/Applications/TenuVault.app/Contents/Resources",
      mcpBridgeAppPath: "/unused",
      mcpBridgePlatformName: "darwin",
    })).toBe(join("/Applications/TenuVault.app/Contents/Resources", "mcp", "tenuvault-mcp"))
    expect(resolveBundledMcpBridgePath({
      mcpBridgeIsPackaged: true,
      mcpBridgeResourcesPath: "C:/Program Files/TenuVault/resources",
      mcpBridgeAppPath: "/unused",
      mcpBridgePlatformName: "win32",
    })).toBe(join("C:/Program Files/TenuVault/resources", "mcp", "tenuvault-mcp.exe"))
  })

  it("resolves the development bridge under resources/mcp/<arch>", () => {
    expect(resolveBundledMcpBridgePath({
      mcpBridgeIsPackaged: false,
      mcpBridgeResourcesPath: "/unused",
      mcpBridgeAppPath: "/repo",
      mcpBridgePlatformName: "linux",
      mcpBridgeArchName: "arm64",
    })).toBe(join("/repo", "resources", "mcp", "arm64", "tenuvault-mcp"))
    expect(resolveBundledMcpBridgePath({
      mcpBridgeIsPackaged: false,
      mcpBridgeResourcesPath: "/unused",
      mcpBridgeAppPath: "/repo",
      mcpBridgePlatformName: "win32",
      mcpBridgeArchName: "x64",
    })).toBe(join("/repo", "resources", "mcp", "x64", "tenuvault-mcp.exe"))
  })

  it("names the executable and server per platform and channel", () => {
    expect(mcpBridgeExecutableNameForPlatform("win32")).toBe("tenuvault-mcp.exe")
    expect(mcpBridgeExecutableNameForPlatform("darwin")).toBe("tenuvault-mcp")
    expect(mcpServerNameForBridgeChannel("stable")).toBe("tenuvault")
    expect(mcpServerNameForBridgeChannel("lab")).toBe("tenuvault-lab")
    expect(mcpBridgeChannelArguments("lab")).toEqual(["--channel", "lab"])
  })
})

describe("Claude Desktop .mcpb bundle builder", () => {
  it("builds a manifest_version 0.3 binary manifest for macOS stable", () => {
    const mcpbManifest = buildMcpbManifest({ mcpbAppVersionText: "0.7.0", mcpbBridgeChannel: "stable", mcpbTargetPlatformName: "darwin" })
    expect(mcpbManifest.manifest_version).toBe("0.3")
    expect(mcpbManifest.name).toBe("tenuvault")
    expect(mcpbManifest.version).toBe("0.7.0")
    expect(mcpbManifest.server).toEqual({
      type: "binary",
      entry_point: "server/tenuvault-mcp",
      mcp_config: { command: "${__dirname}/server/tenuvault-mcp", args: ["--channel", "stable"], env: {} },
    })
    expect(mcpbManifest.compatibility.platforms).toEqual(["darwin"])
    expect(mcpbManifest.tools.map(mcpbTool => mcpbTool.name)).toEqual(Object.keys(MCP_TOOL_DESCRIPTIONS))
    expect(mcpbManifest.tools).toHaveLength(13)
  })

  it("builds a lab manifest with the Windows executable", () => {
    const mcpbManifest = buildMcpbManifest({ mcpbAppVersionText: "0.7.0", mcpbBridgeChannel: "lab", mcpbTargetPlatformName: "win32" })
    expect(mcpbManifest.name).toBe("tenuvault-lab")
    expect(mcpbManifest.display_name).toBe("TenuVault Lab Local MCP")
    expect(mcpbManifest.server.entry_point).toBe("server/tenuvault-mcp.exe")
    expect(mcpbManifest.server.mcp_config.args).toEqual(["--channel", "lab"])
  })

  it("refuses platforms Claude Desktop does not run on", () => {
    expect(() => buildMcpbManifest({ mcpbAppVersionText: "0.7.0", mcpbBridgeChannel: "stable", mcpbTargetPlatformName: "linux" }))
      .toThrow("only available on macOS and Windows")
  })

  it("packs the manifest and bridge bytes into a zip archive", async () => {
    const mcpbBridgeBytes = Buffer.from("fake bridge bytes")
    const mcpbBundleBytes = await createMcpbBundleBytes({
      mcpbAppVersionText: "0.7.0", mcpbBridgeChannel: "stable", mcpbTargetPlatformName: "darwin", mcpbBridgeBytes,
    })
    const mcpbArchive = await JSZip.loadAsync(mcpbBundleBytes)
    expect(Object.keys(mcpbArchive.files).sort()).toEqual(["manifest.json", "server/tenuvault-mcp"])
    const mcpbManifest = JSON.parse(await mcpbArchive.file("manifest.json")!.async("string"))
    expect(mcpbManifest.manifest_version).toBe("0.3")
    expect(mcpbManifest.server.type).toBe("binary")
    expect(Number(mcpbArchive.file("server/tenuvault-mcp")!.unixPermissions) & 0o777).toBe(0o755)
    expect(await mcpbArchive.file("server/tenuvault-mcp")!.async("nodebuffer")).toEqual(mcpbBridgeBytes)
  })
})

const odrManifestInputs: WindowsOdrManifestInputs = {
  odrAppVersionText: "0.7.0",
  odrBridgeChannel: "lab",
  odrBridgeExecutablePath: "C:\\Program Files\\TenuVault Lab\\resources\\mcp\\tenuvault-mcp.exe",
  odrStaticInitializeResult: {
    protocolVersion: "2025-03-26",
    capabilities: { tools: { listChanged: true } },
    serverInfo: { name: "tenuvault-lab", version: "0.7.0" },
  },
  odrStaticToolsList: [{ name: "list_tenants", description: "List tenants.", inputSchema: { type: "object", properties: {} } }],
}

describe("Windows ODR manifest generator", () => {
  it("embeds the absolute bridge command and exact static responses", () => {
    const odrManifest = buildWindowsOdrManifest(odrManifestInputs)
    expect(odrManifest.manifest_version).toBe("0.3")
    expect(odrManifest.name).toBe("tenuvault-lab")
    expect(odrManifest.server.type).toBe("binary")
    expect(odrManifest.server.mcp_config.command).toBe(odrManifestInputs.odrBridgeExecutablePath)
    expect(odrManifest.server.mcp_config.args).toEqual(["--channel", "lab"])
    expect(odrManifest.compatibility.platforms).toEqual(["win32"])
    expect(odrManifest.tools).toEqual([{ name: "list_tenants", description: "List tenants." }])
    expect(odrManifest._meta["com.microsoft.windows"].static_responses.initialize).toEqual(odrManifestInputs.odrStaticInitializeResult)
    expect(odrManifest._meta["com.microsoft.windows"].static_responses["tools/list"]).toEqual({ tools: odrManifestInputs.odrStaticToolsList })
    const odrSerialized = serializeWindowsOdrManifest(odrManifestInputs)
    expect(odrSerialized.endsWith("\n")).toBe(true)
    expect(JSON.parse(odrSerialized).name).toBe("tenuvault-lab")
  })

  it("rejects a manifest that does not point at the bridge or lacks live responses", () => {
    expect(() => buildWindowsOdrManifest({ ...odrManifestInputs, odrBridgeExecutablePath: "C:\\Tools\\other.exe" }))
      .toThrow("tenuvault-mcp.exe")
    expect(() => buildWindowsOdrManifest({ ...odrManifestInputs, odrStaticInitializeResult: {} }))
      .toThrow("initialize result")
    expect(() => buildWindowsOdrManifest({ ...odrManifestInputs, odrAppVersionText: "0.6.5" })).toThrow("does not match")
    expect(() => buildWindowsOdrManifest({ ...odrManifestInputs, odrBridgeChannel: "stable" })).toThrow("does not match")
    expect(() => buildWindowsOdrManifest({ ...odrManifestInputs, odrStaticToolsList: [] }))
      .toThrow("tools list")
  })
})
