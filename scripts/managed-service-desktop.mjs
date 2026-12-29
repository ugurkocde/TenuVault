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
const record = { id: 1, name: "Contoso Ltd", domain: "contoso.onmicrosoft.com", tags: [],
  credentials: { tenantId: tenant, appId: tenant, clientSecret: "tenuvault-desktop-delegated-auth" },
  resources: { subscriptionId: "local", resourceGroupName: "local", storageAccountName: "tvlocal-" + tenant, automationAccountName: "" } }
if (exe === "--profiles") {
  const timeout = setTimeout(() => { console.error("Desktop profile checks timed out"); process.exit(1) }, 150_000)
  try { await testProfiles(...process.argv.slice(4)) }
  finally { clearTimeout(timeout) }
} else await testRunner()

// TenantProvider writes [] on first mount. Waiting only for preload races that write.
async function waitForEmptyProfile(page) {
  for (let i = 0; i < 150; i++) {
    if (await page.evaluate(`window.tenuvault?.storage.getItemSync("tenuvault_tenants") === "[]"`).catch(() => false)) return
    await sleep(100)
  }
  throw new Error("The renderer did not initialize an empty tenant profile")
}

async function testRunner() {
  const profile = mkdtempSync(join(tmpdir(), "tenuvault-smoke-"))
  const port = 9300 + Math.floor(Math.random() * 400)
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
    await waitForEmptyProfile(page)
    const result = await page.evaluate(`(async () => {
      const { storage, backups } = window.tenuvault
      const tenant = ${JSON.stringify(tenant)}
      await storage.setItem("tenuvault_tenants", ${JSON.stringify(JSON.stringify([record]))})
      await storage.setItem("tenuvault_selected_tenant", "1")
      const access = await backups.effectiveAccess(tenant)
      const snapshot = await backups.access(tenant)
      let refused = false
      try { await backups.runManaged(tenant) }
      catch (error) { refused = error.message === "A Backup Operator assignment is required for every workload in this backup." }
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
}

// PowerShell owns both process trees and their profiles, including on driver failure.
async function testProfiles(adminPort, adminSid, viewerPort, viewerSid, viewerGroup) {
  const pages = []
  const denied = "Access denied by the Windows service."
  const stale = "Policy changed. Reload before saving."
  const backupId = "backup-2026-12-16-010000"
  const phase = label => console.log("Desktop profiles: " + label)
  async function attach(port, sid, id, appId) {
    const connect = createDevToolsConnector(() => "No packaged renderer for profile " + id)
    const page = await connect(`http://127.0.0.1:${port}/json/list`, t => t.type === "page" && t.url.startsWith("file:"))
    pages.push(page)
    await waitForEmptyProfile(page)
    const profile = { ...record, id, credentials: { ...record.credentials, appId } }
    const evaluate = (fn, ...args) => page.evaluate(`(${fn})(window.tenuvault, ...${JSON.stringify([tenant, ...args])})`)
    const initialize = () => evaluate(async ({ storage, preferences }, _tenant, profile) => {
      await storage.setItem("tenuvault_tenants", JSON.stringify([profile]))
      await storage.setItem("tenuvault_selected_tenant", String(profile.id))
      await preferences.set({ firstBackupNoteSeen: profile.id === 1 })
    }, profile)
    const local = async () => {
      const isolated = await evaluate(async ({ storage, preferences, auth }, tenant, profile) => {
        const saved = JSON.parse(storage.getItemSync("tenuvault_tenants"))
        return saved?.length === 1 && saved[0].credentials.appId === profile.credentials.appId &&
          storage.getItemSync("tenuvault_selected_tenant") === String(profile.id) &&
          (await preferences.get()).firstBackupNoteSeen === (profile.id === 1) &&
          (await auth.connection(tenant))?.clientId === profile.credentials.appId && (await auth.accounts()).length === 0
      }, profile)
      assert.ok(isolated, "Profile settings, preferences or sign-in state crossed accounts")
    }
    const call = (method, ...args) => evaluate(({ backups }, tenant, method, args) => backups[method](tenant, ...args), method, args)
    const read = async () => {
      const status = await call("managed", { action: "read" })
      assert.equal(status.caller, sid)
      assert.equal(status.mode, "roles")
      return status
    }
    const access = async () => {
      const result = await call("effectiveAccess")
      assert.ok(result.governed && result.available && result.mode === "roles")
      return result.rights
    }
    const api = async (path, extra = {}, expected = 200) => {
      const response = await evaluate(async ({ api }, _tenant, profile, path, extra) => {
        const body = new TextEncoder().encode(JSON.stringify({ ...profile.credentials, ...profile.resources, ...extra }))
        const result = await api({ path: "/api/" + path, method: "POST", headers: { "content-type": "application/json" }, body })
        return { status: result.status, text: new TextDecoder().decode(result.body) }
      }, profile, path, extra)
      assert.equal(response.status, expected, path + " HTTP " + response.status)
      const body = JSON.parse(response.text)
      if (expected === 403) assert.ok(body.error === denied, path + " returned the wrong refusal")
      return body
    }
    return { initialize, local, read, access, api, call }
  }
  // Electron may append a stack trace to the IPC error. Compare the entire first line.
  const ipcMessage = error => error.message.split("\n")[0].replace(/^Error: /, "")
  const refused = (promise, message = denied) => assert.rejects(promise, error => ipcMessage(error) === message)
  try {
    phase("attach to both packaged renderers")
    const admin = await attach(adminPort, adminSid, 1, tenant)
    const viewer = await attach(viewerPort, viewerSid, 2, "c03c0000-0000-4000-8000-000000000002")
    phase("independent local settings and sign-in connections")
    await admin.initialize()
    await viewer.initialize()
    await Promise.all([admin.local(), viewer.local()])
    phase("verified service callers and role scopes")
    const administrator = await admin.access()
    const reader = await viewer.access()
    assert.deepEqual((await admin.read()).rights, administrator)
    assert.deepEqual((await viewer.read()).rights, reader)
    assert.deepEqual(administrator["access.manage"], ["intune", "entra"])
    assert.ok(!administrator["history.read"] && !administrator["backup.run"])
    assert.deepEqual(reader, { status: ["intune"], "history.list": ["intune"], "history.read": ["intune"] })
    const snapshot = await admin.call("access")
    assert.ok(snapshot.assignments.some(row => row.sid === viewerGroup && row.role === "viewer"))
    phase("shared history, workload filtering and secret masking")
    const listing = await viewer.api("list-backups")
    assert.ok(listing.backups.some(row => row.id === backupId))
    const { content } = await viewer.api("list-backup-contents", { backupId })
    assert.deepEqual(content.groups.flatMap(group => group.policies.map(item => item.path)), [backupId + "/DeviceConfigurations/one.json"])
    assert.ok(content.metadata.Items["DeviceConfigurations/one"].displayName === "[redacted by Windows service]")
    assert.ok(!JSON.stringify([listing, content]).includes("contoso-test-only"))
    phase("exact Administrator and Viewer refusals")
    await admin.api("list-backup-contents", { backupId }, 403)
    await viewer.api("download-backup", { backupId }, 403)
    await refused(viewer.call("managed", { action: "recovery" }))
    await refused(viewer.call("exportRecoveryKey"))
    await refused(viewer.call("runManaged"), "A Backup Operator assignment is required for every workload in this backup.")
    await refused(viewer.call("saveAccess", snapshot.revision, snapshot.assignments))

    // Viewer alone cannot read or edit policy. Add only the schedule-capable role
    // for both workloads in the current policy, then remove it in the same session.
    phase("grant Backup Operator and race two schedule saves")
    const grant = { sid: viewerSid, role: "backupOperator", workloads: ["intune", "entra"] }
    const granted = await admin.call("saveAccess", snapshot.revision, [...snapshot.assignments, grant])
    // Access checks for assignment reads always refresh the desktop's cached rights.
    await refused(viewer.call("access"))
    assert.deepEqual((await viewer.access())["schedule.edit"], grant.workloads)
    const apps = [admin, viewer]
    const before = await Promise.all(apps.map(app => app.read()))
    assert.equal(before[0].revision, before[1].revision)
    const save = (app, status, time) => app.call("managed", { action: "save", expected: status.revision,
      policy: { ...status.policy, schedule: { ...status.policy.schedule, time } } })
    const times = ["05:00", "06:00"]
    const edits = await Promise.allSettled(apps.map((app, i) => save(app, before[i], times[i])))
    const winner = edits.findIndex(edit => edit.status === "fulfilled")
    assert.ok(winner >= 0, "Neither schedule edit succeeded")
    const loser = 1 - winner
    assert.equal(edits[loser].status, "rejected")
    assert.equal(ipcMessage(edits[loser].reason), stale)
    const reload = await apps[loser].read()
    assert.equal(reload.revision, before[0].revision + 1)
    assert.equal(reload.policy.schedule.time, times[winner])
    const retry = await save(apps[loser], reload, before[0].policy.schedule.time)
    assert.equal(retry.revision, reload.revision + 1)
    phase("revoke Backup Operator in the running Viewer")
    await admin.call("saveAccess", granted.revision, snapshot.assignments)
    await refused(save(viewer, retry, "07:00"))
    await refused(viewer.call("access"))
    assert.deepEqual(await viewer.access(), reader)
    assert.ok(!(await viewer.read()).policy)
    assert.equal((await admin.read()).revision, retry.revision)
    await viewer.api("list-backup-contents", { backupId })
    await Promise.all([admin.local(), viewer.local()])
    console.log("PASS concurrent packaged desktops, shared history, role enforcement, stale edit and revocation")
  } finally {
    for (const page of pages) page.ws.close()
  }
}
