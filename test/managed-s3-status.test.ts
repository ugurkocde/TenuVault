import { S3Client } from "@aws-sdk/client-s3"
import { randomUUID } from "node:crypto"
import { createServer, type RequestListener } from "node:http"
import { expect, it } from "vitest"
import { inspectS3, s3ErrorMessage, s3Target } from "../src/main/managed-backup/targets"

const location = { id: randomUUID(), bucket: "test-bucket", region: "eu-north-1", prefix: "secondary/copies", owner: "123456789012" }
const catalog = "a".repeat(64) + ".tvc"

// Exercise the SDK's signed requests and XML/header parsing without AWS credentials.
async function withS3(handler: RequestListener, test: (client: S3Client) => Promise<void>) {
  const unexpected: string[] = []
  const server = createServer((request, response) => {
    if (!request.headers.authorization?.startsWith("AWS4-HMAC-SHA256") || request.headers["x-amz-expected-bucket-owner"] !== location.owner) {
      unexpected.push(request.url!)
    }
    handler(request, response)
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing test endpoint")
  const client = new S3Client({
    region: location.region, endpoint: "http://127.0.0.1:" + address.port,
    forcePathStyle: true, credentials: { accessKeyId: "test", secretAccessKey: "test" }, maxAttempts: 1,
  })
  try {
    await test(client)
    expect(unexpected).toEqual([])
  } finally { client.destroy(); server.close() }
}

it("reads versioning, Object Lock and the catalog lifecycle date with owner-bound requests only", async () => {
  const requests: string[] = []
  const expiry = "Sat, 02 Jan 2027 00:00:00 GMT"
  await withS3((req, res) => {
    const url = new URL(req.url!, "http://localhost")
    requests.push(req.method + " " + url.pathname)
    if (url.searchParams.has("versioning")) res.end("<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>")
    else if (url.searchParams.has("object-lock")) res.end("<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled></ObjectLockConfiguration>")
    else res.writeHead(200, { "x-amz-object-lock-retain-until-date": "2027-01-01T00:00:00Z", "x-amz-expiration": 'expiry-date="' + expiry + '", rule-id="test"', Expires: "Mon, 01 Jan 2029 00:00:00 GMT" }).end()
  }, async client => {
    expect(await inspectS3(location, catalog, client)).toEqual({ versioning: "enabled", objectLock: true, retainUntil: Date.parse("2027-01-01T00:00:00Z"), expiresAt: Date.parse(expiry) })
    expect(requests.sort()).toEqual(["GET /test-bucket/", "GET /test-bucket/", "HEAD /test-bucket/secondary/copies/" + catalog])
  })
})

it("keeps denied or unavailable fields unknown and does not infer retention from a cache header", async () => {
  await withS3((req, res) => {
    if (req.url!.includes("versioning")) res.end("<VersioningConfiguration><Status>Suspended</Status></VersioningConfiguration>")
    else if (req.method === "HEAD") res.writeHead(200, { Expires: "Mon, 01 Jan 2029 00:00:00 GMT" }).end()
    else res.writeHead(403).end("<Error><Code>AccessDenied</Code></Error>")
  }, async client => {
    expect(await inspectS3(location, catalog, client)).toEqual({ versioning: "suspended" })
  })
})

it("distinguishes unconfigured features from failed reads and skips HEAD without a catalog", async () => {
  const methods: string[] = []
  await withS3((req, res) => {
    methods.push(req.method!)
    if (req.url!.includes("versioning")) res.end("<VersioningConfiguration/>")
    else res.writeHead(404).end("<Error><Code>ObjectLockConfigurationNotFoundError</Code></Error>")
  }, async client => {
    expect(await inspectS3(location, undefined, client)).toEqual({ versioning: "disabled", objectLock: false })
    expect(methods).toEqual(["GET", "GET"])
  })
})

it("validates the location and catalog before contacting S3", async () => {
  let requests = 0
  await withS3((_req, res) => { requests++; res.end() }, async client => {
    await expect(inspectS3({ ...location, owner: "" }, catalog, client)).rejects.toThrow("Invalid S3 location")
    await expect(inspectS3(location, "../" + catalog, client)).rejects.toThrow("Invalid recovery object name")
    expect(requests).toBe(0)
  })
})

it("reports cumulative bytes for accepted parts and single uploads", async () => {
  const sizes: number[] = []
  await withS3((req, res) => {
    req.resume()
    req.on("end", () => {
      if (req.method === "PUT") {
        sizes.push(Number(req.headers["content-length"]))
        res.writeHead(200, { ETag: '"receipt"' }).end()
      } else if (req.url!.includes("uploads")) res.end("<InitiateMultipartUploadResult><UploadId>upload</UploadId></InitiateMultipartUploadResult>")
      else res.end("<CompleteMultipartUploadResult/>")
    })
  }, async client => {
    const target = s3Target(location, client)
    const size = 8 * 1024 * 1024
    const progress: number[] = []
    await target.putOnce("b".repeat(64) + ".part", Buffer.alloc(size + 20), bytes => progress.push(bytes))
    await target.putOnce(catalog, Buffer.alloc(42), bytes => progress.push(bytes))
    expect(sizes).toEqual([size, 20, 42])
    expect(progress).toEqual([size, size + 20, 42])
  })
})

it("never displays the AWS response body and leaves failed metadata reads unknown", async () => {
  await withS3((_req, res) => res.writeHead(403).end("<Error><Code>AccessDenied</Code><Message>private details</Message></Error>"), async client => {
    expect(await inspectS3(location, catalog, client)).toEqual({})
    const message = await s3Target(location, client).read(catalog).catch(s3ErrorMessage)
    expect(message).toContain("bucket owner account ID")
    expect(message).not.toContain("private details")
  })
})

it("recognizes AWS setup, region, missing object and transport failures without echoing unknown errors", () => {
  expect(s3ErrorMessage({ name: "CredentialsProviderError" })).toContain("AWS profile")
  expect(s3ErrorMessage({ Code: "ExpiredToken", $metadata: { httpStatusCode: 403 } })).toContain("renew the session")
  expect(s3ErrorMessage({ name: "AuthorizationHeaderMalformed" })).toContain("region")
  expect(s3ErrorMessage({ name: "NoSuchBucket", $metadata: { httpStatusCode: 404 } })).toContain("bucket name")
  expect(s3ErrorMessage({ name: "NoSuchKey" })).toContain("required part")
  expect(s3ErrorMessage({ code: "ECONNRESET" })).toContain("interrupted")
  expect(s3ErrorMessage(new Error("private details"))).toBeUndefined()
  expect(s3ErrorMessage("private details")).toBeUndefined()
})
