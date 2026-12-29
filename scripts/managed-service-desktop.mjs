// Real packaged renderer, preload, IPC and local Windows service. No main-process inspector.
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { createDevToolsConnector } from "./devtools-client.mjs"
import { disableAutoUpdate, RUN_SWITCH } from "./smoke-update-policy.mjs"

const [, , exe, tenant] = process.argv
const profile = mkdtempSync(join(tmpdir(), "tenuvault-smoke-"))
const port = 9300 + Math.floor(Math.random() * 400)
const record = { id: 1, name: "Contoso Ltd", domain: "contoso.onmicrosoft.com", tags: [],
  credentials: { tenantId: tenant, appId: tenant, clientSecret: "tenuvault-desktop-delegated-auth" },
  resources: { subscriptionId: "local", resourceGroupName: "local", storageAccountName: "tvlocal-" + tenant, automationAccountName: "" } }
let policy, app, page
try {
  policy = await disableAutoUpdate()
  if (policy.error) throw new Error(policy.error)
  const args = [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, "--proxy-server=http://127.0.0.1:1"]
  if (policy.token) args.push(`${RUN_SWITCH}=${policy.token}`)
  app = spawn(exe, args, { cwd: dirname(exe), stdio: "ignore" })
  await once(app, "spawn")
  const connect = createDevToolsConnector(() => "Packaged desktop exit code: " + app.exitCode)
  page = await connect(`http://127.0.0.1:${port}/json/list`, t => t.type === "page" && t.url.startsWith("file:"))
  for (let i = 0; i < 100; i++) {
    if (await page.evaluate("!!window.tenuvault?.backups?.effectiveAccess").catch(() => false)) break
    await sleep(100)
  }
  const result = await page.evaluate(`(async () => {
    const { storage, backups } = window.tenuvault
    const tenant = ${JSON.stringify(tenant)}
    await storage.setItem("tenuvault_tenants", ${JSON.stringify(JSON.stringify([record]))})
    await storage.setItem("tenuvault_selected_tenant", "1")
    const access = await backups.effectiveAccess(tenant)
    const snapshot = await backups.access(tenant)
    let refused = false
    try { await backups.runManaged(tenant) }
    catch (error) { refused = error.message.includes("A Backup Operator assignment is required") }
    return [access.governed, access.available, access.mode, !!access.rights["access.manage"],
      !!access.rights["backup.run"], snapshot.revision > 0, refused]
  })()`)
  assert.deepEqual(result, [true, true, "roles", true, false, true, true])
  console.log("PASS packaged desktop effective access, assignment read and run refusal")
} finally {
  page?.ws.close()
  try {
    if (app?.pid && app.exitCode === null && app.signalCode === null) {
      const exited = once(app, "exit")
      // Chromium children can otherwise keep the profile and package locked.
      const killed = spawnSync(join(process.env.SystemRoot, "System32", "taskkill.exe"),
        ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore", timeout: 10000 })
      if (killed.status !== 0) app.kill()
      await exited
    }
  } finally {
    try {
      if (policy && !policy.restore()) process.exitCode = 1
    } finally {
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  }
}
