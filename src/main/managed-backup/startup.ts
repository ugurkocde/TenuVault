import { appendFileSync, mkdirSync, statSync, writeFileSync, writeSync } from "node:fs"
import { join } from "node:path"
import type { ManagedAction } from "../../shared/managed-backup"

type EarlyPhase = "process start" | "identity check" | "invalid arguments" | "identity refused" |
  "identity timeout" | "identity failed" | "startup exception"
export type WorkerPhase = "identity verified" | "paths set" | "waiting for whenReady" | "whenReady" |
  "connecting to worker pipe" | "worker pipe connected" |
  "waiting for key" | "key received" | "waiting for handshake" | "handshake" | "ready"

const messages = new Set([
  "Unsupported service protocol", "Invalid service key", "Incompatible service host", "Unsupported service database",
  "Service key unavailable", "Unexpected local account", "Host closed input during startup",
  "unable to open database file", "database is locked", "database disk image is malformed",
])
const errorCodes = new Set([
  "EACCES", "EPERM", "ENOENT", "ENOSPC", "EIO", "EPIPE", "EBADF", "EINVAL", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED",
  "ERR_SQLITE_ERROR", "ERR_INVALID_ARG_TYPE", "ERR_ENCODING_INVALID_ENCODED_DATA", "ERR_STREAM_DESTROYED",
])

// Native errors can include file names, command lines or fragments of the deployment JSON.
// Keep known diagnostics only, even when the error comes from a dependency.
function errorKind(error: unknown) {
  const name = error instanceof SyntaxError ? "SyntaxError" : error instanceof TypeError ? "TypeError" :
    error instanceof RangeError ? "RangeError" : error instanceof ReferenceError ? "ReferenceError" : "Error"
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code && errorCodes.has(code) ? name + " " + code : name
}

export function startupError(error: unknown) {
  const message = error instanceof Error && messages.has(error.message) ? error.message :
    error instanceof SyntaxError ? "Invalid startup data" : "Worker initialization failed"
  return errorKind(error) + " " + message
}

const actions = new Set<string>(["read", "cancelRenewal", "recoverAudit", "retryCopies", "history", "certificate",
  "index", "recovery", "saved", "acknowledge", "discard", "verify", "save"] satisfies ManagedAction["action"][])
export type RequestStep = "frame" | "decode" | "parse" | "caller" | "entitlement" | "access" | "authorize" | "execute" |
  "policy" | "reader" | "license" | "copies" | "staging" | "key" | "status" | "serialize" | "reply"

// Only the step is internal. Neither the action nor any field of the exception is trusted.
export function recordRequestError(root: string, action: unknown, step: RequestStep, error: unknown) {
  try {
    const label = typeof action === "string" && actions.has(action) ? action : "unknown"
    const line = new Date().toISOString() + " action=" + label + " step=" + step + " " + errorKind(error) + "\n"
    const logs = join(root, "Logs")
    mkdirSync(logs, { recursive: true })
    const file = join(logs, "request-errors.log")
    const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0
    if (size + Buffer.byteLength(line) > 32768) writeFileSync(file, line)
    else appendFileSync(file, line)
  } catch { /* Diagnostics must never prevent a reply. */ }
}

export function workerStartupLog() {
  const pending: string[] = []
  let file: string | undefined
  let ready = false
  function write(message: string, flush = false) {
    const line = new Date().toISOString() + " " + message + "\n"
    if (!file) { pending.push(line); return }
    try { appendFileSync(file, line, { flush }) } catch { /* Logging is best effort. */ }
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
    if (file) write(startupError(error), true)
    else early("startup exception")
  }
  return { early, verified, mark, failed }
}

export const startup = workerStartupLog()
