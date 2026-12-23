/** Exercise the built UI and preload against the real setup service in a disposable Electron main process. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

// Run only through the development inspector. Nothing in the shipped app
// exposes a fixture switch, test license, mock account or alternate endpoint.
async function installFixture() {
  const req = process.getBuiltinModule("module").createRequire(process.cwd() + "/smoke.cjs")
  const { BrowserWindow, ipcMain } = req("electron")
  const { join } = req("node:path")
  const { mkdirSync, writeFileSync } = req("node:fs")
  const { module: { localMcpFixture, tenantId, privateId, backupId } } = await req("vite")
    .runnerImport(join(process.cwd(), "test/mcp/client-smoke-fixture.ts"), { configFile: false })
  const f = globalThis.mcpSetupFixture = localMcpFixture({}, pending => {
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send("mcp:pendingAction", pending)
  })
  const directory = join(f.home, ".copilot")
  const file = join(directory, "mcp-config.json")
  mkdirSync(directory)
  writeFileSync(file, JSON.stringify({ mcpServers: { existing: { command: "unrelated" } } }))
  for (const [channel, method] of Object.entries({
    getScreenState: "screenState", status: "sidebarStatus", setSettings: "applySettingsPatch",
    selfTest: "selfTest", installClient: "installClient", uninstallClient: "uninstallClient",
  })) {
    ipcMain.removeHandler("mcp:" + channel)
    ipcMain.handle("mcp:" + channel, (_event, ...args) => f.setup[method](...args))
  }
  for (const [channel, method] of Object.entries({
    pendingAction: "pending", refreshActionGates: "refresh", resolveAction: "resolve",
  })) {
    ipcMain.removeHandler("mcp:" + channel)
    ipcMain.handle("mcp:" + channel, (_event, ...args) => f.review[method](...args))
  }
  return { file, env: f.env, binary: f.binary, tenantId, privateId, backupId }
}

export async function verifyLocalSetup({ main, evaluate, waitFor }) {
  const click = async label => {
    const button = `[...document.querySelectorAll("button")].find(el => (el.getAttribute("aria-label") ?? el.textContent.trim()) === ${JSON.stringify(label)})`
    assert(await waitFor(`!!(${button}) && !(${button}).disabled`), "Missing or disabled " + label)
    await evaluate(`(${button}).click()`)
  }
  const visible = text => waitFor(`document.querySelector("main")?.innerText.includes(${JSON.stringify(text)})`)
  const status = () => evaluate("window.tenuvault.mcp.status()")
  const client = new Client({ name: "Local setup check", version: "1" })
  try {
    const { file, env, binary, tenantId, privateId, backupId } = await main.evaluate(`(${installFixture})()`)
    const read = () => JSON.parse(readFileSync(file, "utf8")).mcpServers
    await evaluate("location.reload()")
    assert(await visible("Choose tenants to share"), "No tenant selector")
    assert.equal((await status()).enabled, false)
    assert(await evaluate(`document.querySelector('[aria-label="Install GitHub Copilot"]').disabled`))
    await evaluate(`[...document.querySelectorAll("main label")].find(label => label.innerText.includes("${tenantId}")).querySelector('[role="checkbox"]').click()`)
    await click("Install GitHub Copilot")
    const text = await evaluate(`document.querySelector('[role="dialog"]').innerText`)
    assert(text.includes("outside your Microsoft tenant") && text.includes("Local MCP cannot click") && text.includes(tenantId) && !text.includes(privateId))
    await click("Cancel")
    assert.equal(read().tenuvault, undefined)
    assert.equal((await status()).enabled, false)
    await click("Install GitHub Copilot")
    await click("Turn on and install")
    assert(await visible("Uninstall"), "The client was not installed")
    assert.equal((await status()).serverRunning, true)
    assert.equal((await status()).mode, "read-only")
    const entry = read().tenuvault
    assert.equal(entry.command, binary)
    assert.deepEqual(entry.args, ["--channel", "stable"])
    assert.equal(entry.type, "stdio")
    await click("Test local server")
    assert(await visible("Local server responded in"), "Bundled bridge test failed")
    await client.connect(new StdioClientTransport({ command: entry.command, args: entry.args, env, stderr: "pipe" }))
    const readTools = (await client.listTools()).tools.map(tool => tool.name)
    assert(readTools.includes("get_backup_health") && !readTools.includes("request_restore") && !readTools.includes("start_backup"))
    assert(client.getInstructions().includes("Do not switch to computer control"))
    const health = await client.callTool({ name: "get_backup_health", arguments: {} })
    assert.equal(health.structuredContent.storage.unreadableFiles, 7)
    assert(health.structuredContent.warnings.includes("narrower_than_current_scope"))
    const result = await client.callTool({ name: "list_tenants", arguments: {} })
    assert.deepEqual(result.structuredContent.tenants.map(tenant => tenant.tenantId), [tenantId])
    assert.equal((await client.callTool({ name: "list_backups", arguments: { tenantId: privateId } })).isError, true)
    await click("Refresh")
    assert(await visible("Local setup check"), "Client call missing from Recent activity")

    const mode = async value => {
      const radio = `document.querySelector('input[name="mcpAccess"][value="${value}"]')`
      assert(await waitFor(`!!${radio}?.matches(":enabled")`))
      await evaluate(`${radio}.click()`)
      assert(await waitFor(`${radio}?.checked && ${radio}.matches(":enabled")`))
      assert.equal((await status()).mode, value)
    }
    const writes = () => main.evaluate("globalThis.mcpSetupFixture.writes")
    const dialog = `document.querySelector('[role="dialog"]')`
    const checkDialog = async (label) => {
      assert(await waitFor(`${dialog}?.innerText.includes("${label}")`), "Approval did not appear for " + label)
      assert(await waitFor(`document.activeElement?.textContent.trim() === "Deny"`), "The safe action must have focus")
      const details = await evaluate(`${dialog}.innerText`)
      assert(details.includes(tenantId) && details.includes("Local setup check"))
    }
    await mode("guarded-actions")
    assert.equal((await client.listTools()).tools.length, readTools.length + 2)
    const backup = client.callTool({ name: "start_backup", arguments: {} })
    void backup.catch(() => {})
    await checkDialog("Approve backup from AI client?")
    await click("Deny")
    assert.equal((await backup).structuredContent.status, "denied")
    assert(await waitFor(`!${dialog}`))
    assert.deepEqual(await writes(), [])

    const preview = await client.callTool({ name: "preview_restore", arguments: {
      backupId, mode: "replace", items: [{ folder: "DeviceConfigurations", itemId: "policy-1" }],
    } })
    assert(preview.structuredContent?.previewId, "No preview was returned")
    const request = () => client.callTool({ name: "request_restore", arguments: {
      previewId: preview.structuredContent.previewId, reason: "Replace a fictional policy",
    } })
    const restore = request()
    void restore.catch(() => {})
    await checkDialog("Approve restore from AI client?")
    assert((await evaluate(`${dialog}.innerText`)).includes("Fixture policy"))
    await click("Review later in Local MCP")
    assert(await waitFor(`!${dialog}`))
    assert(await visible("Pending approvals (1)"))
    await click("Review")
    await checkDialog("Approve restore from AI client?")
    assert(await evaluate(`[...${dialog}.querySelectorAll('button')].find(el => el.textContent.includes('Approve & Execute')).disabled`))
    assert.deepEqual(await writes(), [])
    await evaluate(`${dialog}.querySelector('[role="checkbox"]').click()`)
    await main.evaluate("globalThis.mcpSetupFixture.verification.allow = false")
    await click("Approve & Execute")
    assert(await waitFor(`${dialog}?.innerText.includes("Device verification was cancelled")`))
    assert.deepEqual(await writes(), [])
    await main.evaluate("globalThis.mcpSetupFixture.verification.allow = true")
    await click("Approve & Execute")
    const applied = await restore
    assert.equal(applied.structuredContent.status, "completed")
    assert.equal(applied.structuredContent.results[0].outcome, "updated")
    assert.equal((await request()).structuredContent.actionId, applied.structuredContent.actionId)
    assert.deepEqual(await writes(), ["/api/restore-backup"])
    assert(await waitFor(`!${dialog}`))
    await mode("read-only")
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), readTools)
    await client.close()
    await click("Uninstall GitHub Copilot")
    await click("Uninstall")
    assert(await waitFor(`!!document.querySelector('[aria-label="Install GitHub Copilot"]:not(:disabled)')`))
    assert.deepEqual(read(), { existing: { command: "unrelated" } })
    await click("Enable local MCP server")
    assert(await visible("Choose tenants to share"))
    assert.equal((await status()).serverRunning, false)
    console.log("Local MCP setup passed. Verified tenant selection, consent, install, self-test, reads, activity, denial, deferred review, confirmed replacement against the fixture, duplicate prevention, removal and shutdown.")
  } finally {
    await client.close().catch(() => undefined)
    await main.evaluate("globalThis.mcpSetupFixture?.close()")
  }
}
