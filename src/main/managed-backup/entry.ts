import { app } from "electron"
import { startup } from "./startup"

let exiting = false
export function failWorker(error: unknown) {
  if (exiting) return
  exiting = true
  startup.failed(error)
  // Identity checks can fail before Electron finishes native startup. A Node turn alone
  // does not guarantee readiness. Let the ready callbacks unwind before teardown.
  void app.whenReady().then(() => { setImmediate(() => app.exit(1)) })
  // A startup that never becomes ready must still end. The service host is waiting for this process.
  setTimeout(() => app.exit(1), 10_000)
}

// Install the handlers before the rest of the bundle to avoid interactive dialogs in Session 0.
if (process.platform === "win32" && process.versions.electron && process.argv.includes("--managed-worker")) {
  startup.early("process start")
  console.log = console.info = console.warn = console.error = () => undefined
  process.on("uncaughtException", failWorker)
  process.on("unhandledRejection", failWorker)
}
