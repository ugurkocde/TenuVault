import { describe, expect, it, vi } from "vitest"
import { instanceAction, isToastEmbeddingLaunch, runHeadless } from "../src/main/backup/headless-run"

describe("scheduled launch arguments", () => {
  it.each([
    [[], "open"],
    [["--scheduled-run"], "tick"],
    [["--hidden", "--scheduled-run"], "tick"],
    [["--hidden"], "ignore"],
    [["--scheduled-run-extra"], "open"],
  ] as const)("handles %j as %s", (argv, action) => {
    expect(instanceAction(["TenuVault", ...argv])).toBe(action)
  })

  it.each([
    [[], false],
    [["-Embedding"], true],
    [["-embedding"], true],
    [["-Embedding-extra"], false],
    [["-Embedding", "--scheduled-run"], false],
    [["-Embedding", "--hidden"], false],
  ] as const)("defers the toast embedding launch %j only when interactive (%s)", (argv, deferred) => {
    expect(isToastEmbeddingLaunch(["TenuVault", ...argv])).toBe(deferred)
  })
})

describe("headless lifecycle", () => {
  it("reports a failed upgrade without running a closed-app schedule", async () => {
    const tick = vi.fn()
    const log = vi.fn()
    await runHeadless({
      schedulesReady: false, tick, log, drain: vi.fn(), retryAudit: vi.fn(), flushNotifications: vi.fn(),
      isHeadless: () => true, quit: vi.fn(),
    })
    expect(tick).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith("Could not upgrade saved schedules. Skipping this run.")
    expect(log).toHaveBeenCalledWith("Run failed; quitting")
  })

  it.each([false, true])("waits for detached jobs and respects interactive opening (%s)", async (promoted) => {
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    let headless = true
    const tick = vi.fn(async () => undefined)
    const drain = vi.fn(() => pending)
    const quit = vi.fn()
    const log = vi.fn()
    const retryAudit = vi.fn(async () => undefined)
    const flushNotifications = vi.fn(async () => undefined)
    const done = runHeadless({ tick, drain, retryAudit, flushNotifications, isHeadless: () => headless, quit, log })
    await Promise.resolve()
    expect(tick).toHaveBeenCalledOnce()
    expect(drain).toHaveBeenCalledOnce()
    expect(quit).not.toHaveBeenCalled()
    expect(retryAudit).not.toHaveBeenCalled()
    headless = !promoted
    release()
    await done
    expect(retryAudit).toHaveBeenCalledTimes(promoted ? 0 : 1)
    expect(flushNotifications).toHaveBeenCalledTimes(promoted ? 0 : 1)
    expect(quit).toHaveBeenCalledTimes(promoted ? 0 : 1)
    expect(log).toHaveBeenCalledWith(promoted ? "Run completed; opened interactively" : "Run completed; quitting")
  })

  it("quits after a bounded wait for one audit retry", async () => {
    vi.useFakeTimers()
    try {
      const quit = vi.fn()
      const retryAudit = vi.fn(() => new Promise<void>(() => {}))
      const done = runHeadless({
        tick: async () => undefined, drain: async () => undefined,
        retryAudit, flushNotifications: async () => undefined, isHeadless: () => true, quit, log: vi.fn(),
      })
      await vi.advanceTimersByTimeAsync(4_999)
      expect(retryAudit).toHaveBeenCalledOnce()
      expect(quit).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await done
      expect(quit).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("flushes notifications after audit and aborts a stalled flush before quitting", async () => {
    vi.useFakeTimers()
    try {
      const quit = vi.fn()
      const retryAudit = vi.fn(async () => undefined)
      const flushNotifications = vi.fn((_signal: AbortSignal) => new Promise<void>(() => {}))
      const done = runHeadless({
        tick: async () => undefined, drain: async () => undefined,
        retryAudit, flushNotifications, isHeadless: () => true, quit, log: vi.fn(),
      })
      await vi.advanceTimersByTimeAsync(14_999)
      expect(retryAudit).toHaveBeenCalledBefore(flushNotifications)
      expect(quit).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await done
      expect(flushNotifications.mock.calls[0]![0].aborted).toBe(true)
      expect(quit).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it("drains work and logs a failure even when a tick throws", async () => {
    const drain = vi.fn(async () => undefined)
    const quit = vi.fn()
    const log = vi.fn()
    const retryAudit = vi.fn(async () => undefined)
    await runHeadless({ tick: async () => { throw new Error("private details") }, drain, retryAudit, flushNotifications: async () => undefined, isHeadless: () => true, quit, log })
    expect(retryAudit).toHaveBeenCalledOnce()
    expect(drain).toHaveBeenCalledOnce()
    expect(quit).toHaveBeenCalledOnce()
    expect(log).toHaveBeenCalledWith("Run failed; quitting")
  })
})
