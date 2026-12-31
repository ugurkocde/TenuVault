import { S3Client } from "@aws-sdk/client-s3"
import { createServer } from "node:http"

export const location = { kind: "s3", format: "json", owner: "123456789012", region: "eu-north-1", bucket: "test-bucket", prefix: "json" } as const

// Exercise the real SDK's conditional writes and read-back over loopback.
export async function loopbackS3() {
  const objects = new Map<string, Buffer>()
  const requests: string[] = []
  let fault: "denied" | "corrupt" | undefined
  const server = createServer(async (req, res) => {
    requests.push(req.method!)
    const name = req.url?.match(/^\/test-bucket\/json\/([a-f0-9]{64}\.(?:json|check|tvc|part))(?:\?|$)/)?.[1]
    if (!name || req.headers["x-amz-expected-bucket-owner"] !== location.owner) return res.writeHead(403).end()
    if (req.method === "PUT") {
      if (req.headers["if-none-match"] !== "*" || (name.endsWith(".json") && req.headers["content-type"] !== "application/json")) return res.writeHead(400).end()
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      if (fault === "denied") return res.writeHead(403).end("<Error><Code>AccessDenied</Code><Message>private-diagnostic</Message></Error>")
      if (objects.has(name)) return res.writeHead(412).end()
      objects.set(name, Buffer.concat(chunks))
      return res.end()
    }
    if (req.method !== "GET" || !objects.has(name)) return res.writeHead(404).end()
    res.end(fault === "corrupt" ? Buffer.from("[]") : objects.get(name))
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing test endpoint")
  const client = new S3Client({ region: location.region, endpoint: "http://127.0.0.1:" + address.port,
    forcePathStyle: true, credentials: { accessKeyId: "test", secretAccessKey: "test" }, maxAttempts: 1 })
  return {
    client, objects, requests,
    set fault(value: typeof fault) { fault = value },
    close() { client.destroy(); server.close() },
  }
}
