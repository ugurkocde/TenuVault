import { X509Certificate, constants, createHash, randomUUID, verify } from "node:crypto"

/** How a key outside this process signs: RSA-PSS as Microsoft asks for, or PKCS #1 for keys that cannot. */
export type AssertionPadding = "pss" | "pkcs1"

/** Signs `data` with SHA-256 and the certificate's private key, which this process never sees. */
export type AssertionSigner = (data: Buffer, padding: AssertionPadding) => Promise<Buffer>

const LIFETIME_SECONDS = 600
/** A device clock slightly ahead of Entra's must not make a new assertion invalid. */
const CLOCK_ALLOWANCE_SECONDS = 60

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")

function signed(data: Buffer, signature: Buffer, certificate: X509Certificate, padding: AssertionPadding): boolean {
  return verify("sha256", data, padding === "pss"
    ? { key: certificate.publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }
    : { key: certificate.publicKey, padding: constants.RSA_PKCS1_PADDING }, signature)
}

/**
 * The client assertion that proves an app registration with a certificate whose key stays in
 * Windows or the TPM. Microsoft documents PS256 with the SHA-256 thumbprint. Some TPMs and older
 * key providers cannot produce the salt length PS256 needs, so the signature is checked here
 * before it is sent, and such a key signs RS256 with the SHA-1 thumbprint instead.
 */
export async function certificateAssertion(options: {
  tenantId: string
  clientId: string
  certificatePem: string
  sign: AssertionSigner
  /** The padding that worked for this key before, tried first. */
  padding?: AssertionPadding
  now?: () => Date
}): Promise<{ assertion: string; padding: AssertionPadding; expiresAt: number }> {
  const certificate = new X509Certificate(options.certificatePem)
  const issued = Math.floor((options.now?.() ?? new Date()).getTime() / 1000)
  const claims = encode({
    aud: `https://login.microsoftonline.com/${options.tenantId}/oauth2/v2.0/token`,
    iss: options.clientId,
    sub: options.clientId,
    jti: randomUUID(),
    iat: issued,
    nbf: issued - CLOCK_ALLOWANCE_SECONDS,
    exp: issued + LIFETIME_SECONDS,
  })
  const thumbprint = (algorithm: "sha1" | "sha256") => createHash(algorithm).update(certificate.raw).digest("base64url")
  let failure: unknown
  for (const padding of options.padding === "pkcs1" ? ["pkcs1"] as const : ["pss", "pkcs1"] as const) {
    const header = encode(padding === "pss"
      ? { alg: "PS256", typ: "JWT", "x5t#S256": thumbprint("sha256") }
      : { alg: "RS256", typ: "JWT", x5t: thumbprint("sha1") })
    const data = Buffer.from(`${header}.${claims}`)
    try {
      const signature = await options.sign(data, padding)
      if (signed(data, signature, certificate, padding)) return { assertion: `${header}.${claims}.${signature.toString("base64url")}`, padding, expiresAt: (issued + LIFETIME_SECONDS) * 1000 }
      failure = undefined
    } catch (error) {
      failure = error
    }
  }
  throw failure instanceof Error ? failure : new Error("The certificate's private key did not produce a valid signature.")
}
