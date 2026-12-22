import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
// @ts-expect-error The root TypeScript project does not include JavaScript.
import { retry } from "../tools/setup-videos/lib/retry.mjs"

const noWait = async () => {}

describe("setup video retry", () => {
  it("returns the result after two failures", async () => {
    const action = vi.fn<(attempt: number) => Promise<string>>()
      .mockRejectedValueOnce(new Error("first"))
      .mockRejectedValueOnce(new Error("second"))
      .mockResolvedValueOnce("ready")

    await expect(retry(action, { attempts: 4, delayMs: 10, pause: noWait })).resolves.toBe("ready")
    expect(action.mock.calls).toEqual([[1], [2], [3]])
  })

  it("rethrows the last error at the attempt limit", async () => {
    const lastError = new Error("last")
    const action = vi.fn().mockRejectedValueOnce(new Error("first")).mockRejectedValueOnce(lastError)

    await expect(retry(action, { attempts: 2, delayMs: 10, pause: noWait })).rejects.toBe(lastError)
    expect(action.mock.calls).toEqual([[1], [2]])
  })

  it("stops starting attempts when the delay reaches the deadline", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100)
    try {
      const error = new Error("unavailable")
      const action = vi.fn().mockRejectedValue(error)
      const pause = async () => { clock.mockReturnValue(110) }

      await expect(retry(action, { attempts: 3, deadline: 110, delayMs: 10, pause })).rejects.toBe(error)
      expect(action.mock.calls).toEqual([[1]])
    } finally {
      clock.mockRestore()
    }
  })

  it("immediately rethrows an error rejected by retryable", async () => {
    const error = new Error("permanent")
    const action = vi.fn().mockRejectedValue(error)
    const onRetry = vi.fn()
    const pause = vi.fn(noWait)

    await expect(retry(action, { attempts: 3, delayMs: 10, retryable: () => false, onRetry, pause })).rejects.toBe(error)
    expect(action.mock.calls).toEqual([[1]])
    expect(onRetry).not.toHaveBeenCalled()
    expect(pause).not.toHaveBeenCalled()
  })

  it("calls onRetry before the delay and skips both after the final attempt", async () => {
    const error = new Error("unavailable")
    const events: unknown[][] = []
    const action = (attempt: number) => {
      events.push(["action", attempt])
      throw error
    }
    const onRetry = (failure: unknown, attempt: number) => { events.push(["onRetry", failure, attempt]) }
    const pause = async (ms: number) => { events.push(["pause", ms]) }

    await expect(retry(action, { attempts: 2, delayMs: 10, onRetry, pause })).rejects.toBe(error)
    expect(events).toEqual([["action", 1], ["onRetry", error, 1], ["pause", 10], ["action", 2]])
  })
})

it("uses the shared retry helper for setup video retries", () => {
  const lib = fileURLToPath(new URL("../tools/setup-videos/lib/", import.meta.url))
  const offenders = readdirSync(lib, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(".mjs"))
    .map(entry => join(entry.parentPath, entry.name))
    .filter(file => file !== join(lib, "retry.mjs"))
    .filter(file => /\bfor\s*\(\s*let\s+attempt\b|\battempt\s*\+\+/.test(readFileSync(file, "utf8")))
    .map(file => relative(lib, file))
    .sort()

  expect(offenders, `Use lib/retry.mjs for retry loops in ${offenders.join(", ")}.`).toEqual([])
})
