import { createHash, randomUUID } from "node:crypto"
import { link, open, unlink } from "node:fs/promises"
import { join } from "node:path"
import { AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, GetObjectCommand, PutObjectCommand, S3Client, UploadPartCommand } from "@aws-sdk/client-s3"
import { copyLimit, type CopyTarget } from "./copies"

function objectName(name: string) {
  if (!/^[a-f0-9]{64}\.(?:tvc|part|check)$/.test(name)) throw new Error("Invalid recovery object name")
  return name
}

// The small, content-addressed check object is kept so S3 deployments do not need object deletion rights.
export async function checkDestination(target: CopyTarget) {
  const marker = Buffer.from("TenuVault destination check " + randomUUID())
  const name = createHash("sha256").update(marker).digest("hex") + ".check"
  await target.putOnce(name, marker)
  if (!(await target.read(name)).equals(marker)) throw new Error("Destination read-back failed")
}

// A destination ID is immutable. Changing the path or AWS location requires a new enrollment.
export function folderTarget(id: string, root: string): CopyTarget {
  return {
    id,
    async putOnce(name, data) {
      const final = join(root, objectName(name))
      const temporary = join(root, randomUUID() + ".partial")
      const file = await open(temporary, "wx", 0o600)
      try {
        try { await file.writeFile(data); await file.sync() } finally { await file.close() }
        try { await link(temporary, final) } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === "EPERM" || code === "ENOTSUP" || code === "ENOSYS") {
            throw new Error("Choose a destination that supports atomic hard links.")
          }
          if (code !== "EEXIST") throw error
        }
        // Windows does not support fsync on a directory handle.
        if (process.platform !== "win32") {
          const directory = await open(root, "r")
          try { await directory.sync() } finally { await directory.close() }
        }
      } finally { await unlink(temporary) }
    },
    async read(name) {
      const file = await open(join(root, objectName(name)), "r")
      try {
        const { size } = await file.stat()
        if (size > copyLimit) throw new Error("Oversized copy")
        const bytes = Buffer.alloc(size)
        let offset = 0
        while (offset < size) {
          const { bytesRead } = await file.read(bytes, offset, size - offset, offset)
          if (!bytesRead) throw new Error("Truncated copy")
          offset += bytesRead
        }
        if ((await file.stat()).size !== size) throw new Error("Copy changed during verification")
        return bytes
      } finally { await file.close() }
    },
  }
}

export interface BucketLocation { id: string; bucket: string; owner: string; prefix: string; region: string; kmsKey?: string }
export function s3Target(location: BucketLocation, client?: S3Client, signal?: AbortSignal): CopyTarget {
  const { id, bucket, owner, prefix, region, kmsKey } = location
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) || bucket.includes("..") || /^\d+\.\d+\.\d+\.\d+$/.test(bucket) || !/^\d{12}$/.test(owner)
    || !/^[a-z]{2}-(?:gov-)?[a-z]+-\d+$/.test(region) || !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(prefix) || prefix.length > 512) {
    throw new Error("Invalid S3 location")
  }
  if (kmsKey && !/^arn:aws(?:-us-gov|-cn)?:kms:[a-z0-9-]+:\d{12}:key\/[a-zA-Z0-9-]+$/.test(kmsKey)) throw new Error("Enter a KMS key ARN")
  const encryption = kmsKey ? { ServerSideEncryption: "aws:kms" as const, SSEKMSKeyId: kmsKey } : {}
  const s3 = client ?? new S3Client({ region, forcePathStyle: bucket.includes("."), ignoreConfiguredEndpointUrls: true, requestHandler: { connectionTimeout: 10000, requestTimeout: 90000, throwOnRequestTimeout: true } })
  const options = { abortSignal: signal }
  const object = (name: string) => ({ Bucket: bucket, ExpectedBucketOwner: owner, Key: prefix + "/" + objectName(name) })
  return {
    id,
    close: () => { if (!client) s3.destroy() },
    async putOnce(name, data) {
      try {
        if (data.length > 8 * 1024 * 1024) {
          const base = object(name)
          const { UploadId } = await s3.send(new CreateMultipartUploadCommand({ ...base, ...encryption, ChecksumAlgorithm: "SHA256" }), options)
          if (!UploadId) throw new Error("Missing multipart upload ID")
          const Parts = []
          try {
            for (let offset = 0; offset < data.length; offset += 8 * 1024 * 1024) {
              const Body = data.subarray(offset, offset + 8 * 1024 * 1024)
              const PartNumber: number = Parts.length + 1
              const ChecksumSHA256 = createHash("sha256").update(Body).digest("base64")
              const { ETag } = await s3.send(new UploadPartCommand({ ...base, UploadId, PartNumber, Body, ChecksumSHA256 }), options)
              if (!ETag) throw new Error("Missing uploaded part receipt")
              Parts.push({ PartNumber, ETag, ChecksumSHA256 })
            }
            await s3.send(new CompleteMultipartUploadCommand({ ...base, UploadId, IfNoneMatch: "*", MultipartUpload: { Parts } }), options)
            return
          } catch (error) {
            await s3.send(new AbortMultipartUploadCommand({ ...base, UploadId })).catch(() => undefined)
            throw error
          }
        }
        await s3.send(new PutObjectCommand({ ...object(name), ...encryption, Body: data, IfNoneMatch: "*",
          ChecksumSHA256: createHash("sha256").update(data).digest("base64") }), options)
      } catch (error) {
        // An earlier attempt may have completed before its response was lost. Always read back.
        if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 412) throw error
      }
    },
    async read(name) {
      const { Body, ContentLength } = await s3.send(new GetObjectCommand(object(name)), options)
      if (!Body) throw new Error("Missing S3 copy")
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of Body as AsyncIterable<Uint8Array>) {
        size += chunk.length
        if (size > copyLimit) throw new Error("Oversized S3 copy")
        chunks.push(Buffer.from(chunk))
      }
      if (size !== ContentLength) throw new Error("Incomplete S3 copy")
      return Buffer.concat(chunks)
    },
  }
}
