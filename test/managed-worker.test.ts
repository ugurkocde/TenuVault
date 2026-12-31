import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto"
import { Duplex } from "node:stream"
import { once } from "node:events"
import { connect, createServer, type Socket } from "node:net"
import { createInterface } from "node:readline"
import { SERVICE_SCHEMAS, managedHandshake } from "../src/shared/managed-backup"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it, vi } from "vitest"
import * as runner from "../src/main/managed-backup/runner"
import * as targets from "../src/main/managed-backup/targets"
import { managedResult, readServiceUpdate, serveWorker, startWorker } from "../src/main/managed-backup/worker"
import { recordRequestError, startupError, workerStartupLog } from "../src/main/managed-backup/startup"
import { workerArguments } from "../src/main/managed-backup/launch"
import { CopyQueue } from "../src/main/managed-backup/copies"
import { HistoryReader } from "../src/main/managed-backup/history"
import * as emulator from "../src/main/storage/blob-emulator"
import { BACKUP_CONTAINER, localStorageAccountName } from "../src/shared/constants"

const tenant = randomUUID()

function serviceCredentials() {
  const master = randomBytes(32)
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const iat = Math.floor(Date.now() / 1000)
  const body = Buffer.from(JSON.stringify({ v: 2, tenantId: tenant, status: "granted", plan: "pro", iat, exp: iat + 3600 })).toString("base64url")
  const token = body + "." + sign(null, Buffer.from(body), privateKey).toString("base64url")
  return { master, token, publicKeys: [publicKey.export({ type: "spki", format: "pem" }).toString()] }
}

