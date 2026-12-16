import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto"
import { Duplex, Readable } from "node:stream"
import { once } from "node:events"
import { connect, createServer, type Socket } from "node:net"
import { createInterface } from "node:readline"
import { managedHandshake } from "../src/shared/managed-backup"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import { managedResult, readServiceUpdate, serveWorker, startWorker } from "../src/main/managed-backup/worker"
import { startupError, workerStartupLog } from "../src/main/managed-backup/startup"
import { workerPipePath, workerTenant } from "../src/main/managed-backup/launch"
import { CopyQueue } from "../src/main/managed-backup/copies"
import { localStorageAccountName } from "../src/shared/constants"

const tenant = randomUUID()
it("accepts only a canonical tenant and no worker configuration switches", () => {
  const argv = ["TenuVault.exe", "--managed-worker", tenant]
  expect(workerTenant(argv)).toBe(tenant)
  for (const extra of ["--hidden", "--user-data-dir=test", "--scheduled-run"]) expect(() => workerTenant([...argv, extra])).toThrow()
  expect(() => workerTenant([...argv.slice(0, 2), "../other"])).toThrow()
})

it("accepts only a bounded local worker pipe name for this tenant on stdin", async () => {
  const name = "TenuVaultWorker-" + tenant + "-" + randomBytes(16).toString("hex")
  const read = (...chunks: string[]) => workerPipePath(tenant, Readable.from(chunks))
  expect(await read(name + "\n")).toBe("\\\\.\\pipe\\" + name)
  expect(await read("\uFEFF" + name.slice(0, 7), name.slice(7), "\r\n")).toBe("\\\\.\\pipe\\" + name)
  for (const invalid of ["", name, name + "\nextra", name.replace(tenant, randomUUID()) + "\n",
    name.slice(0, -1) + "\n", name.slice(0, -1) + "z\n", "\\\\remote\\pipe\\" + name + "\n",
    name + "/other\n", "x".repeat(129), "TVS1 " + randomBytes(32).toString("base64") + "\n"]) {
    await expect(read(invalid)).rejects.toThrow("Invalid worker pipe name")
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

it("reads the latest update beside the host even when a failed update leaves the worker running", () => {
  const root = mkdtempSync(join(tmpdir(), "tv-service-test-"))
  try {
    const exe = join(root, "app", "TenuVault.exe")
    const record = join(root, "update.json")
    expect(readServiceUpdate(exe)).toBeUndefined()
    for (const result of ["updated", "failed"]) {
      const update = { time: "2026-12-15T00:00:00.0000000Z", version: "0.8.0", result }
      writeFileSync(record, JSON.stringify(update))
      expect(readServiceUpdate(exe)).toEqual(update)
    }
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
    const key = "TVS1 " + randomBytes(32).toString("base64") + "\n"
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

it("exchanges the key, handshake and ordered requests on one private duplex connection", async () => {
  const root = mkdtempSync(join(tmpdir(), "tv-pipe-"))
  const name = "TenuVaultWorker-" + tenant + "-" + randomBytes(16).toString("hex")
  const path = process.platform === "win32" ? await workerPipePath(tenant, Readable.from([name + "\n"])) : join(root, "worker.sock")
  const server = createServer()
  let worker: Socket | undefined, host: Socket | undefined
  try {
    writeFileSync(join(root, "deployment.json"), "{}")
    server.listen(path)
    await once(server, "listening")
    const connection = once(server, "connection")
    worker = connect({ path })
    host = (await connection)[0] as Socket
    const frames = createInterface({ input: host })[Symbol.asyncIterator]()
    const phases: string[] = []
    const done = serveWorker(tenant, root, "1.0", [], worker, phase => phases.push(phase))
    host.write("TVS1 " + randomBytes(32).toString("base64") + "\n")
    expect((await frames.next()).value).toBe("TVS1 READY")
    host.write(managedHandshake("1.0") + "\n")
    expect((await frames.next()).value).toBe(managedHandshake("1.0"))
    for (const id of [1, 2]) {
      host.write(id + " S-1-5-21 " + Buffer.from(JSON.stringify({ request: { action: "read" } })).toString("base64") + "\n")
      const frame = (await frames.next()).value as string
      expect(frame.startsWith(id + " ")).toBe(true)
      expect(JSON.parse(frame.slice(2)).status).toMatchObject({ serviceVersion: "1.0", revision: 0 })
    }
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
