import { appendFileSync, mkdirSync, statSync, writeFileSync, writeSync } from "node:fs"
import { join } from "node:path"

type EarlyPhase = "process start" | "identity check" | "invalid arguments" | "identity refused" |
  "identity timeout" | "identity failed" | "startup exception"
export type WorkerPhase = "identity verified" | "paths set" | "waiting for whenReady" | "whenReady" |
  "waiting for worker pipe name" | "connecting to worker pipe" | "worker pipe connected" |
  "waiting for key" | "key received" | "waiting for handshake" | "handshake" | "ready"

const messages = new Set([
  "Invalid worker pipe name", "Unsupported service protocol", "Invalid service key", "Incompatible service host", "Unsupported service database",
  "Service key unavailable", "Unexpected local account", "Host closed input during startup",
  "unable to open database file", "database is locked", "database disk image is malformed",
])

// Native errors can include file names, command lines or fragments of the deployment JSON.
// Keep known diagnostics only, even when the error comes from a dependency.
export function startupError(error: unknown) {
  const name = error instanceof SyntaxError ? "SyntaxError" : error instanceof TypeError ? "TypeError" :
    error instanceof RangeError ? "RangeError" : "Error"
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  const reason = typeof code === "string" && /^(EACCES|EPERM|ENOENT|ENOSPC|EIO|EPIPE|EBADF|EINVAL|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ERR_SQLITE_ERROR|ERR_STREAM_DESTROYED)$/.test(code)
    ? code : undefined
  const message = error instanceof Error && messages.has(error.message) ? error.message :
    error instanceof SyntaxError ? "Invalid startup data" : "Worker initialization failed"
  return [name, reason, message].filter(Boolean).join(" ")
}

export function workerStartupLog() {
  const pending: string[] = []
  let file: string | undefined
  let ready = false
  function write(message: string) {
    const line = new Date().toISOString() + " " + message + "\n"
    if (!file) { pending.push(line); return }
    try { appendFileSync(file, line) } catch { /* Logging is best effort. */ }
  }
  function early(phase: EarlyPhase) {
    // The host recognizes only these fixed markers until the helper returns a trusted path.
    try { writeSync(2, "TVS1 " + phase + "\n") } catch { /* No redirected stderr. */ }
    write(phase)
  }
  function verified(logs: string) {
    mkdirSync(logs, { recursive: true })
    file = join(logs, "worker-startup.log")
    try {
      if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) >= 32768) writeFileSync(file, "")
      appendFileSync(file, pending.join(""))
    } catch { /* Logging is best effort. */ }
    pending.length = 0
    write("identity verified")
  }
  function mark(phase: WorkerPhase) {
    if (!ready) write(phase)
    if (phase === "ready") ready = true
  }
  function failed(error: unknown) {
    if (ready) return
    if (file) write(startupError(error))
    else early("startup exception")
  }
  return { early, verified, mark, failed }
}

// Evaluate before the rest of the main bundle. Avoid Electron's interactive exception dialog in Session 0.
export const startup = workerStartupLog()
if (process.platform === "win32" && process.versions.electron && process.argv.includes("--managed-worker")) {
  startup.early("process start")
  console.log = console.info = console.warn = console.error = () => undefined
  const fatal = (error: unknown) => { startup.failed(error); process.exit(1) }
  process.on("uncaughtException", fatal)
  process.on("unhandledRejection", fatal)
}