it.each([
  { version: 5, roles: false, access: false },
  { version: 3, roles: false, access: false },
  { version: 2, roles: true, access: false },
  { version: 2, roles: false, access: true },
  { version: SERVICE_SCHEMAS.roles.multiple + 1, roles: false, access: false },
])("refuses incompatible service state before modifying it ($version, $roles, $access)", ({ version, roles, access }) => {
  const root = mkdtempSync(join(tmpdir(), "tv-service-schema-"))
  try {
    writeFileSync(join(root, "deployment.json"), JSON.stringify(access ? { access: {} } : { destinations: [] }))
    const path = join(root, "managed.sqlite")
    const db = new DatabaseSync(path)
    try {
      db.exec(`PRAGMA user_version=${version}`)
      if (roles) db.exec("CREATE TABLE access_history(revision INTEGER PRIMARY KEY)")
    } finally { db.close() }
    const before = readFileSync(path)
    expect(() => startWorker(tenant, root, "1.0", [], randomBytes(32))).toThrow("Unsupported service database")
    expect(readFileSync(path)).toEqual(before)
    expect(existsSync(join(root, "state.bin"))).toBe(false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it("keeps a legacy queue writable after failed activation, then migrates every intent on explicit redeployment", async () => {
  const root = mkdtempSync(join(tmpdir(), "tv-service-rollback-"))
  const deployment = join(root, "deployment.json")
  const path = join(root, "managed.sqlite")
  const master = randomBytes(32)
  const folder = { kind: "folder", root: join(root, "copies") }
  const id = randomUUID()
  const attempts = [3, 5, 7]
  const legacyWrite = (db: DatabaseSync, job: number) => db.prepare(
    "INSERT INTO intents(destination, tenant, job, body, next_try, attempts) VALUES(?,?,?,?,?,?)",
  ).run(id, tenant, String(job), Buffer.from([job]), 100 + job, attempts[job]!)
  try {
    writeFileSync(deployment, JSON.stringify({ secondary: folder }))
    const old = new DatabaseSync(path)
    old.exec(`PRAGMA user_version=2;
      CREATE TABLE intents(destination TEXT NOT NULL, tenant TEXT NOT NULL, job TEXT NOT NULL PRIMARY KEY,
        body BLOB NOT NULL, next_try INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0)`)
    legacyWrite(old, 0)
    old.close()
    const pipe = new Duplex({
      read() { this.push("TVS1 operators " + master.toString("base64") + "\n" + managedHandshake("3.0") + "\n"); this.push(null) },
      write(_chunk, _encoding, done) { done() },
    })
    await expect(serveWorker(tenant, root, "3.0", [], pipe, phase => {
      if (phase !== "ready") return
      // Simulate new work before Windows has accepted the startup probe.
      const active = new DatabaseSync(path)
      try { legacyWrite(active, 1) } finally { active.close() }
      throw new Error("Host activation failed")
    })).rejects.toThrow("Host activation failed")
    const previous = new DatabaseSync(path)
    try {
      expect(previous.prepare("PRAGMA user_version").get()?.user_version).toBe(2)
      expect(previous.prepare("PRAGMA table_info(intents)").all().filter(column => column.pk).map(column => column.name)).toEqual(["job"])
      legacyWrite(previous, 2)
    } finally { previous.close() }
    writeFileSync(deployment, JSON.stringify({ destinations: [folder, { ...folder, root: join(root, "share") }] }))
    const worker = startWorker(tenant, root, "3.0", [], master)
    await worker.stop()
    const upgraded = new DatabaseSync(path)
    try {
      expect(upgraded.prepare("PRAGMA user_version").get()?.user_version).toBe(SERVICE_SCHEMAS.operators.multiple)
      expect(upgraded.prepare("PRAGMA table_info(intents)").all().find(column => column.name === "destination")?.pk).toBe(2)
      expect(upgraded.prepare("SELECT job, hex(body) AS data, next_try, attempts FROM intents ORDER BY job").all())
        .toEqual(attempts.map((count, i) => ({ job: String(i), data: "0" + i, next_try: 100 + i, attempts: count })))
    } finally { upgraded.close() }
  } finally { rmSync(root, { force: true, recursive: true }) }
})

it("rejects nested roots, aliases and a copy that overlaps the primary", async () => {
  const root = mkdtempSync(join(tmpdir(), "tv-service-roots-"))
  const { master, token, publicKeys } = serviceCredentials()
  const start = (...roots: string[]) => {
    writeFileSync(join(root, "deployment.json"), JSON.stringify({ destinations: roots.map(path => ({ kind: "folder", root: path })) }))
    return startWorker(tenant, root, "3.0", publicKeys, master)
  }
  const first = join(root, "copies"), alias = join(root, "alias"), primary = join(root, "Backups")
  try {
    mkdirSync(first)
    mkdirSync(primary)
    symlinkSync(first, alias, "junction")
    expect(() => start(first, join(first, "nested"))).toThrow("Review deployment")
    expect(() => start(first, first)).toThrow("Review deployment")
    expect(() => start(first, alias, primary)).toThrow("Review deployment")
    for (const roots of [[first, alias], [primary]]) {
      const worker = start(...roots)
      try {
        const actor = "S-1-5-21"
        const { status } = await worker.dispatch(actor, { token, request: { action: "read" } })
        const policy = { schedule: { tenantId: tenant, enabled: false, frequency: "daily" as const, time: "01:00", timeZone: "UTC" },
          scope: { excluded: [] }, secondaryId: status.secondaryId, additionalId: status.copies?.destinations?.[1]?.destinationId, retentionDays: 30 }
        await expect(worker.dispatch(actor, { token, request: { action: "save", expected: 0, policy } })).rejects.toThrow("separate folders")
      } finally { await worker.stop() }
    }
  } finally { rmSync(root, { force: true, recursive: true }) }
})

it.each(["running", "queued"])("rechecks %s work before removing a destination after an asynchronous probe", async state => {
  const root = mkdtempSync(join(tmpdir(), "tv-service-probe-"))
  const { master, token, publicKeys } = serviceCredentials()
  const actor = "S-1-5-21"
  const destinations = ["first", "replacement"].map(path => ({ kind: "folder", root: join(root, path) }))
  for (const item of destinations) mkdirSync(item.root)
  writeFileSync(join(root, "deployment.json"), JSON.stringify({ destinations }))
  const worker = startWorker(tenant, root, "3.0", publicKeys, master)
  const read = async () => (await worker.dispatch(actor, { request: { action: "read" } })).status
  const tick = vi.spyOn(runner, "runManagedTick")
  const probe = vi.spyOn(targets, "checkDestination")
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  try {
    const initial = await read()
    const secondaryId = initial.secondaryId!
    const replacement = initial.copies!.destinations![1]!.destinationId!
    const policy = { schedule: { tenantId: tenant, enabled: false, frequency: "daily" as const, time: "01:00", timeZone: "UTC" },
      scope: { excluded: [] }, secondaryId, retentionDays: 30 }
    await worker.dispatch(actor, { token, request: { action: "save", expected: 0, policy } })
    tick.mockImplementationOnce(async host => {
      if (state === "running") await blocked
      else host.queue.prepare(secondaryId, { tenantId: tenant, jobId: "new", auth: "app-only", storageAccountName: localStorageAccountName(tenant),
        backupId: "backup-2026-12-15-010000", manifest: "{}" }, master)
      return { staging: "queued", delivery: "idle" }
    })
    probe.mockImplementationOnce(async () => {
      worker.activate()
      await new Promise(resolve => setImmediate(resolve))
    })
    await expect(worker.dispatch(actor, { token, request: { action: "save", expected: 1, policy: { ...policy, secondaryId: replacement } } }))
      .rejects.toThrow(state === "running" ? "run finishes" : "pending transfers")
    expect(await read()).toMatchObject({ revision: 1, policy: { secondaryId }, pending: state === "running" ? 0 : 1 })
  } finally {
    release()
    await worker.stop()
    tick.mockRestore()
    probe.mockRestore()
    rmSync(root, { force: true, recursive: true })
  }
})

it("constructs a local worker pipe from a canonical tenant and a 32-digit lowercase hex nonce", () => {
  const nonce = "0123456789abcdef".repeat(2)
  const argv = ["TenuVault.exe", "--managed-worker", tenant, nonce]
  expect(workerArguments(argv)).toEqual({ tenant, path: "\\\\.\\pipe\\TenuVaultWorker-" + tenant + "-" + nonce })
  for (const extra of ["--hidden", "--user-data-dir=test", "--scheduled-run"]) expect(() => workerArguments([...argv, extra])).toThrow()
  expect(() => workerArguments(argv.slice(0, 3))).toThrow()
  expect(() => workerArguments([argv[0]!, "--other", tenant, nonce])).toThrow()
  for (const invalid of ["../other", "A" + tenant.slice(1), tenant + "\n"]) {
    expect(() => workerArguments([...argv.slice(0, 2), invalid, nonce])).toThrow()
  }
  for (const invalid of ["", nonce.slice(1), nonce + "0", nonce.toUpperCase(), "g" + nonce.slice(1),
    nonce + "\n", "\\\\remote\\pipe\\" + nonce, "../" + nonce, "--hidden"]) {
    expect(() => workerArguments([...argv.slice(0, 3), invalid])).toThrow()
  }
})

it("logs the startup failure before scheduling a single Electron exit", async () => {
  const exit = vi.fn()
  let ready!: () => void
  const startupComplete = new Promise<void>(resolve => { ready = resolve })
  vi.doMock("electron", () => ({ app: { exit, whenReady: () => startupComplete } }))
  const { startup } = await import("../src/main/managed-backup/startup")
  const failed = vi.spyOn(startup, "failed").mockImplementation(() => {})
  try {
    const { failWorker } = await import("../src/main/managed-backup/entry")
    const error = new Error("test failure")
    failWorker(error)
    failWorker(error)
    expect(failed).toHaveBeenCalledExactlyOnceWith(error)
    await new Promise(resolve => setImmediate(resolve))
    expect(exit).not.toHaveBeenCalled()
    ready()
    await startupComplete
    expect(exit).not.toHaveBeenCalled()
    await new Promise(resolve => setImmediate(resolve))
    expect(exit).toHaveBeenCalledExactlyOnceWith(1)
  } finally {
    failed.mockRestore()
    vi.doUnmock("electron")
  }
})

it("records only safe startup messages and stops logging once requests can arrive", () => {
  const root = mkdtempSync(join(tmpdir(), "tv-service-test-"))
  try {
    const log = workerStartupLog()
    const file = join(root, "worker-startup.log")
    writeFileSync(file, "x".repeat(32768))
    log.verified(root)
    log.mark("whenReady")
    const error = Object.assign(new SyntaxError("Invalid deployment: " + tenant), { code: "EACCES", name: tenant })
    log.failed(error)
    log.mark("ready")
    const lines = readFileSync(file, "utf8")
    expect(lines).toContain("SyntaxError EACCES Invalid startup data")
    expect(lines).toContain("whenReady")
    expect(lines).not.toContain(tenant)
    expect(lines.length).toBeLessThan(512)
    log.failed(new Error("Service key unavailable"))
    expect(readFileSync(file, "utf8")).toBe(lines)
    expect(startupError(new Error("Incompatible service host"))).toBe("Error Incompatible service host")
    expect(startupError({ code: tenant, message: tenant })).toBe("Error Worker initialization failed")
  } finally { rmSync(root, { force: true, recursive: true }) }
})

it("caps request diagnostics and omits untrusted actions, messages, names and codes", () => {
  const root = mkdtempSync(join(tmpdir(), "tv-service-test-"))
  try {
    const file = join(root, "Logs", "request-errors.log")
    const error = Object.assign(new TypeError(root), { code: "EACCES", name: tenant })
    recordRequestError(root, "read", "copies", error)
    recordRequestError(root, tenant, "execute", { code: tenant, message: root, name: tenant })
    const lines = readFileSync(file, "utf8").trim().split("\n")
    expect(lines).toEqual([expect.stringMatching(/^[\dT:.Z-]+ action=read step=copies TypeError EACCES$/),
      expect.stringMatching(/^[\dT:.Z-]+ action=unknown step=execute Error$/)])
    writeFileSync(file, "x".repeat(32767))
    recordRequestError(root, "read", "caller", new Error("Invalid service key"))
    expect(readFileSync(file, "utf8")).toMatch(/^[\dT:.Z-]+ action=read step=caller Error\n$/)
  } finally { rmSync(root, { force: true, recursive: true }) }
})

it("reads the latest update beside the host even when a failed update leaves the worker running", () => {
  const root = mkdtempSync(join(tmpdir(), "tv-service-test-"))
  try {
    const exe = join(root, "app", "TenuVault.exe")
    const record = join(root, "update.json")
    expect(readServiceUpdate(exe)).toBeUndefined()
    for (const result of ["updated", "failed"]) {
      for (const version of ["0.8.0", "0.7.0-nightly.20261217125250", "0.7.0-rc.2+build.7"]) {
        const update = { time: "2026-12-15T00:00:00.0000000Z", version, result }
        writeFileSync(record, JSON.stringify(update))
        expect(readServiceUpdate(exe)).toEqual(update)
      }
    }
    writeFileSync(record, JSON.stringify({ time: "2026-12-15T00:00:00Z", version: "0.7.0-nightly..1", result: "updated" }))
    expect(readServiceUpdate(exe)).toBeUndefined()
    writeFileSync(record, "{")
    expect(readServiceUpdate(exe)).toBeUndefined()
  } finally { rmSync(root, { force: true, recursive: true }) }
})

it("distinguishes partial and unconfirmed runs", () => {
  expect(managedResult({ status: "Completed", failures: 1 })).toBe("Partial")
  expect(managedResult({ status: "Completed", coverage: "incomplete" })).toBe("Partial")
  expect(managedResult({ status: "Failed", commitUnconfirmed: true })).toBe("Commit unconfirmed")
})

it("keeps the newest entitlement, holds old intents and pauses after primary replacement", async () => {
  const root = mkdtempSync(join(tmpdir(), "tv-worker-"))
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const master = randomBytes(32)
  const now = Math.floor(Date.now() / 1000)
  const proof = (iat: number, exp: number) => {
    const body = Buffer.from(JSON.stringify({ v: 2, tenantId: tenant, status: "granted", plan: "pro", iat, exp })).toString("base64url")
    return body + "." + sign(null, Buffer.from(body), privateKey).toString("base64url")
  }
  const token = proof(now, now + 3600)
  const actor = "S-1-5-21"
  const start = (account?: string) => {
    writeFileSync(join(root, "deployment.json"), JSON.stringify({ account }))
    return startWorker(tenant, root, "1.0", [publicKey.export({ type: "spki", format: "pem" }).toString()], master)
  }
  let worker = start()
  try {
    const { status } = await worker.dispatch(actor, { token, request: { action: "saved" } })
    const older = await worker.dispatch(actor, { token: proof(now - 1, now + 1800), request: { action: "read" } })
    expect(older.status.expires).toBe(status.expires)
    expect(status.savedKey).toBe(true)
    const policy = { schedule: { tenantId: tenant, enabled: false, frequency: "daily" as const, time: "01:00", timeZone: "UTC" },
      scope: { excluded: [] }, secondaryId: null, retentionDays: 30 }
    await worker.dispatch(actor, { token, request: { action: "save", expected: 0, policy,
      connection: { clientId: tenant, name: "Example", storage: { kind: "local" } } } })
    const connection = { clientId: randomUUID(), name: "Updated", storage: { kind: "local" as const } }
    const second = "S-1-5-22"
    await worker.dispatch(second, { token, request: { action: "save", expected: 1, policy, connection } })
    await expect(worker.dispatch(actor, { token, request: { action: "save", expected: 0, policy } })).rejects.toThrow("Policy changed")
    await worker.dispatch(actor, { token, request: { action: "recovery" } })
    await worker.stop()
    worker = start()
    const read = await worker.dispatch(second, { request: { action: "read" } })
    expect(read.status.connection).toEqual(connection)
    expect(read.status.operations?.slice(0, 3)).toMatchObject([
      { action: "recovery", actor, completed: true, time: expect.stringMatching(/Z$/) },
      { action: "save", actor, completed: false },
      { action: "save", actor: second, completed: true },
    ])
    const run = vi.spyOn(runner, "runManagedTick")
    try {
      for (const outcome of ["Completed", "Partial"] as const) {
        const folder = outcome === "Completed" ? "backup-2026-12-15-010000" : "backup-2026-12-16-010000"
        const record = { TenantId: tenant, RunId: "job", BackupFolder: folder, AuthMode: "app-only", Status: "Success",
          Failures: 0, Coverage: outcome === "Completed" ? "Complete" : "Incomplete",
          SkippedTypes: outcome === "Completed" ? [] : ["Unexpected"] }
        const reconciled = await runner.committedRun({ readJson: async () => record }, tenant, { folder, job: "job", account: status.account })
        if (!reconciled) throw new Error("Missing record")
        run.mockResolvedValueOnce({ staging: "disabled", delivery: "idle", reconciled })
        worker.activate()
        await worker.stop()
        worker = start()
      }
      const after = await worker.dispatch(actor, { request: { action: "read" } })
      expect(after.status.last?.status).toBe("Partial")
      expect(after.status.lastSuccess).toMatchObject({ backup: "backup-2026-12-15-010000", time: "2026-12-15T01:00:00.000Z" })
    } finally { run.mockRestore() }
    await worker.stop()
    worker = start("examplestorage")
    const azure = { kind: "azure" as const, storageAccountName: "examplestorage", subscriptionId: randomUUID(),
      resourceGroupName: "example", location: "westeurope" }
    await worker.dispatch(actor, { token, request: { action: "save", expected: 2, policy, connection: { ...connection, storage: azure } } })
    let expected = 3
    for (const storage of [connection.storage, { ...azure, storageAccountName: "different" }, undefined]) {
      const updated = { clientId: randomUUID(), name: "Updated " + expected, storage }
      await worker.dispatch(second, { token, request: { action: "save", expected: expected++, policy, connection: updated } })
      const joined = await worker.dispatch(actor, { request: { action: "read" } })
      expect(joined.status.connection).toEqual({ ...updated, storage: azure })
    }
    await worker.stop()
    const db = new DatabaseSync(join(root, "managed.sqlite"))
    policy.schedule.enabled = true
    db.prepare("UPDATE policy_history SET policy=?").run(JSON.stringify(policy))
    new CopyQueue(db).prepare(randomUUID(), { tenantId: tenant, jobId: "old", auth: "app-only", storageAccountName: localStorageAccountName(tenant),
      backupId: "backup-2026-12-15-010000", manifest: "{}" }, master)
    db.close()
    worker = start("otheraccount")
    const updated = await worker.dispatch(actor, { request: { action: "read" } })
    expect(updated.status).toMatchObject({ savedKey: false, stagingPending: true, pending: 1, policy: { schedule: { enabled: false } } })
    expect(updated.status.connection).toBeUndefined()
    expect(updated.status.expires).toBe(status.expires)
  } finally { await worker.stop(); rmSync(root, { force: true, recursive: true }) }
})

it("checks host versions before opening state and rejects incomplete worker connections", async () => {
  const root = mkdtempSync(join(tmpdir(), "tv-service-test-"))
  try {
    writeFileSync(join(root, "deployment.json"), "{}")
    const key = "TVS1 operators " + randomBytes(32).toString("base64") + "\n"
    const phases: string[] = []
    const call = (lines: string[]) => serveWorker(tenant, root, "1.0", [],
      new Duplex({
        read() { for (const line of lines) this.push(line); this.push(null) },
        write(_chunk, _encoding, done) { done() },
      }), phase => phases.push(phase))
    await expect(call([key, managedHandshake("2.0") + "\n"])).rejects.toThrow("Incompatible")
    expect(phases).toEqual(["waiting for key", "key received", "waiting for handshake", "handshake"])
    await expect(call([])).rejects.toThrow("Host closed input")
    await expect(call([key])).rejects.toThrow("Host closed input")
    expect(existsSync(join(root, "managed.sqlite"))).toBe(false)
  } finally { rmSync(root, { force: true, recursive: true }) }
})

it("reads the initial service status with a secondary folder over the private duplex connection", async () => {
  const root = mkdtempSync(join(tmpdir(), "tv-pipe-"))
  const args = workerArguments(["TenuVault.exe", "--managed-worker", tenant, randomBytes(16).toString("hex")])
  const path = process.platform === "win32" ? args.path : join(root, "worker.sock")
  const server = createServer()
  let worker: Socket | undefined, host: Socket | undefined
  try {
    const secondary = { kind: "folder", root: join(root, "TestCopies") }
    writeFileSync(join(root, "deployment.json"), JSON.stringify({ account: "", secondary, awsProfile: "", awsConfigFile: "" }))
    const { publicKey } = generateKeyPairSync("ed25519")
    server.listen(path)
    await once(server, "listening")
    const connection = once(server, "connection")
    worker = connect({ path })
    host = (await connection)[0] as Socket
    const frames = createInterface({ input: host })[Symbol.asyncIterator]()
    const phases: string[] = []
    const done = serveWorker(tenant, root, "1.0", [publicKey.export({ type: "spki", format: "pem" }).toString()], worker, phase => phases.push(phase))
    host.write("TVS1 operators " + randomBytes(32).toString("base64") + "\n")
    expect((await frames.next()).value).toBe("TVS1 READY")
    host.write(managedHandshake("1.0") + "\n")
    expect((await frames.next()).value).toBe(managedHandshake("1.0"))
    const send = async (id: number, body: string) => {
      host!.write(id + " S-1-5-21-123456789-1234567890-2345678901-1001 " + Buffer.from(body).toString("base64") + "\n")
      const frame = (await frames.next()).value as string
      expect(frame.startsWith(id + " ")).toBe(true)
      return JSON.parse(frame.slice(frame.indexOf(" ") + 1))
    }
    const read = '{"request":{"action":"read"}}'
    const status = { serviceVersion: "1.0", revision: 0, destination: secondary.root, stagingPending: false,
      savedKey: false, copies: { pending: 0, failed: 0 } }
    expect(await send(1, read)).toMatchObject({ status: { ...status, protocolVersion: 1, schemaVersion: 2 } })
    expect(await send(9, '{"protocolVersion":2,"request":{"action":"read"}}')).toMatchObject({ status: { ...status, protocolVersion: 2, schemaVersion: 2 } })
    expect(await send(2, "\uFEFF" + read)).toMatchObject({ status })
    expect(existsSync(secondary.root)).toBe(false)
    const log = join(root, "Logs", "request-errors.log")
    expect(existsSync(log)).toBe(false)
    expect(await send(3, "")).toHaveProperty("error")
    expect(await send(4, "{" + tenant)).toHaveProperty("error")
    expect(await send(5, JSON.stringify({ request: { action: tenant }, token: tenant }))).toHaveProperty("error")
    expect(await send(6, '{"request":{"action":"certificate"}}')).toMatchObject({ error: expect.stringMatching(/^Activate Pro/) })
    const db = new DatabaseSync(join(root, "managed.sqlite"))
    try {
      db.exec("DROP TABLE copies")
      expect(await send(7, read)).toHaveProperty("error")
      new CopyQueue(db)
    } finally { db.close() }
    expect(await send(8, read)).toMatchObject({ status })
    expect(readFileSync(log, "utf8").trim().split("\n").map(line => line.slice(25))).toEqual([
      "action=unknown step=frame Error", "action=unknown step=parse SyntaxError", "action=unknown step=authorize Error",
      "action=certificate step=authorize Error", "action=read step=copies Error ERR_SQLITE_ERROR",
    ])
    host.end()
    await done
    expect(phases).toEqual(["waiting for key", "key received", "waiting for handshake", "handshake", "ready"])
  } finally {
    host?.destroy()
    worker?.destroy()
    server.close()
    rmSync(root, { force: true, recursive: true })
  }
})

it("retries audit delivery with no entitlement while backups remain paused", async () => {
  const { AuditSink } = await import("../src/main/api/audit-sink")
  const retry = vi.spyOn(AuditSink.prototype, "retry")
  const root = mkdtempSync(join(tmpdir(), "tv-audit-worker-"))
  writeFileSync(join(root, "deployment.json"), "{}")
  const worker = startWorker(tenant, root, "1.0", [], randomBytes(32))
  try {
    worker.activate()
    await new Promise(resolve => setImmediate(resolve))
    expect(retry).toHaveBeenCalledOnce()
    const recovered = await worker.dispatch("S-1-5-21", { request: { action: "recoverAudit" } })
    expect(recovered.status.recoveryFailed).toBe(0)
  } finally {
    retry.mockRestore()
    await worker.stop()
    rmSync(root, { force: true, recursive: true })
  }
})

it.each([180_000, 177_850])("fits %i-byte manifests and resumes the remaining history through worker frames", async size => {
  const root = mkdtempSync(join(tmpdir(), "tv-history-pipe-"))
  const actor = "S-1-5-21-1-2-3-1122", administrator = "S-1-5-32-544"
  writeFileSync(join(root, "deployment.json"), JSON.stringify({ access: { administrator, actor } }))
  const folders = Array.from({ length: 5 }, (_, i) => "backup-2026-03-01-01010" + i)
  const storage = vi.spyOn(emulator, "handleLocalBlobRequest").mockImplementation(async (_, request) => {
    const folder = new URL(request.url).pathname.split("/")[2]
    return Response.json({ TenantId: tenant, BackupFolder: folder, Items: {}, Source: "x".repeat(folder === folders[4] ? 420_000 : size) })
  })
  const pipe = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      const line = chunk.toString()
      if (/^\d+ /.test(line)) this.emit(line.split(" ", 1)[0], line.slice(line.indexOf(" ") + 1).trimEnd())
      done()
    },
  })
  const done = serveWorker(tenant, root, "1.0", [], pipe)
  pipe.push("TVS1 roles " + randomBytes(32).toString("base64") + "\n" + managedHandshake("1.0") + "\n")
  try {
    let sequence = 0
    const batches: number[] = [], offsets: number[] = []
    const reader = new HistoryReader(async query => {
      const id = String(++sequence)
      const reply = once(pipe, id)
      pipe.push(id + " " + actor + "," + administrator + " " + Buffer.from(JSON.stringify({ request: { action: "broker", query } })).toString("base64") + "\n")
      const [body] = await reply
      expect(Buffer.byteLength(body)).toBeLessThanOrEqual(950_000)
      const { page, error, status } = JSON.parse(body)
      expect(error).toBeUndefined()
      expect(status.mode).toBe("roles")
      if (page.files) batches.push(page.files.length)
      if (query.operation === "get" && page.data) offsets.push(query.offset!)
      return page
    })
    const records = await Promise.all(folders.map(async folder => (await reader.read(BACKUP_CONTAINER, folder + "/metadata.json", false)).json()))
    expect(records.map(row => row.BackupFolder)).toEqual(folders)
    expect(records[4].Source.length).toBe(420_000)
    expect(batches).toEqual([3, 2])
    expect(offsets).toEqual([192 * 1024, 384 * 1024])
  } finally {
    pipe.push(null)
    await done
    storage.mockRestore()
    rmSync(root, { force: true, recursive: true })
  }
})

it("trusts the roles startup frame and token groups, returning a private ACL before every reply", async () => {
  const root = mkdtempSync(join(tmpdir(), "tv-role-pipe-"))
  const actor = "S-1-5-21-1-2-3-1122", group = "S-1-5-32-544", viewer = "S-1-12-1-1-2-3-4"
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const iat = Math.floor(Date.now() / 1000)
  const payload = Buffer.from(JSON.stringify({ v: 2, tenantId: tenant, status: "granted", plan: "pro", iat, exp: iat + 3600 })).toString("base64url")
  const token = payload + "." + sign(null, Buffer.from(payload), privateKey).toString("base64url")
  const request = (id: number, identity: string, request: unknown) =>
    id + " " + identity + " " + Buffer.from(JSON.stringify({ token, request, groups: [group] })).toString("base64")
  try {
    writeFileSync(join(root, "deployment.json"), JSON.stringify({ access: { administrator: group, actor } }))
    const handshake = managedHandshake("1.0")
    const lines = ["TVS1 roles " + randomBytes(32).toString("base64"), handshake,
      request(1, actor, { action: "read" }),
      request(2, actor + "," + group, { action: "saveAccess", expected: 1, assignments: [
        { sid: group, role: "administrator", workloads: ["intune", "entra"] }, { sid: viewer, role: "viewer", workloads: ["entra"] },
      ] }),
      request(3, actor + "," + viewer, { action: "read" }), request(4, actor + "," + viewer, { action: "recovery" })]
    const output: string[] = []
    const pipe = new Duplex({
      read() { this.push(lines.join("\n") + "\n"); this.push(null) },
      write(chunk, _encoding, done) { output.push(chunk.toString().trim()); done() },
    })
    await serveWorker(tenant, root, "1.0", [publicKey.export({ type: "spki", format: "pem" }).toString()], pipe)
    expect(output.slice(0, 4)).toEqual(["TVS1 READY", handshake, "ACL " + group, "ACL " + group])
    expect(JSON.parse(output[4]!.slice(2))).toMatchObject({ code: "denied" })
    for (const index of [5, 7, 9]) expect(output[index]).toBe("ACL " + group + "," + viewer)
    expect(JSON.parse(output[6]!.slice(2)).access.matchedSids).toEqual([group])
    expect(JSON.parse(output[8]!.slice(2)).status).toMatchObject({ caller: actor, mode: "roles", schemaVersion: 3, rights: { "history.read": ["entra"] } })
    expect(JSON.parse(output[10]!.slice(2))).toMatchObject({ code: "denied" })
    expect(output.join("")).not.toContain(token)
  } finally { rmSync(root, { force: true, recursive: true }) }
})

it("keeps historical worker admission checks disjoint from unsupported queues and roles", () => {
  const db = new DatabaseSync(":memory:")
  // Frozen predicates from the 0.7.0 nightly (524f90937), the multi-destination
  // worker (1f190b6d1) and the original roles worker, respectively.
  const legacy = () => Number(db.prepare("PRAGMA user_version").get()?.user_version) <= 2
  const multiple = () => {
    const savedSchema = Number(db.prepare("PRAGMA user_version").get()?.user_version)
    return !((savedSchema > 2 && savedSchema !== 4) || db.prepare("SELECT 1 FROM sqlite_master WHERE name='access_history'").get())
  }
  const singleRoles = () => Number(db.prepare("PRAGMA user_version").get()?.user_version) <= 3
  try {
    for (const [mode, versions] of Object.entries(SERVICE_SCHEMAS)) {
      if (mode === "roles") db.exec("CREATE TABLE access_history(revision INTEGER PRIMARY KEY)")
      for (const [format, version] of Object.entries(versions)) {
        db.exec(`PRAGMA user_version=${version}`)
        expect(legacy()).toBe(mode === "operators" && format === "single")
        expect(multiple()).toBe(mode === "operators")
        expect(singleRoles()).toBe(format === "single")
      }
    }
  } finally { db.close() }
})
