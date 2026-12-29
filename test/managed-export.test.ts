import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"
import type { BrowserWindow } from "electron"
import type { ManagedAction, ManagedStatus } from "../src/shared/managed-backup"
import { saveRecoveryIndex, saveServiceKey } from "../src/main/managed-backup/export"

const { choose, warn, restrict, plain } = vi.hoisted(() => ({
  choose: vi.fn(), warn: vi.fn(), restrict: vi.fn(), plain: vi.fn(),
}))
vi.mock("electron", () => ({ dialog: { showSaveDialog: choose, showMessageBox: warn } }))
vi.mock("../src/main/mcp/client-safe-write", () => ({ writeOwnerOnly: restrict }))
vi.mock("node:fs/promises", async original => ({ ...await original(), writeFile: plain }))

const parent = {} as BrowserWindow
const send = vi.fn(async ({ action }: ManagedAction) => ({ status: { savedKey: action === "saved" } as ManagedStatus, file: "example" }))
const platform = Object.getOwnPropertyDescriptor(process, "platform")!
afterEach(() => {
  Object.defineProperty(process, "platform", platform)
  vi.clearAllMocks()
})
function setup(failure: boolean, response = 0) {
  Object.defineProperty(process, "platform", { value: "win32" })
  choose.mockResolvedValueOnce({ filePath: "first" })
  if (failure) {
    restrict.mockImplementationOnce(() => { throw new Error("Permission check failed") })
    warn.mockResolvedValueOnce({ response })
  }
}

it("returns to the picker and leaves a cancelled key export unacknowledged", async () => {
  setup(true)
  choose.mockResolvedValueOnce({ canceled: true })
  expect((await saveServiceKey(parent, "example", send)).savedKey).toBe(false)
  expect(warn).toHaveBeenCalledWith(parent, expect.objectContaining({
    defaultId: 0, cancelId: 0, buttons: ["Choose another location", "Save here anyway"],
    detail: expect.stringContaining("read the recovery key"),
  }))
  expect(plain).not.toHaveBeenCalled()
  expect(send.mock.calls.map(([request]) => request.action)).toEqual(["recovery", "read"])
})

it.each([true, false])("acknowledges the written key once (explicit unrestricted save=%s)", async confirmed => {
  setup(confirmed, 1)
  expect((await saveServiceKey(parent, "example", send)).savedKey).toBe(true)
  expect(restrict).toHaveBeenCalledWith("first", Buffer.from("example"))
  expect(warn).toHaveBeenCalledTimes(Number(confirmed))
  expect(plain).toHaveBeenCalledTimes(Number(confirmed))
  expect(send.mock.calls.map(([request]) => request.action)).toEqual(["recovery", "saved"])
})

it("withholds acknowledgement when a confirmed write fails", async () => {
  setup(true, 1)
  plain.mockRejectedValueOnce(new Error("Full"))
  await expect(saveServiceKey(parent, "example", send)).rejects.toThrow("Full")
  expect(send).toHaveBeenCalledTimes(1)
})

it.each([true, false])("requires the same confirmation for recovery indexes (shared=%s)", async shared => {
  const root = mkdtempSync(join(tmpdir(), "tv-index-"))
  const path = join(root, "index.json")
  setup(true)
  choose.mockResolvedValueOnce({ filePath: path })
  restrict.mockImplementationOnce((file, content) => writeFileSync(file, content))
  const read = vi.fn(async () => ({ destinationId: "id", destination: { kind: "folder" as const, root: "example" },
    entries: [{ backupId: "backup-2026-12-15-010000", capturedAt: "2026-12-15T01:00:00.000Z", catalog: "a".repeat(64) + ".tvc" }] }))
  try {
    expect(await saveRecoveryIndex(parent, randomUUID(), shared, read)).toBe(true)
  } finally { rmSync(root, { force: true, recursive: true }) }
  expect(warn).toHaveBeenCalledWith(parent, expect.objectContaining({ detail: expect.stringContaining("read the recovery index") }))
  expect(read).toHaveBeenCalledTimes(1)
  expect(restrict).toHaveBeenLastCalledWith(path, expect.any(Buffer))
  expect(plain).not.toHaveBeenCalled()
})

it("refuses a saved index whose bytes changed on disk", async () => {
  const root = mkdtempSync(join(tmpdir(), "tv-index-"))
  const path = join(root, "index.json")
  choose.mockResolvedValueOnce({ filePath: path })
  restrict.mockImplementationOnce((file, content) => writeFileSync(file, content.toString().replace("example", "other")))
  const read = async () => ({ destinationId: "id", destination: { kind: "folder" as const, root: "example" },
    entries: [{ backupId: "backup-2026-12-15-010000", capturedAt: "2026-12-15T01:00:00.000Z", catalog: "a".repeat(64) + ".tvc" }] })
  try {
    await expect(saveRecoveryIndex(parent, randomUUID(), false, read)).rejects.toThrow("Invalid recovery index")
  } finally { rmSync(root, { force: true, recursive: true }) }
})
