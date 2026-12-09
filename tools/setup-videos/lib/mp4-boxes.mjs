import { open } from "node:fs/promises"

/** @import { FileHandle } from "node:fs/promises" */

/** @param {FileHandle} file @param {number} offset @param {number} limit */
async function* boxes(file, offset, limit) {
  const header = Buffer.alloc(16)
  while (offset < limit) {
    if (limit - offset < 8 || (await file.read(header, 0, 8, offset)).bytesRead !== 8) {
      throw new Error("Truncated MP4 box header.")
    }
    const type = header.toString("ascii", 4, 8)
    let length = header.readUInt32BE(0)
    let headerSize = 8
    if (length === 1) {
      headerSize = 16
      if (limit - offset < 16 || (await file.read(header, 8, 8, offset + 8)).bytesRead !== 8) {
        throw new Error("Truncated extended MP4 box header.")
      }
      length = Number(header.readBigUInt64BE(8))
    } else if (length === 0) length = limit - offset
    if (!Number.isSafeInteger(length) || length < headerSize || length > limit - offset) {
      throw new Error("Invalid MP4 box length.")
    }
    yield { type, payload: offset + headerSize, end: offset + length }
    offset += length
  }
}

/** @param {string} path */
export async function verifyFastStart(path) {
  const file = await open(path)
  try {
    let moov = false
    let mdat = false
    for await (const { type } of boxes(file, 0, (await file.stat()).size)) {
      if (type === "moov") moov = true
      if (type === "mdat") {
        if (!moov) throw new Error("MP4 faststart requires moov before mdat.")
        mdat = true
      }
    }
    if (!moov || !mdat) throw new Error("MP4 is missing moov or mdat.")
  } finally {
    await file.close()
  }
}

/** @param {string} path */
export async function clearDefaultTrackLanguage(path) {
  const file = await open(path, "r+")
  try {
    // The muxer synthesizes ISO 639 "und" even after clearing stream metadata.
    // Replace that default with the unspecified language sentinel in the fixed-size media header.
    let region = { payload: 0, end: (await file.stat()).size }
    for (const type of ["moov", "trak", "mdia", "mdhd"]) {
      let found
      for await (const box of boxes(file, region.payload, region.end)) {
        if (box.type === type) {
          if (found) throw new Error("Multiple " + type + " boxes in single-stream export.")
          found = box
        }
      }
      if (!found) throw new Error("Missing " + type + " box in MP4 export.")
      region = found
    }
    const version = Buffer.alloc(1)
    if ((await file.read(version, 0, 1, region.payload)).bytesRead !== 1 || version[0] > 1) {
      throw new Error("Unsupported MP4 media header.")
    }
    const position = region.payload + (version[0] === 0 ? 20 : 32)
    const language = Buffer.alloc(2)
    if (position + 4 > region.end || (await file.read(language, 0, 2, position)).bytesRead !== 2) {
      throw new Error("Truncated MP4 media header.")
    }
    const code = language.readUInt16BE()
    if (code === 0x7fff) return
    if (code !== 0x55c4) throw new Error("Unexpected language metadata in the silent video export.")
    language.writeUInt16BE(0x7fff)
    if ((await file.write(language, 0, 2, position)).bytesWritten !== 2) throw new Error("Could not clear default MP4 language.")
  } finally {
    await file.close()
  }
}
