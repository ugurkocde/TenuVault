import { execFile } from "node:child_process"
import { win32 } from "node:path"
import { promisify } from "node:util"
import electron, { shell, type BrowserWindow } from "electron"
import type { SavedFileAction, SavedFileResult } from "../../shared/documentation"

// Classic Outlook supports a compose window with a local attachment. Pass the
// filename as data, never as part of the command. No recipients or Send call.
const compose = `
$ErrorActionPreference = 'Stop'
$outlook = New-Object -ComObject Outlook.Application
$message = $outlook.CreateItem(0)
[void]$message.Attachments.Add($env:TV_DOCUMENT_PATH)
$message.Display()
`

export async function useSavedFile(window: BrowserWindow | null, path: string, action: SavedFileAction): Promise<SavedFileResult> {
  if (!window || window.isDestroyed()) return "failed"
  try {
    if (action === "open") return await shell.openPath(path) ? "failed" : "ok"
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
  } catch {
    if (action === "open") return "failed"
  }
  // With no compatible share service, select the file for manual attachment.
  if (window.isDestroyed()) return "failed"
  shell.showItemInFolder(path)
  return "revealed"
}
