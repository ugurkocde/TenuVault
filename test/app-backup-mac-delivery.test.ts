import { createHash, randomBytes, randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { authorizeMacSession, macDelivery } from "../src/main/app-backup/mac-delivery"
import { TENUVAULT_CLIENT_ID } from "../src/shared/tenant-connection"

const tenant = randomUUID(), client = randomUUID(), operator = randomUUID(), serial = "LABMAC1234"
const claims = { tid: tenant, azp: client, oid: operator, iat: Math.floor(Date.now()/1000),
  scp: "DeviceManagementApps.ReadWrite.All User.Read", wids: ["3a2c62db-5318-420d-8d74-23affee5d9d5"] }
const token = (overrides = {}) => "mock." + Buffer.from(JSON.stringify({ ...claims, ...overrides })).toString("base64url") + ".fixture"
const device = { id: randomUUID(), operatingSystem: "macOS", managementState: "managed", serialNumber: serial }

it("confirms the delegated operator and one managed Mac in Graph", async () => {
  const fetcher = vi.fn<typeof fetch>(async url => {
    const target = new URL(String(url))
    expect(target.origin).toBe("https://graph.microsoft.com")
    if (target.pathname === "/beta/me") return Response.json({ id: operator })
    expect(target.pathname).toBe("/beta/deviceManagement/managedDevices")
    expect(target.searchParams.get("$filter")).toBe("serialNumber eq 'LABMAC1234'")
    return Response.json({ value: [device] })
  })
  expect(await authorizeMacSession(tenant, client, token(), fetcher, async () => serial)).toBe(operator + "/" + device.id)
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it("rejects a stale session, wrong operator, wrong app or missing rights", async () => {
  for (const fields of [{ tid: randomUUID() }, { azp: randomUUID() }, { oid: "" }, { wids: [] }, { iat: 0 }, { scp: "User.Read" }]) {
    const fetcher = vi.fn()
    await expect(authorizeMacSession(tenant, client, token(fields), fetcher)).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  }
  await expect(authorizeMacSession(tenant, TENUVAULT_CLIENT_ID, token({ azp: TENUVAULT_CLIENT_ID }), vi.fn())).rejects.toThrow()
  await expect(authorizeMacSession(tenant, client, token(), async () => Response.json({ id: randomUUID() }))).rejects.toThrow("requester")
})

it("fails closed on missing, incomplete, duplicate, retired and mismatched device reads", async () => {
  for (const page of [{}, { value: [] }, { value: [device, device] }, { value: [{ ...device, serialNumber: "OTHER" }] },
    { value: [{ ...device, managementState: "retirePending" }] }, { value: [{ ...device, operatingSystem: "Windows" }] },
    { value: [device], "@odata.nextLink": "https://example.com/next" }]) {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ id: operator })).mockResolvedValueOnce(Response.json(page))
    await expect(authorizeMacSession(tenant, client, token(), fetcher, async () => serial)).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(2)
  }
})

const dirs: string[] = []
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })

describe.skipIf(process.platform === "win32")("main-process Mac broker protocol", () => {
  async function fixture(body: string) {
    const dir = await mkdtemp(join(tmpdir(), "tv-mac-protocol-"))
    dirs.push(dir)
    const path = join(dir, "helper")
    await writeFile(path, "#!/bin/sh\n" + body, { mode: 0o700 })
    return path
  }
  const req = { id: randomUUID(), bytes: 40, extension: "pkg" } as const
  async function receive(executable: string, signal = new AbortController().signal, progress = vi.fn()) {
    const result = macDelivery(executable, req, signal, progress)
    const parts: Buffer[] = []
    for await (const part of result.stream) parts.push(part)
    return { plain: Buffer.concat(parts), sha256: result.digest() }
  }
  it("parses a split trailer without exposing it as content", async () => {
    const data = randomBytes(40), hash = createHash("sha256").update(data).digest()
    const wire = Buffer.concat([Buffer.of(1), data, hash])
    const helper = await fixture('test "$1" = "' + req.id + '" && test "$2" = pkg && test "$3" = 40 || exit 11\n' +
      [wire.subarray(0, 1), wire.subarray(1, 45), wire.subarray(45)].map(part =>
        "printf '%s' '" + part.toString("base64") + "' | /usr/bin/openssl base64 -d -A").join("\n"))
    const progress = vi.fn()
    expect(await receive(helper, undefined, progress)).toEqual({ plain: data, sha256: hash.toString("hex") })
    expect(progress.mock.calls[0]?.[0].phase).toBe("mac-waiting")
  })
  it.each(["exit 12", "exit 13", "exit 14", "printf x", "printf '\\001short'", "printf '\\001'; /bin/dd if=/dev/zero bs=80 count=1"])("rejects invalid or incomplete output from %s", async body => {
    await expect(receive(await fixture(body))).rejects.toThrow()
  })
  it("stops a waiting broker on cancellation", async () => {
    const controller = new AbortController()
    await expect(receive(await fixture("printf '\\001'; exec /bin/sleep 15"), controller.signal,
      vi.fn(() => controller.abort()))).rejects.toThrow()
  })
})
