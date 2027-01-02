import { expect, it, vi } from "vitest"
import { azureBackupContainers } from "./helpers/azure-backup-containers"

const origin = "https://example.blob.core.windows.net"
const containers = ["intune-backups", "intune-backups-large", "tenant-metadata"]
const modified = "Fri, 01 Jan 2027 01:02:03 GMT"

function lab() {
  const owners = new Map<string, string>()
  const network = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.search !== "?restype=container") return new Response()
    const headers = new Headers(init?.headers)
    if (init?.method === "PUT") {
      owners.set(url.pathname, headers.get("x-ms-meta-tvsrun")!)
      return new Response(null, { status: 201 })
    }
    if (init?.method === "HEAD") {
      const owner = owners.get(url.pathname)
      return owner ? new Response(null, { headers: { "x-ms-meta-tvsrun": owner, "last-modified": modified } })
        : new Response(null, { status: 404 })
    }
    if (init?.method === "DELETE") {
      if (headers.get("If-Unmodified-Since") !== modified) return new Response(null, { status: 412 })
      owners.delete(url.pathname)
      return new Response(null, { status: 202 })
    }
    throw new Error("Unexpected container operation")
  })
  const isolated = azureBackupContainers("example", async () => "fixture", network)
  const operations = (path: string) => network.mock.calls
    .filter(([input]) => String(input) === origin + path + "?restype=container")
    .map(([, init]) => init?.method)
  return { isolated, network, owners, operations }
}

it("rewrites only the container for URL, string and Request inputs and keeps uploads at a known byte length", async () => {
  const { isolated, network, owners } = lab()
  await isolated.create()
  const [run] = owners.values()
  expect(run).toBeTruthy()
  const paths = containers.map(name => `/e2e-tenuvault-${run!.slice(0, 18)}-${name}`)
  expect([...owners.keys()]).toEqual(paths)
  expect(new Set(owners.values()).size).toBe(1)
  const suffix = "/backup/Policy%2020%25%20%235.json?comp=block&blockid=a%2Bb%2F%3D"
  const payload = new TextEncoder().encode("Grüße 🔒")
  const signal = new AbortController()
  const init = { method: "PUT", headers: { "x-ms-blob-type": "BlockBlob" }, body: payload, signal: signal.signal }
  const url = new URL(origin + "/intune-backups" + suffix)
  await isolated.fetch(url, init)
  expect(url.href).toBe(origin + "/intune-backups" + suffix)
  expect(network).toHaveBeenLastCalledWith(new URL(origin + paths[0] + suffix), { ...init, redirect: "error" })

  const request = new Request(origin + "/intune-backups-large" + suffix, init)
  await isolated.fetch(request)
  const [destination, sent] = network.mock.calls.at(-1)!
  expect(String(destination)).toBe(origin + paths[1] + suffix)
  expect(sent).toMatchObject({ method: "PUT", redirect: "error" })
  expect(new Headers(sent?.headers).get("x-ms-blob-type")).toBe("BlockBlob")
  // Forwarding request.body would turn this into a chunked upload, which Blob Storage rejects.
  expect(sent?.body).toBeInstanceOf(ArrayBuffer)
  expect(new Uint8Array(sent!.body as ArrayBuffer)).toEqual(payload)
  signal.abort()
  expect(sent?.signal?.aborted).toBe(true)

  const query = "?restype=container&comp=list&prefix=backup%2F&marker=a%2Bb"
  await isolated.fetch(origin + "/tenant-metadata" + query)
  expect(network).toHaveBeenLastCalledWith(new URL(origin + paths[2] + query), { redirect: "error" })
})

it("refuses malformed account names before creating the storage client", () => {
  for (const account of ["ab", "bad-name", "example.blob.core.windows.net", "x".repeat(25)]) {
    expect(() => azureBackupContainers(account, async () => "fixture", vi.fn<typeof fetch>())).toThrow("Expected an Azure lab storage account name")
  }
})

it("rejects uncreated containers, other accounts and insecure origins before sending any data", async () => {
  const { isolated, network } = lab()
  const backup = origin + "/intune-backups/backup/item.json"
  await expect(isolated.fetch(backup)).rejects.toThrow("Unexpected lab storage destination")
  expect(network).not.toHaveBeenCalled()
  await isolated.create()
  network.mockClear()
  for (const url of [origin + "/other/backup", backup.replace("example.", "other."), backup.replace("https:", "http:"), backup.replace(".net/", ".net./")]) {
    await expect(isolated.fetch(new Request(url, { method: "DELETE" }))).rejects.toThrow("Unexpected lab storage destination")
  }
  expect(network).not.toHaveBeenCalled()
  const graph = new Request("https://graph.microsoft.com/v1.0/organization")
  await isolated.fetch(graph)
  expect(network).toHaveBeenCalledExactlyOnceWith(graph, undefined)
})

it("checks ownership, deletes conditionally and verifies absence for every container it created", async () => {
  const { isolated, owners, operations, network } = lab()
  await isolated.create()
  const paths = [...owners.keys()]
  expect(paths).toHaveLength(3)
  await isolated.cleanup()
  for (const path of paths) expect(operations(path)).toEqual(["PUT", "HEAD", "DELETE", "HEAD"])
  expect(owners.size).toBe(0)
  for (const [, init] of network.mock.calls) expect(init?.redirect).toBe("error")
  network.mockClear()
  for (const name of containers) await expect(isolated.fetch(origin + "/" + name)).rejects.toThrow("Unexpected lab storage destination")
  expect(network).not.toHaveBeenCalled()
})

it("leaves a container with a different owner intact while cleaning the others", async () => {
  const { isolated, owners, operations } = lab()
  await isolated.create()
  const [changed] = owners.keys()
  owners.set(changed!, "another-run")
  await expect(isolated.cleanup()).rejects.toThrow("Lab storage cleanup failed")
  expect(operations(changed!)).toEqual(["PUT", "HEAD"])
  expect([...owners.keys()]).toEqual([changed])
  await expect(isolated.fetch(origin + "/intune-backups")).rejects.toThrow("Unexpected lab storage destination")
})

it("fails cleanup if the container still exists after an accepted deletion", async () => {
  const { isolated, network, owners, operations } = lab()
  await isolated.create()
  const [retained] = owners.keys()
  const handle = network.getMockImplementation()!
  network.mockImplementation(async (input, init) => {
    if (init?.method === "DELETE" && new URL(String(input)).pathname === retained) return new Response(null, { status: 202 })
    return handle(input, init)
  })
  await expect(isolated.cleanup()).rejects.toThrow("Lab storage cleanup failed")
  expect(operations(retained!)).toEqual(["PUT", "HEAD", "DELETE", "HEAD"])
  expect([...owners.keys()]).toEqual([retained])
})

it("cleans up only successful creations after a conflict", async () => {
  const { isolated, network, owners, operations } = lab()
  const create = network.getMockImplementation()!
  network.mockImplementationOnce(create).mockResolvedValueOnce(new Response(null, { status: 409 }))
  await expect(isolated.create()).rejects.toThrow("Lab container creation failed (409)")
  const [created] = owners.keys()
  const conflict = new URL(String(network.mock.calls[1]![0])).pathname
  await isolated.cleanup()
  expect(operations(created!)).toEqual(["PUT", "HEAD", "DELETE", "HEAD"])
  expect(operations(conflict)).toEqual(["PUT"])
  expect(owners.size).toBe(0)
})
