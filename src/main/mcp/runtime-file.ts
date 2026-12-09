import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { closeSync, fchmodSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export interface McpRuntime {
  version: 1
  protocolVersion: string
  instanceId: string
  pid: number
  port: number
  endpoint: string
  token: string
  startedAt: string
  channel: "stable" | "lab"
}

export function restrictWindowsFile(path: string) {
  const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32")
  const options = { encoding: "utf8", windowsHide: true, timeout: 5000 } as const
  const identity = execFileSync(join(system, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], options)
  const sid = /,"(S-1-[\d-]+)"\s*$/i.exec(identity)?.[1]
  if (!sid) throw new Error("Could not identify the Windows user for the MCP runtime file.")
  execFileSync(join(system, "icacls.exe"), [path, "/inheritance:r", "/grant:r", `*${sid}:(F)`, "*S-1-5-18:(F)"], options)
}

export function writeRuntimeFile(path: string, runtime: McpRuntime): void {
  const temporary = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temporary, "wx", 0o600)
  try {
    try {
      if (process.platform === "win32") restrictWindowsFile(temporary)
      else fchmodSync(fd, 0o600)
      writeFileSync(fd, JSON.stringify(runtime), "utf8")
    } finally {
      closeSync(fd)
    }
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}
