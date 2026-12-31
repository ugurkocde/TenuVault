import { expect, it, vi } from "vitest"
import { postServiceWebhook } from "../src/main/managed-backup/webhook"

const { lookup, request } = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }))
vi.mock("node:dns/promises", () => ({ lookup }))
vi.mock("node:https", () => ({ request }))

it("pins each service delivery to a checked DNS answer and rejects private answers on retry", async () => {
  const address = { family: 4, address: "1.1.1.1" }
  lookup.mockResolvedValueOnce([address]).mockResolvedValueOnce([address, { family: 6, address: "::1" }])
  request.mockImplementation((url, options, response) => {
    expect(url.hostname).toBe("alerts.example.org")
    expect(options.agent).toBe(false)
    const resolved = vi.fn()
    options.lookup(url.hostname, {}, resolved)
    expect(resolved).toHaveBeenCalledWith(null, address.address, address.family)
    return { on: vi.fn(), end: () => response({ statusCode: 503, destroy: vi.fn() }) }
  })
  const post = () => postServiceWebhook("https://alerts.example.org/", { headers: {}, body: "{}" }, new AbortController().signal)
  await expect(post()).resolves.toBe(503)
  await expect(post()).rejects.toThrow("ENOTPUBLIC")
  expect(lookup).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenCalledOnce()
})
