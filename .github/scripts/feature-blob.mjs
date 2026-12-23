import { readFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { assetDigest, blobClient, publishToStore } from "./store-blob.mjs"

function stable(version) {
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Missing or invalid stable version")
  return version
}

function versionOf(extension, body) {
  return stable(extension === "json" ? JSON.parse(body).version : /^\/Subject \(TenuVault v([\d.]+)\)$/m.exec(body)?.[1])
}

export async function publishFeatures(version, dir, assets, blob, fetchImpl = fetch) {
  stable(version)
  const files = ["pdf", "json"].map(extension => {
    const name = `TenuVault-${version}-features.${extension}`
    const filename = extension === "pdf" ? "tenuvault-features.pdf" : "features.json"
    const path = join(dir, name)
    if (versionOf(extension, readFileSync(path, "utf8")) !== version) throw new Error(`Wrong version in ${name}`)
    return {
      options: { multipart: false, contentType: `application/${extension}` },
      name, path, extension, sha256: assetDigest(assets, name),
      pathname: `desktop/v${version}/${filename}`, alias: `desktop/latest/${filename}`,
    }
  })
  await publishToStore({ files, fetchImpl, blob })

  // A run can stop after writing just the PDF. Check both versions before changing either.
  // Bind each overwrite to the ETag of the bytes we read, even if a cache served an old copy.
  const updates = []
  for (const file of files) {
    const current = await blob.get(file.alias)
    if (current) {
      if (!current.blob.etag) throw new Error(`No ETag for ${file.alias}`)
      const held = versionOf(file.extension, await new Response(current.stream).text())
      if (held.localeCompare(version, "en", { numeric: true }) > 0) {
        console.log(`Keeping newer feature catalog v${held}`)
        return
      }
    }
    updates.push({ file, etag: current?.blob.etag })
  }
  for (const { file, etag } of updates) {
    const { url } = await blob.put(file.alias, file.path, { ...file.options, cacheControlMaxAge: 60, allowOverwrite: Boolean(etag), ifMatch: etag })
    console.log(`Published ${url}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [version, dir, assetsPath] = process.argv.slice(2)
  await publishFeatures(version, dir, JSON.parse(readFileSync(assetsPath, "utf8")), await blobClient())
}
