import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs"
import { join } from "node:path"

export function instanceAction(argv: readonly string[]): "tick" | "ignore" | "open" {
  if (argv.includes("--scheduled-run")) return "tick"
  return argv.includes("--hidden") ? "ignore" : "open"
}

export function isToastEmbeddingLaunch(argv: readonly string[]): boolean {
  return instanceAction(argv) === "open" && argv.slice(1).some(arg => arg.toLowerCase() === "-embedding")
}

interface HeadlessRun {
  schedulesReady?: boolean
  tick: () => Promise<void>
  drain: () => Promise<void>
  retryAudit: () => Promise<void>
  flushNotifications: (signal: AbortSignal) => Promise<void>
  isHeadless: () => boolean
  quit: () => void
  log: (event: string) => void
}

/** A tick can release early while a streaming backup is still running. */
export async function runHeadless(run: HeadlessRun): Promise<void> {
  let outcome = "completed"
  try {
    try {
      if (run.schedulesReady === false) {
        run.log("Could not upgrade saved schedules. Skipping this run.")
        outcome = "failed"
      } else await run.tick()
    } finally {
      await run.drain()
    }
  } catch {
    outcome = "failed"
  }
  if (run.isHeadless()) {
    // Leave anything still pending in the audit outbox for the next run.
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        run.retryAudit(),
        new Promise<void>(resolve => { timeout = setTimeout(resolve, 5_000) }),
      ])
    } catch {
      run.log("Queued audit events could not be retried")
    } finally {
      clearTimeout(timeout)
    }
  }
  if (run.isHeadless()) {
    const controller = new AbortController()
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        run.flushNotifications(controller.signal),
        new Promise<void>(resolve => {
          timeout = setTimeout(() => { controller.abort(); resolve() }, 15_000)
        }),
      ])
    } catch {
      run.log("Queued notifications could not be retried")
    } finally {
      clearTimeout(timeout)
    }
  }
  const exit = run.isHeadless()
  run.log(`Run ${outcome}; ${exit ? "quitting" : "opened interactively"}`)
  if (exit) run.quit()
}

export function scheduledRunLog(directory: string, name = "scheduled-backups.log"): (event: string) => void {
  const file = join(directory, name)
  return (event) => {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const line = `${new Date().toISOString()} ${event}\n`
      if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) + Buffer.byteLength(line) > 500_000) {
        renameSync(file, `${file}.1`)
      }
      appendFileSync(file, line, { mode: 0o600 })
    } catch {
      console.warn("[background-backups] Could not write the local backup log.")
    }
  }
}
