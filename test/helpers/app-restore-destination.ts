import { randomUUID } from "node:crypto"
import { expect, vi } from "vitest"
import { ingestContent, type ContentEncryption } from "../../src/main/app-backup/content-stream"
import type { RestoreGraph } from "../../src/main/app-backup/restore-graph"

async function* stream(buffer: Buffer) {
  for (let i = 0; i < buffer.length; i += 997) yield buffer.subarray(i, i + 997)
}

/** In-memory Graph and Blob Storage responses. No calls leave the test process. */
export function simulatedAppDestination() {
  let app: Record<string, unknown> | null = null, versions = 0, file: Record<string, unknown> | null = null, wire: Buffer = Buffer.alloc(0)
  let failCreateResponse = false, assigned = false
  const blocks = new Map<string, Buffer>(), appId = randomUUID(); let fileId = randomUUID()
  const calls: Array<[string, string, Record<string, unknown> | undefined]> = []
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input)); expect(init?.headers).not.toHaveProperty("authorization")
    if (url.searchParams.get("comp") === "block") blocks.set(url.searchParams.get("blockid")!, Buffer.from(init?.body as Uint8Array))
    else { const ids = [...String(init?.body).matchAll(/<Latest>([^<]+)<\/Latest>/g)].map(m => m[1]!); wire = Buffer.concat(ids.map(id => blocks.get(id)!)) }
    return new Response(null, { status: 201 })
  })
  const graph: RestoreGraph = vi.fn(async (method, url, body) => {
    calls.push([method, url, body]); const path = new URL(url).pathname
    if (path.endsWith("/mobileApps")) {
      if (method === "POST") { app = { ...body, id: appId }; if (failCreateResponse) { failCreateResponse = false; throw new Error("Lost create response") } return { id: appId } }
      return { value: app ? [app] : [] }
    }
    if (path.endsWith("/assignments")) return { value: assigned ? [{ id: "assigned" }] : [] }
    if (path.endsWith("/contentVersions")) { if (method === "POST") { versions++; file = null; return { id: String(versions) } } return { value: Array.from({ length: versions }, (_, i) => ({ id: String(i + 1) })) } }
    if (path.endsWith("/files")) {
      if (method === "POST") { fileId = randomUUID(); file = { ...body, id: fileId, isCommitted: false, uploadState: "azureStorageUriRequestSuccess", azureStorageUri: "https://example.blob.core.windows.net/upload/file?sig=private" }; return { id: fileId } }
      return { value: file ? [file] : [] }
    }
    if (path.endsWith("/renewUpload")) { file!.uploadState = "azureStorageUriRenewalSuccess"; return {} }
    if (path.endsWith("/commit")) {
      await ingestContent(stream(wire), body!.fileEncryptionInfo as ContentEncryption, file!.size as number, async () => {})
      Object.assign(file!, { uploadState: "commitFileSuccess", isCommitted: true }); return {}
    }
    if (path.endsWith(fileId)) return file!
    if (path.endsWith(appId)) { if (method === "PATCH") Object.assign(app!, body, { publishingState: "published" }); return app! }
    throw new Error(`Unexpected ${method} ${path}`)
  })
  return { graph, fetcher, calls, get app() { return app }, get wire() { return wire }, loseCreate: () => { failCreateResponse = true }, assign: () => { assigned = true } }
}
