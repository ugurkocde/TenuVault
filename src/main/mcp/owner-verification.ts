import { execFile } from "node:child_process"
import { dirname, join } from "node:path"
import type { BrowserWindow } from "electron"

export type VerifyMcpOwner = (purpose: string) => Promise<void>

const failure = "Device verification was cancelled or unavailable. No approval was granted. Check Windows Hello on Windows 11 or your Mac login settings and try again."

/** A prompt authorizes one operation. Never cache or share a successful response between IPC calls. */
export function createMcpOwnerVerification(prompt: (message: string) => Promise<boolean>): VerifyMcpOwner {
  let busy = false
  return async purpose => {
    if (busy) throw new Error("Another device verification is in progress. Try again when it finishes.")
    busy = true
    try {
      const message = "TenuVault Local MCP " + purpose
      if (message.length > 240 || !/^[ -~]+$/.test(message) || (await prompt(message)) !== true) throw new Error(failure)
    } catch {
      // A child-process error can include OS details. Do not copy it into the renderer or logs.
      throw new Error(failure)
    } finally { busy = false }
  }
}

/** Only main supplies the reason, application resource path and (on Windows) native owner. */
export function nativeMcpOwnerVerification(bridge: string, window: () => BrowserWindow | null): VerifyMcpOwner {
  return createMcpOwnerVerification(async message => {
    const owner = window()
    if (!owner || owner.isDestroyed() || !owner.isFocused()) return false
    if (process.platform !== "darwin" && process.platform !== "win32") return false
    const windows = process.platform === "win32"
    const file = join(dirname(bridge), windows ? "tenuvault-verify.exe" : "tenuvault-verify")
    const args = windows ? [owner.getNativeWindowHandle().readBigUInt64LE().toString(16)] : []
    return new Promise<boolean>(resolve => {
      const child = execFile(file, args, { windowsHide: true, timeout: 90_000, maxBuffer: 1024, encoding: "utf8" },
        (error, stdout) => resolve(!error && /^verified\r?\n$/.test(stdout) && window() === owner && !owner.isDestroyed()))
      // Keep tenant IDs out of the system's process/command-line list.
      child.stdin?.on("error", () => resolve(false))
      child.stdin?.end(message + "\n")
    })
  })
}
