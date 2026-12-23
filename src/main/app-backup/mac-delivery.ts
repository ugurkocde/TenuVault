import { spawn } from "node:child_process"
import { MAX_CAPTURE_BYTES } from "./content-stream"
import { assignmentId, assignmentReader } from "./assignment-graph"
import { readAssignmentMacSerial } from "./assignment-device"
import { accessTokenClaims, tokenIdentity } from "../auth/token-identity"
import { SETUP_HELPER_CLIENT_ID, TENUVAULT_CLIENT_ID } from "../../shared/tenant-connection"
import type { AppCaptureProgress } from "../../shared/app-sources/types"

const roles = new Set(["62e90394-69f5-4237-9190-012177145e10", "3a2c62db-5318-420d-8d74-23affee5d9d5"])

/** Check the same fresh, Graph-accepted operator and unique managed Mac at both ends of a delivery. */
export async function authorizeMacSession(tenant: string, client: string, token: string, fetchImpl: typeof fetch,
  serialForMac = readAssignmentMacSerial): Promise<string> {
  const identity = tokenIdentity(token), claims = accessTokenClaims(token)
  const operator = assignmentId(claims?.oid)
  const age = Math.floor(Date.now() / 1000) - Number(claims?.iat)
  if (!operator || identity.tenantId !== tenant || identity.clientId !== client.toLowerCase() ||
      [TENUVAULT_CLIENT_ID, SETUP_HELPER_CLIENT_ID].includes(identity.clientId) ||
      !Number.isSafeInteger(claims?.iat) || age < -60 || age > 600 ||
      typeof claims?.scp !== "string" || !claims.scp.split(" ").includes("DeviceManagementApps.ReadWrite.All") ||
      !Array.isArray(claims.wids) || !claims.wids.some(role => roles.has(role))) {
    throw new Error("Connect your own app registration with delegated DeviceManagementApps.ReadWrite.All and an active Intune or Global Administrator account.")
  }
  const graph = assignmentReader(token, fetchImpl)
  const me = await graph.get("/beta/me?$select=id")
  if (assignmentId(me.id) !== operator) throw new Error("The Microsoft requester could not be confirmed.")
  const serial = await serialForMac()
  if (!serial || !/^[a-z0-9]{6,32}$/i.test(serial)) throw new Error("The Mac serial number could not be verified.")
  const filter = encodeURIComponent(`serialNumber eq '${serial}'`)
  const devices = await graph.list(`/beta/deviceManagement/managedDevices?$filter=${filter}&$select=id,serialNumber,managementState,operatingSystem`, 1)
  const mac = devices[0]
  if (!mac || mac.operatingSystem !== "macOS" || mac.managementState !== "managed" ||
      mac.serialNumber !== serial || !assignmentId(mac.id)) throw new Error("This Mac could not be matched to one managed device in the selected tenant.")
  return `${operator}/${mac.id}`
}

export interface MacRequest {
  id: string
  bytes: number
  extension: "pkg" | "dmg"
}
export interface MacDelivery {
  stream: AsyncIterable<Buffer>
  digest: () => string | undefined
}
type Progress = (value: AppCaptureProgress) => void

/** The signed broker emits a ready byte, the exact file and a SHA-256 trailer. No filesystem paths cross IPC. */
export function macDelivery(executable: string, request: MacRequest, signal: AbortSignal, progress: Progress): MacDelivery {
  const { id, bytes, extension } = request
  if (!assignmentId(id) || !Number.isSafeInteger(bytes) || bytes < 29 || bytes > MAX_CAPTURE_BYTES ||
      (extension !== "pkg" && extension !== "dmg")) throw new Error("Invalid macOS delivery request.")
  let digest: string | undefined
  async function* read() {
    signal.throwIfAborted()
    const child = spawn(executable, [id, extension, String(bytes)], {
      stdio: ["ignore", "pipe", "ignore"], env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    })
    const closed = new Promise<number | null>(resolve => {
      child.once("error", () => resolve(null))
      child.once("close", resolve)
    })
    const cancel = () => { child.kill("SIGKILL") }
    const timer = setTimeout(cancel, 21 * 60_000)
    signal.addEventListener("abort", cancel, { once: true })
    let ready = false, receivedBytes = 0, last = 0
    const trailer = Buffer.alloc(32)
    let used = 0
    try {
      for await (const chunk of child.stdout) {
        signal.throwIfAborted()
        let part = chunk as Buffer
        if (!ready) {
          if (part[0] !== 1) throw new Error("Unexpected macOS helper response.")
          ready = true
          part = part.subarray(1)
          progress({ phase: "mac-waiting", receivedBytes, totalBytes: bytes })
        }
        const count = Math.min(part.length, bytes - receivedBytes)
        if (count) {
          receivedBytes += count
          if (Date.now() - last > 200) { progress({ phase: "downloading", receivedBytes, totalBytes: bytes }); last = Date.now() }
          yield part.subarray(0, count)
        }
        if (used + part.length - count > trailer.length) throw new Error("Unexpected macOS helper response.")
        used += part.copy(trailer, used, count)
      }
      const code = await closed
      signal.throwIfAborted()
      if (code === 12) throw new Error("Allow TenuVault under System Settings → General → Login Items & Extensions, then retry Backup.")
      if (code === 13) throw new Error("Mac administrator approval was cancelled or denied.")
      if (code === 14) throw new Error("Intune did not deliver this installer in time. Check targeting and retry before the next download.")
      if (code !== 0 || !ready || receivedBytes !== bytes || used !== 32) throw new Error("The signed macOS helper could not complete the installer capture.")
      digest = trailer.toString("hex")
    } finally {
      clearTimeout(timer)
      signal.removeEventListener("abort", cancel)
      if (child.exitCode === null && !child.killed) cancel()
    }
  }
  return { stream: read(), digest: () => digest }
}
