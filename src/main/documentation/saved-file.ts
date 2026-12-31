import { execFile, type ExecFileException } from "node:child_process"
import { win32 } from "node:path"
import { promisify } from "node:util"
import electron, { shell, type BrowserWindow } from "electron"
import type { SavedFileAction, SavedFileResult } from "../../shared/documentation"
import { withAbort } from "../with-abort"
import type { VerifySavedFile } from "./live"

// Classic Outlook supports a compose window with a local attachment. Pass the
// filename as data, never as part of the command. No recipients or Send call.
const compose = `
$ErrorActionPreference = 'Stop'
$outlook = New-Object -ComObject Outlook.Application
$message = $outlook.CreateItem(0)
[void]$message.Attachments.Add($env:TV_DOCUMENT_PATH)
$message.Display()
`

export async function useSavedFile(window: BrowserWindow | null, path: string, action: SavedFileAction, verify: VerifySavedFile): Promise<SavedFileResult> {
  if (!window || window.isDestroyed()) return "failed"
  try {
    if (action === "reveal") {
      shell.showItemInFolder(path)
      return "ok"
    }
    if (action === "open") {
      const signal = AbortSignal.timeout(30_000)
      try { return await withAbort(() => shell.openPath(path), signal) ? "failed" : "ok" }
      catch { return signal.aborted ? "openUnconfirmed" : "failed" }
    }
    if (process.platform === "darwin") {
      new electron.ShareMenu({ filePaths: [path] }).popup({ window })
      return "ok"
    }
    if (process.platform === "win32") {
      const file = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
      await promisify(execFile)(file, ["-NoProfile", "-NonInteractive", "-STA", "-Command", compose], {
        windowsHide: true, timeout: 30_000, env: { ...process.env, TV_DOCUMENT_PATH: path },
      })
      return "ok"
    }
  } catch (error) {
    if (action !== "send") return "failed"
    // A timeout stops PowerShell, but Outlook may still display the draft.
    const failure = error as ExecFileException
    if (process.platform === "win32" && (failure?.killed || failure?.code === "ETIMEDOUT")) return "draftUnconfirmed"
  }
  // Outlook startup can outlive the session or the document it was given.
  const status = await verify()
  if (status !== "ok") return status
  if (window.isDestroyed()) return "failed"
  shell.showItemInFolder(path)
  return "revealed"
}
