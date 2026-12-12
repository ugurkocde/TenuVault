import { join } from "node:path"
import type { BrowserWindow } from "electron"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createMcpOwnerVerification, nativeMcpOwnerVerification } from "../../src/main/mcp/owner-verification"

const launch = vi.hoisted(() => vi.fn())
vi.mock("node:child_process", () => ({ execFile: launch }))

afterEach(() => {
  vi.unstubAllGlobals()
  launch.mockReset()
})

describe("device verification", () => {
  it.each(["win32", "darwin"])("binds the %s helper to the same focused app window and requires a clean response", async platform => {
    vi.stubGlobal("process", { ...process, platform })
    const handle = Buffer.alloc(8)
    handle.writeBigUInt64LE(0x1234abcd56n)
    let active = true
    const owner = { isFocused: () => active, isDestroyed: () => false, getNativeWindowHandle: () => handle } as BrowserWindow
    let current: BrowserWindow | null = owner
    const verify = nativeMcpOwnerVerification(join("resources", "mcp", "bridge"), () => current)
    let finish!: (error: Error | null, stdout: string) => void
    const end = vi.fn()
    launch.mockImplementation((_file, _args, _options, callback) => {
      finish = callback
      return { stdin: { on: vi.fn(), end } }
    })
    active = false
    await expect(verify("request")).rejects.toThrow("Device verification")
    expect(launch).not.toHaveBeenCalled()
    active = true
    const first = verify("request")
    expect(launch).toHaveBeenCalledWith(join("resources", "mcp", platform === "win32" ? "tenuvault-verify.exe" : "tenuvault-verify"),
      platform === "win32" ? ["1234abcd56"] : [], expect.objectContaining({ timeout: 90_000, windowsHide: true }), expect.any(Function))
    expect(end).toHaveBeenCalledWith("TenuVault Local MCP request\n")
    finish(null, platform === "win32" ? "verified\r\n" : "verified\n")
    await first
    for (const [error, response] of [[null, "verified\nextra"], [null, ""], [new Error("timeout"), "verified\n"]] as const) {
      const next = verify("request")
      finish(error, response)
      await expect(next).rejects.toThrow("Device verification")
    }
    const stale = verify("request")
    current = null
    finish(null, "verified\n")
    await expect(stale).rejects.toThrow("Device verification")
  })

  it("rejects overlapping prompts across actions and settings without sharing success", async () => {
    let finish!: (verified: boolean) => void
    const prompt = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve }))
    const verify = createMcpOwnerVerification(prompt)
    const first = verify("will enable guarded actions.")
    await expect(verify("will approve a restore.")).rejects.toThrow("in progress")
    expect(prompt).toHaveBeenCalledOnce()
    finish(true)
    await first
    const second = verify("will approve a restore.")
    finish(false)
    await expect(second).rejects.toThrow("cancelled")
    expect(prompt).toHaveBeenCalledTimes(2)
  })

  it("fails closed on unavailable devices, unsafe text and errors without returning OS details", async () => {
    const prompt = vi.fn(async () => { throw new Error("/private/test/provider") })
    const verify = createMcpOwnerVerification(prompt)
    for (const reason of ["Unsafe\ntext", "a".repeat(250), "Unsafe\u202etext"]) {
      await expect(verify(reason)).rejects.toThrow("Device verification")
    }
    expect(prompt).not.toHaveBeenCalled()
    await expect(verify("request")).rejects.not.toThrow("private")
    await expect(nativeMcpOwnerVerification("/unused", () => null)("request")).rejects.toThrow("Device verification")
  })
})
