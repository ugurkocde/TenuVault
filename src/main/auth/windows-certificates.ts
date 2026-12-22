import { X509Certificate } from "node:crypto"
import { spawn } from "node:child_process"
import type { WindowsCertificate, WindowsCertificateStore } from "../../shared/app-sign-in"
import type { AssertionPadding } from "./client-assertion"

/** Signing may show a Windows prompt for a protected key, so it gets longer than a listing. */
const TIMEOUT_MS = 60_000
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024

export type CertificateHelper = (request: Record<string, unknown>) => Promise<Record<string, unknown>>

/**
 * Runs the signed Windows helper for one request. It lists certificates and signs with one of
 * them through Windows' own key providers, so a key that cannot be exported, or that lives in the
 * TPM, is used where it is. Only public certificates and signatures come back.
 */
export function certificateHelper(executable: string): CertificateHelper {
  return (request) => new Promise((resolve, reject) => {
    if (process.platform !== "win32") { reject(new Error("Certificates from the Windows certificate store are available on Windows.")); return }
    const child = spawn(executable, [], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true })
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const finish = (error?: Error, value?: Record<string, unknown>) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.kill()
      if (error) reject(error)
      else resolve(value!)
    }
    const timer = setTimeout(() => finish(new Error("Windows did not answer for this certificate in time. Try again.")), TIMEOUT_MS)
    child.on("error", () => finish(new Error("The Windows certificate helper could not start. Reinstall TenuVault.")))
    child.stdin.on("error", () => undefined)
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_OUTPUT_BYTES) finish(new Error("The Windows certificate helper returned too much data."))
      else chunks.push(chunk)
    })
    child.on("close", () => {
      try {
        const answer = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
        if (typeof answer.error === "string") finish(new Error(answer.error.slice(0, 500)))
        else finish(undefined, answer)
      } catch {
        finish(new Error("The Windows certificate helper returned an invalid answer."))
      }
    })
    child.stdin.end(JSON.stringify(request))
  })
}

/** The certificates of this user and this computer that can sign for an app registration, longest valid first. */
export async function listWindowsCertificates(helper: CertificateHelper, now = new Date()): Promise<WindowsCertificate[]> {
  const { certificates } = await helper({ action: "list" })
  if (!Array.isArray(certificates)) throw new Error("The Windows certificate helper returned an invalid answer.")
  const found = new Map<string, WindowsCertificate>()
  for (const entry of certificates as Array<Record<string, unknown>>) {
    const certificate = describe(entry)
    if (!certificate || Date.parse(certificate.notAfter) <= now.getTime() || Date.parse(certificate.notBefore) > now.getTime()) continue
    found.set(`${certificate.store}|${certificate.thumbprintSha256}`, certificate)
  }
  return [...found.values()].sort((a, b) => Date.parse(b.notAfter) - Date.parse(a.notAfter))
}

function describe(entry: Record<string, unknown>): WindowsCertificate | null {
  if ((entry.store !== "CurrentUser" && entry.store !== "LocalMachine") || typeof entry.certificate !== "string") return null
  try {
    // Everything shown is read from the certificate itself, never from the helper's description of it.
    const certificate = new X509Certificate(Buffer.from(entry.certificate, "base64"))
    // Entra ID accepts RSA keys of 2048 bits or more for app registrations.
    if (certificate.publicKey.asymmetricKeyType !== "rsa" || (certificate.publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) return null
    const provider = typeof entry.provider === "string" ? entry.provider.slice(0, 200) : ""
    return {
      store: entry.store,
      thumbprint: certificate.fingerprint.replaceAll(":", ""),
      thumbprintSha256: certificate.fingerprint256.replaceAll(":", ""),
      subject: commonName(certificate.subject),
      issuer: commonName(certificate.issuer),
      notBefore: new Date(certificate.validFrom).toISOString(),
      notAfter: new Date(certificate.validTo).toISOString(),
      certificatePem: certificate.toString(),
      provider,
      hardware: provider === "Microsoft Platform Crypto Provider",
    }
  } catch {
    return null
  }
}

function commonName(name: string): string {
  return /(?:^|\n)CN=([^\n]+)/.exec(name)?.[1]?.trim() ?? name.replaceAll("\n", ", ")
}

export async function signWithWindowsCertificate(helper: CertificateHelper, certificate: { store: WindowsCertificateStore; thumbprint: string }, data: Buffer, padding: AssertionPadding): Promise<Buffer> {
  const { signature } = await helper({ action: "sign", store: certificate.store, thumbprint: certificate.thumbprint, padding, data: data.toString("base64") })
  if (typeof signature !== "string" || !signature) throw new Error("The Windows certificate helper returned no signature.")
  return Buffer.from(signature, "base64")
}
