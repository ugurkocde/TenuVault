import JSZip from "jszip"

export function gitRefs(main: string, extra: Record<string, string> = {}) {
  const packet = (line: string) => (Buffer.byteLength(line) + 4).toString(16).padStart(4, "0") + line
  const refs = Object.entries({ "heads/main": main, ...extra }).map(([name, sha]) => packet(`${sha} refs/${name}\n`))
  return new Response(packet("# service=git-upload-pack\n") + "0000" + packet(`${main} HEAD\0multi_ack\n`) + refs.join("") + "0000")
}

export async function gitArchive(commit: string, files: Record<string, unknown>) {
  const zip = new JSZip()
  for (const [path, content] of Object.entries(files)) {
    zip.file(`OpenIntuneBaseline-${commit}/${path}`, typeof content === "string" ? content : JSON.stringify(content))
  }
  return new Response(await zip.generateAsync({ type: "arraybuffer", compression: "DEFLATE" }))
}
