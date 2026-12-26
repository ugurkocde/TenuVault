import { generateKeyPairSync, sign } from "node:crypto"
import { expect, it } from "vitest"
import { verifyAssessmentGrant } from "../src/main/license/cis-grant"
import { decodeToken } from "../src/main/license/service"

it("binds grants to the signed scope, tenant, installation and five-minute window", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const issue = (change: object = {}) => {
    const body = "cis1." + Buffer.from(JSON.stringify({ v: 1, aud: "cis-assessment", tenantId: "tenant", installId: "install", level: 1, iat: 100, exp: 400, ...change })).toString("base64url")
    return body + "." + sign(null, Buffer.from(body), privateKey).toString("base64url")
  }
  const check = (token: string) => verifyAssessmentGrant(token, [publicKey], "tenant", "install", 101000)
  expect(check(issue())?.expires).toBe(460000)
  expect(decodeToken(issue(), [publicKey])).toBeNull()
  for (const change of [{ v: 2 }, { plan: "pro" }, { level: 2 }, { aud: "other" }, { tenantId: "other" }, { installId: "other" }, { exp: 401 }, { exp: 41, iat: 1 }, { iat: 162 }]) expect(check(issue(change))).toBeNull()
  expect(check(issue({ iat: 161 }))).not.toBeNull()
  expect(check(issue() + "tail")).toBeNull()
})
