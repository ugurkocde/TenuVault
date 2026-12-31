import type { BrowserWindow } from "electron"
import { afterEach, expect, it, vi } from "vitest"
import { useSavedFile } from "../src/main/documentation/saved-file"

const native = vi.hoisted(() => ({
  openPath: vi.fn(), showItemInFolder: vi.fn(), menu: vi.fn(), popup: vi.fn(), execFile: vi.fn(),
}))
vi.mock("electron", () => ({
  shell: native,
  default: { ShareMenu: class {
    constructor(item: unknown) { native.menu(item) }
    popup = native.popup
  } },
}))
vi.mock("node:child_process", () => ({ execFile: native.execFile }))

const verify = async () => "ok" as const
const owner = { isDestroyed: () => false } as BrowserWindow
const platform = (value: string) => vi.stubGlobal("process", Object.create(process, { platform: { value } }))
afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

it("hands the file to the default viewer and keeps any native error private", async () => {
  native.openPath.mockResolvedValueOnce("").mockResolvedValueOnce("private path")
  expect(await useSavedFile(owner, "/example.pdf", "open", verify)).toBe("ok")
  expect(native.openPath).toHaveBeenCalledWith("/example.pdf")
  expect(await useSavedFile(owner, "/example.pdf", "open", verify)).toBe("failed")
  expect(native.showItemInFolder).not.toHaveBeenCalled()
  expect(native.menu).not.toHaveBeenCalled()
})

it("offers the file in its folder without starting a viewer or a share action", async () => {
  expect(await useSavedFile(owner, "/example.pdf", "reveal", verify)).toBe("ok")
  expect(native.showItemInFolder).toHaveBeenCalledWith("/example.pdf")
  expect(native.openPath).not.toHaveBeenCalled()
  expect(native.execFile).not.toHaveBeenCalled()
  expect(native.menu).not.toHaveBeenCalled()
})

it("reports an unconfirmed viewer launch without retrying when the OS stops responding", async ({ onTestFinished }) => {
  const controller = new AbortController()
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(controller.signal)
  onTestFinished(() => timeout.mockRestore())
  native.openPath.mockReturnValueOnce(new Promise(() => {}))
  const result = useSavedFile(owner, "/example.pdf", "open", verify)
  controller.abort()
  expect(await result).toBe("openUnconfirmed")
  expect(native.openPath).toHaveBeenCalledOnce()
})

it("opens the native macOS share menu with one file and no message or recipients", async () => {
  platform("darwin")
  expect(await useSavedFile(owner, "/example.docx", "send", verify)).toBe("ok")
  expect(native.menu).toHaveBeenCalledWith({ filePaths: ["/example.docx"] })
  expect(native.popup).toHaveBeenCalledWith({ window: owner })
  expect(native.execFile).not.toHaveBeenCalled()
})

it("opens an unsent Outlook draft on Windows and never embeds the path in the script", async () => {
  platform("win32")
  const path = "C:\\Example\\case '$(1).pdf"
  native.execFile.mockImplementationOnce((_file, _args, _options, done) => done(null))
  expect(await useSavedFile(owner, path, "send", verify)).toBe("ok")
  const [file, args, options] = native.execFile.mock.calls[0]!
  expect(file).toMatch(/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/)
  expect(args.join(" ")).not.toContain(path)
  expect(options.env.TV_DOCUMENT_PATH).toBe(path)
  expect(args.at(-1)).toContain("Attachments.Add($env:TV_DOCUMENT_PATH)")
  expect(args.at(-1)).toContain("$message.Display()")
  expect(args.at(-1)).not.toMatch(/\.Send\b|\.To\b|\.Recipients\b/i)
})

it("selects the file for manual attachment if Outlook is unavailable", async () => {
  platform("win32")
  native.execFile.mockImplementationOnce((_file, _args, _options, done) => done(Error("unavailable")))
  expect(await useSavedFile(owner, "example.docx", "send", verify)).toBe("revealed")
  expect(native.showItemInFolder).toHaveBeenCalledWith("example.docx")
  expect(native.openPath).not.toHaveBeenCalled()
})

it("does not reveal a document after the session changed while Outlook was starting", async () => {
  platform("win32")
  let finish!: (error: Error) => void
  native.execFile.mockImplementationOnce((_file, _args, _options, done) => { finish = done })
  const recheck = vi.fn(async () => "unavailable" as const)
  const result = useSavedFile(owner, "example.docx", "send", recheck)
  expect(recheck).not.toHaveBeenCalled()
  finish(Error("Outlook unavailable"))
  expect(await result).toBe("unavailable")
  expect(recheck).toHaveBeenCalledOnce()
  expect(native.showItemInFolder).not.toHaveBeenCalled()
})

it.each([{ killed: true }, { code: "ETIMEDOUT" }])("warns about a possible Outlook draft after timeout %o", async failure => {
  platform("win32")
  native.execFile.mockImplementationOnce((_file, _args, _options, done) => done(Object.assign(Error("timeout"), failure)))
  expect(await useSavedFile(owner, "example.docx", "send", verify)).toBe("draftUnconfirmed")
  expect(native.showItemInFolder).not.toHaveBeenCalled()
  expect(native.execFile).toHaveBeenCalledOnce()
})
