import { execFile } from "node:child_process"
import { join } from "node:path"
import { sourceTenant } from "../app-sources/store"
import { evaluateDevice, observeWindowsEnrollment } from "./device-check"

export interface AssignmentUserIdentity { id: string; upn: string | null; accountName?: string }

export function assignmentUserIdFromSid(sid: string): string | null {
  const match = /^S-1-12-1-(\d{1,10})-(\d{1,10})-(\d{1,10})-(\d{1,10})$/.exec(sid)
  if (!match) return null
  const parts = match.slice(1).map(Number)
  if (parts.some(part => part > 0xffffffff) || parts.every(part => part === 0)) return null
  // The SID holds four little-endian uint32s of the Windows GUID byte array.
  // The first three GUID fields are little-endian. The final eight bytes stay in order.
  const bytes = Buffer.alloc(16)
  parts.forEach((part, index) => bytes.writeUInt32LE(part, index * 4))
  return [bytes.readUInt32LE(0).toString(16).padStart(8, "0"),
    bytes.readUInt16LE(4).toString(16).padStart(4, "0"), bytes.readUInt16LE(6).toString(16).padStart(4, "0"),
    bytes.toString("hex", 8, 10), bytes.toString("hex", 10)].join("-")
}

function probe(file: string, args: string[], timeout: number, maxBuffer: number): Promise<string> {
  return new Promise((resolve, reject) => execFile(file, args, { timeout, maxBuffer, windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout)))
}

export async function readAssignmentUser(): Promise<AssignmentUserIdentity | null> {
  const whoami = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe")
  const [identity, principal] = await Promise.all([
    probe(whoami, ["/user", "/fo", "csv", "/nh"], 5_000, 4_096).catch(() => ""),
    probe(whoami, ["/upn"], 5_000, 4_096).catch(() => ""),
  ])
  const account = /^"([^"\r\n]*)"\s*,\s*"(S-[\d-]+)"$/.exec(identity.trim())
  if (!account) return null
  const id = assignmentUserIdFromSid(account[2]!)
  if (!id) return null
  const upn = principal.trim()
  return { id, upn: /^[^@\s]+@[^@\s]+$/.test(upn) && upn.length <= 256 ? upn : null, accountName: account[1]!.split("\\").at(-1) }
}

export function assignmentMacSerial(output: string): string | null {
  const matches = [...output.matchAll(/"IOPlatformSerialNumber"\s*=\s*"([a-z0-9]{6,32})"/gi)]
  return matches.length === 1 ? matches[0]![1]! : null
}

export async function readAssignmentMacSerial(): Promise<string | null> {
  const output = await probe("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], 5_000, 64 * 1024)
  return assignmentMacSerial(output)
}

/** These identifiers stay in main. The renderer cannot choose a different capture device. */
export function assignmentDeviceId(tenant: string, status: string): string {
  const field = (name: string) => [...status.matchAll(new RegExp(`^\\s*${name}\\s*:\\s*([^\\r\\n]+)$`, "gm"))].map(match => match[1]!.trim())
  const devices = field("DeviceId"), tenants = field("TenantId"), joined = field("AzureAdJoined")
  if (devices.length !== 1 || tenants.length !== 1 || joined.length !== 1 || joined[0] !== "YES" || sourceTenant(tenants[0]) !== sourceTenant(tenant)) throw new Error("This PC's Entra tenant and device identity could not be matched. Check its work or school connection.")
  return sourceTenant(devices[0])
}

export async function readAssignmentDevice(tenant: string, account: () => Promise<string>): Promise<string> {
  // Starting both Windows probes can be slow on a busy enrolled workstation.
  const probeTimeout = 30_000
  const [intuneAccount, observation, status] = await Promise.all([
    account(), observeWindowsEnrollment(probeTimeout),
    probe(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "dsregcmd.exe"), ["/status"], probeTimeout, 128 * 1024),
  ])
  if (evaluateDevice(tenant, intuneAccount, observation).enrollment !== "matched") throw new Error("This PC's current Intune enrollment could not be matched to the selected tenant. Check its enrollment before changing assignments.")
  return assignmentDeviceId(tenant, status)
}
