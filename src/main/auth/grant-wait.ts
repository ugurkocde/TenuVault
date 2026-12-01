/** A fresh token that does not list approved scopes yet. Microsoft Entra can take a while to apply a consent change. */
export class PermissionsNotActiveError extends Error {
  constructor(readonly missing: string[]) { super(`The refreshed token still lacks ${missing.join(", ")}.`) }
}

/** Whether a failed token request only says that an approved grant is not in effect yet. */
export function grantNotActive(error: unknown): boolean {
  if (error instanceof PermissionsNotActiveError) return true
  if (error instanceof Error && "code" in error && error.code === "AADSTS65001") return true
  return error instanceof Error && /\bAADSTS65001\b/i.test(error.message)
}

export interface GrantWaitSchedule {
  /** Pauses between attempts. The first attempt runs at once. */
  delays: readonly number[]
  /** No attempt starts after this much time. */
  windowMs: number
}

/** After Add in the app wrote both changes: about a minute. */
export const ADDITION_WAIT: GrantWaitSchedule = { delays: [2_000, 4_000, 8_000, 15_000, 15_000, 15_000], windowMs: 60_000 }
/** After Microsoft confirmed an admin consent. Lab runs needed about 2.5 minutes before the new grant reached tokens. */
export const CONSENT_WAIT: GrantWaitSchedule = { delays: [2_000, 4_000, 8_000, 15_000, 15_000, 30_000, 30_000, 30_000, 30_000, 30_000], windowMs: 180_000 }
export const ONE_CHECK: GrantWaitSchedule = { delays: [], windowMs: 0 }

/** Resolves after `ms`, or rejects as soon as `signal` aborts and clears its timer. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return }
    const stop = () => { clearTimeout(timer); reject(signal.reason) }
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve() }, ms)
    signal.addEventListener("abort", stop, { once: true })
  })
}

export type GrantWaitResult =
  | { status: "active" }
  /** The window ended or `signal` aborted. `error` is the last not-active failure, if any attempt returned one. */
  | { status: "notActive"; error?: unknown }
  /** Any other failure. It is never retried. */
  | { status: "failed"; error: unknown }

/**
 * Repeats `attempt` (given its index) until it succeeds, fails for any reason `notActive` rejects, the
 * window ends or `signal` aborts. Once `signal` aborts no further attempt starts and a success that ends
 * after it is `notActive`, while any other failure is still `failed`. `waiting` runs once,
 * before the first pause. Attempts only read: they request tokens and never write.
 */
export async function waitForGrant(attempt: (index: number) => Promise<void>, options: {
  schedule: GrantWaitSchedule
  notActive: (error: unknown) => boolean
  signal?: AbortSignal
  waiting?: () => void
  now?: () => number
}): Promise<GrantWaitResult> {
  const now = options.now ?? Date.now
  const started = now()
  let last: unknown
  for (let index = 0; ; index++) {
    if (options.signal?.aborted) return { status: "notActive", error: last }
    try {
      await attempt(index)
    } catch (error) {
      // A real failure wins over Cancel: it is reported even when the check was cancelled meanwhile.
      if (!options.notActive(error)) return { status: "failed", error }
      last = error
      if (options.signal?.aborted) return { status: "notActive", error: last }
      const delay = options.schedule.delays[index]
      if (delay === undefined || now() - started + delay > options.schedule.windowMs) return { status: "notActive", error }
      if (index === 0) options.waiting?.()
      try { await sleep(delay, options.signal ?? new AbortController().signal) } catch { return { status: "notActive", error } }
      continue
    }
    // An attempt that succeeds after Cancel does not count, so a cancelled check writes nothing.
    return options.signal?.aborted ? { status: "notActive", error: last } : { status: "active" }
  }
}
