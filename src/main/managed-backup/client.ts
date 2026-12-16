import { execFile } from "node:child_process"
import type { ManagedAction, ManagedStatus } from "../../shared/managed-backup"
import { isGuid } from "../../shared/security"

export async function managedRequest(executable: string, tenant: string, request: ManagedAction, token: string | null) {
  if (!isGuid(tenant)) throw new Error("Connect this tenant first.")
  // Only the signed helper authenticates the pipe server and obtains the caller's Windows identity.
  const body = JSON.stringify({ request, token })
  if (Buffer.byteLength(body) > 65536) throw new Error("Shared settings are too large")
  const line = await new Promise<string>((resolve, reject) => {
    const child = execFile(executable, ["client", tenant.toLowerCase()], { windowsHide: true, timeout: 65000, maxBuffer: 262144 }, (error, output) => {
      if (error || !output.trim()) reject(new Error("Cannot reach the Windows service. Check installation, service status and operator group membership."))
      else resolve(output)
    })
    child.stdin?.on("error", () => undefined)
    child.stdin?.end(body + "\n")
  })
  const result = JSON.parse(line) as { status: ManagedStatus; file?: string; error?: string }
  if (result.error) throw new Error(result.error)
  if (!result.status || typeof result.status.revision !== "number") throw new Error("Invalid service response")
  return result
}
