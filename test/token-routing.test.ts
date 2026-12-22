import { describe, expect, it, vi } from "vitest"
import { asAdministrator, executionMetadata } from "../src/main/api/execution-metadata"
import { SignInRequiredError, type SilentTokenResult } from "../src/main/auth/msal"
import { tokenRouting, type TokenRoutingHost } from "../src/main/auth/token-routing"
import { ADMINISTRATOR_NEEDED } from "../src/shared/app-sign-in"
import { RESOURCE_SCOPES } from "../src/shared/constants"

const TENANT = "11111111-1111-1111-1111-111111111111"
const CLIENT = "22222222-2222-2222-2222-222222222222"
const { graph, storage, management } = RESOURCE_SCOPES

function setup(options: { app: boolean; admin: boolean }) {
  const host = {
    administrator: vi.fn<TokenRoutingHost["administrator"]>(async (tenant, client, scope) => {
      if (!options.admin) throw new SignInRequiredError(tenant, client, "You are not signed in to this tenant. Sign in to continue.", scope)
      return { accessToken: "admin" } as SilentTokenResult
    }),
    signedIn: () => options.admin, readsWithApp: () => options.app,
    reader: vi.fn<TokenRoutingHost["reader"]>(() => ({ mode: "app-only", registrationId: CLIENT, graph: async () => "app", storage: async () => "app" })),
    used: vi.fn(), askForSignIn: vi.fn(), registerStorageToken: vi.fn(),
  }
  const routing = tokenRouting(host)
  return { host, ...routing, ask: async (scope: string) => (await routing.tokenFor(TENANT, CLIENT, scope)).accessToken }
}
const preview = <T>(run: () => T) => executionMetadata.run({ prefersAdministrator: true }, run)

describe("token routing", () => {
  it("is the admin's for everything without app sign-in", async () => {
    const { ask, host } = setup({ app: false, admin: true })
    for (const scope of [graph, storage, management]) expect(await ask(scope)).toBe("admin")
    expect(host.reader).not.toHaveBeenCalled()
  })

  it("reads with the app even while an admin is signed in, and changes with the admin", async () => {
    const { ask } = setup({ app: true, admin: true })
    expect([await ask(graph), await ask(storage), await ask(management)]).toEqual(["app", "app", "admin"])
    expect(await asAdministrator(TENANT, () => ask(graph))).toBe("admin")
    expect(await asAdministrator(CLIENT, () => ask(graph))).toBe("app")
  })

  it("never lets the app stand in for a missing admin", async () => {
    const { ask, host } = setup({ app: true, admin: false })
    await expect(asAdministrator(TENANT, () => ask(graph))).rejects.toMatchObject({ prompt: ADMINISTRATOR_NEEDED })
    await expect(ask(management)).rejects.toMatchObject({ prompt: ADMINISTRATOR_NEEDED })
    expect(host.askForSignIn).toHaveBeenCalledWith(TENANT, CLIENT, ADMINISTRATOR_NEEDED, graph)
    expect(host.reader).not.toHaveBeenCalled()
  })

  it("previews with the admin when there is one, and with the app otherwise", async () => {
    expect(await preview(() => setup({ app: true, admin: true }).ask(graph))).toBe("admin")
    expect(await preview(() => setup({ app: true, admin: false }).ask(graph))).toBe("app")
  })

  it("keeps the admin's sign-in only for changes, never for reading, previews or background work", async () => {
    const { ask, personToken, host } = setup({ app: true, admin: true })
    await ask(graph)
    await preview(() => ask(graph))
    await ask(management)
    await personToken(TENANT, CLIENT, graph)
    expect(host.used).not.toHaveBeenCalled()
    await asAdministrator(TENANT, () => ask(graph))
    expect(host.used).toHaveBeenCalledExactlyOnceWith(TENANT)
  })

  it("sends mail as the admin who is signed in, without asking for one in the background", async () => {
    expect((await setup({ app: true, admin: true }).personToken(TENANT, CLIENT, graph)).accessToken).toBe("admin")
    const { personToken, host } = setup({ app: true, admin: false })
    await expect(personToken(TENANT, CLIENT, graph)).rejects.toBeInstanceOf(SignInRequiredError)
    expect(host.askForSignIn).not.toHaveBeenCalled()
    expect(host.reader).not.toHaveBeenCalled()
  })

  it("still asks for the sign-in of a tenant without app sign-in, in its own words", async () => {
    const { personToken, host } = setup({ app: false, admin: false })
    await expect(personToken(TENANT, CLIENT, graph)).rejects.toBeInstanceOf(SignInRequiredError)
    expect(host.askForSignIn).toHaveBeenCalledOnce()
    expect(host.askForSignIn.mock.calls[0]![2]).not.toBe(ADMINISTRATOR_NEEDED)
  })

  it("credits reading to the app", async () => {
    const { ask } = setup({ app: true, admin: true })
    const metadata = {}
    await executionMetadata.run(metadata, () => ask(graph))
    expect(metadata).toMatchObject({ tokenActor: { username: `app:${CLIENT}` } })
  })
})
