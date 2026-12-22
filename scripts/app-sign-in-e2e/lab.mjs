/**
 * What the app sign-in test does in the test tenant itself, apart from the app: it uploads the
 * public certificate of the Backup Reader, and changes and reads the one policy the restore test
 * uses. It signs in as its own app registration with a certificate. The app under test never
 * gets this identity.
 */
import { createHash, constants, randomUUID, sign, X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import { assert, sleep } from "../nightly-verification/app.mjs"

const GRAPH = "https://graph.microsoft.com/beta"
const encode = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url")

export class Lab {
  #token = null
  constructor(config) {
    this.config = config
  }

  async #signIn() {
    if (this.#token && this.#token.until > Date.now()) return this.#token.value
    const { tenantId, runnerClientId, runnerCertificate, runnerKey } = this.config
    const url = `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`
    const now = Math.floor(Date.now() / 1000)
    const thumbprint = createHash("sha256").update(new X509Certificate(readFileSync(runnerCertificate)).raw).digest("base64url")
    const unsigned = `${encode({ alg: "PS256", typ: "JWT", "x5t#S256": thumbprint })}.${encode({ aud: url, iss: runnerClientId, sub: runnerClientId, jti: randomUUID(), nbf: now - 60, exp: now + 300 })}`
    const signature = sign("sha256", Buffer.from(unsigned), { key: readFileSync(runnerKey), padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 })
    const response = await fetch(url, { method: "POST", signal: AbortSignal.timeout(30_000), body: new URLSearchParams({
      client_id: runnerClientId, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials",
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", client_assertion: `${unsigned}.${signature.toString("base64url")}`,
    }) })
    const data = await response.json()
    assert(response.ok, `The test's own identity could not sign in: ${String(data.error_description ?? response.status).split("\n")[0]}`)
    this.#token = { value: data.access_token, until: Date.now() + (data.expires_in - 300) * 1000 }
    return data.access_token
  }

  async #graph(method, path, body) {
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(GRAPH + path, {
        method, signal: AbortSignal.timeout(60_000), body: body && JSON.stringify(body),
        headers: { Authorization: `Bearer ${await this.#signIn()}`, "Content-Type": "application/json" },
      })
      if (response.ok) return response.status === 204 ? null : response.json().catch(() => null)
      if (attempt < 5 && (response.status === 429 || response.status >= 500)) { await sleep(attempt * 5000); continue }
      const data = await response.json().catch(() => null)
      throw new Error(`${method} ${path.split("/").slice(0, 3).join("/")} answered ${response.status}: ${data?.error?.message ?? "no message"}`)
    }
  }

  /** The Backup Reader accepts exactly this certificate from now on. Without one, it accepts none. */
  async setReaderCertificate(pem) {
    const key = pem?.replace(/-----[^-]+-----|\s/g, "")
    await this.#graph("PATCH", `/applications/${this.config.readerObjectId}`, {
      keyCredentials: key ? [{ type: "AsymmetricX509Cert", usage: "Verify", key, displayName: "app sign-in test" }] : [],
    })
  }

  async policyDescription() {
    return (await this.#graph("GET", `/deviceManagement/deviceConfigurations/${this.config.policyId}?$select=id,description`)).description
  }

  async setPolicyDescription(description) {
    await this.#graph("PATCH", `/deviceManagement/deviceConfigurations/${this.config.policyId}`, { "@odata.type": "#microsoft.graph.windows10GeneralConfiguration", description })
    for (let attempt = 0; attempt < 20; attempt++) {
      if ((await this.policyDescription()) === description) return
      await sleep(1500)
    }
    throw new Error("The test policy did not take its new description.")
  }
}
