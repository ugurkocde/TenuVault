import { type BrowserWindow, type SaveDialogOptions } from "electron"
import { dialog } from "../native-dialog"
import { writeFile } from "node:fs/promises"
import type { ManagedAction, ManagedStatus } from "../../shared/managed-backup"
import type { SaveDownload } from "../backup/lab-download"
import { writeOwnerOnly } from "../mcp/client-safe-write"
import { recoveryIndex } from "./copies"
import { parseRecoveryIndex, readRecoveryIndex } from "./recovery-index"

async function savePrivateExport(parent: BrowserWindow, kind: "key" | "index", options: SaveDialogOptions,
  read: () => Promise<string>, saveLabDownload?: SaveDownload, verify?: (file: string, content: string) => Promise<unknown>) {
  let content: string | undefined
  for (;;) {
    const { canceled, filePath } = await dialog.showSaveDialog(parent, options)
    if (canceled || !filePath) return false
    content ??= await read()
    if (saveLabDownload) {
      await saveLabDownload(filePath, content)
      await verify?.(filePath, content)
      return true
    }
    try {
      writeOwnerOnly(filePath, Buffer.from(content))
    } catch (error) {
      if (process.platform !== "win32") throw error
      const choice = await dialog.showMessageBox(parent, {
        type: "warning", title: kind === "key" ? "Save recovery key" : "Save recovery index",
        message: "TenuVault could not restrict this location to your account.",
        detail: `${kind === "key" ? "Anyone with access to this location can read the recovery key." : "Anyone with access to this location can read the recovery index."}\n\n${filePath}`,
        buttons: ["Choose another location", "Save here anyway"], defaultId: 0, cancelId: 0,
      })
      if (choice.response !== 1) continue
      await writeFile(filePath, content, { mode: 0o600 })
    }
    await verify?.(filePath, content)
    return true
  }
}

export async function saveServiceKey(parent: BrowserWindow, id: string,
  send: (action: ManagedAction) => Promise<{ status: ManagedStatus; file?: string }>) {
  const saved = await savePrivateExport(parent, "key", {
    title: "Save the service recovery key in a protected location",
    defaultPath: "TenuVault-service-recovery-" + id + ".txt",
  }, async () => {
    const response = await send({ action: "recovery" })
    if (!response.file) throw new Error("The service returned no file.")
    return response.file
  })
  return (await send({ action: saved ? "saved" : "read" })).status
}

export function saveRecoveryIndex(parent: BrowserWindow, id: string, shared: boolean,
  read: Parameters<typeof recoveryIndex>[1], saveLabDownload?: SaveDownload, destination?: "s3" | "folder") {
  return savePrivateExport(parent, "index", {
    title: "Save the recovery index separately from the key",
    defaultPath: "TenuVault-" + (shared ? "service-" : "") + "recovery-index-" + id + (destination ? "-" + destination : "") + ".json",
    filters: [{ name: "Recovery index", extensions: ["json"] }],
  }, async () => {
    const content = await recoveryIndex(id, read)
    parseRecoveryIndex(content, id)
    return content
  }, saveLabDownload, (path, content) => readRecoveryIndex(path, id, content))
}
