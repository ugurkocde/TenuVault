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
  it.each([false, true])("waits for detached jobs and respects interactive opening (%s)", async (promoted) => {
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    let headless = true
    const tick = vi.fn(async () => undefined)
    const drain = vi.fn(() => pending)
    const quit = vi.fn()
    const log = vi.fn()
    const done = runHeadless({ tick, drain, isHeadless: () => headless, quit, log })
    await Promise.resolve()
    expect(tick).toHaveBeenCalledOnce()
    expect(drain).toHaveBeenCalledOnce()
    expect(quit).not.toHaveBeenCalled()
    headless = !promoted
    release()
    await done
    expect(quit).toHaveBeenCalledTimes(promoted ? 0 : 1)
    expect(log).toHaveBeenCalledWith(promoted ? "Run completed; opened interactively" : "Run completed; quitting")
  })

  it("drains work and logs a failure even when a tick throws", async () => {
    const drain = vi.fn(async () => undefined)
    const quit = vi.fn()
    const log = vi.fn()
    await runHeadless({ tick: async () => { throw new Error("private details") }, drain, isHeadless: () => true, quit, log })
    expect(drain).toHaveBeenCalledOnce()
    expect(quit).toHaveBeenCalledOnce()
    expect(log).toHaveBeenCalledWith("Run failed; quitting")
  })
})
