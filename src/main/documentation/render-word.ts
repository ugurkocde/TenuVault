import { setImmediate } from "node:timers/promises"
import JSZip from "jszip"
import { withAbort } from "../with-abort"
import type { RgbColor } from "../../shared/pdf/kit"
import { typography, type Paragraph, type Report } from "./render-style"

const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const word = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const drawing = "http://schemas.openxmlformats.org/drawingml/2006"
const mime = "application/vnd.openxmlformats-officedocument.wordprocessingml"
const hex = (rgb: RgbColor) => Buffer.from(rgb).toString("hex").toUpperCase()

function relationships(body: string) {
  return `${xml}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${body}</Relationships>`
}

// User data is confined to w:t. All attributes, part names and relationships
// are constants or derived from validated colors and image dimensions.
function textRun(value: string) {
  const escaped = value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  return `<w:r><w:t xml:space="preserve">${escaped.replaceAll("\n", '</w:t><w:br/><w:t xml:space="preserve">')}</w:t></w:r>`
}

function logoParagraph(logo: NonNullable<Report["logo"]>) {
  const extent = `cx="${Math.round(logo.width * 36000)}" cy="${Math.round(logo.height * 36000)}"`
  return `<w:p><w:r><w:drawing><wp:inline xmlns:wp="${drawing}/wordprocessingDrawing">
    <wp:extent ${extent}/><wp:docPr id="1" name="Company logo"/>
    <a:graphic xmlns:a="${drawing}/main"><a:graphicData uri="${drawing}/picture">
      <pic:pic xmlns:pic="${drawing}/picture">
        <pic:nvPicPr><pic:cNvPr id="1" name="Logo"/><pic:cNvPicPr/></pic:nvPicPr>
        <pic:blipFill><a:blip r:embed="logo"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
        <pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext ${extent}/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
      </pic:pic>
    </a:graphicData></a:graphic>
  </wp:inline></w:drawing></w:r></w:p>`
}

function paragraphStyle(kind: Paragraph["kind"], theme: Report["theme"]) {
  const { size, font, color, gap, keep } = typography(kind, theme)
  const level = kind === "heading" ? 0 : kind === "item" ? 1 : undefined
  const name = level === undefined ? kind : `Heading ${level + 1}`
  const border = kind === "heading" ? `<w:pBdr><w:bottom w:val="single" w:sz="10" w:space="4" w:color="${hex(theme.accent)}"/></w:pBdr>` : ""
  const shade = kind === "warning" ? `<w:shd w:val="clear" w:fill="${hex(theme.accentWash)}"/>` : ""
  return `<w:style w:type="paragraph" w:styleId="${kind}">
    <w:name w:val="${name}"/><w:qFormat/>
    <w:pPr>${keep ? "<w:keepNext/>" : ""}${border}${shade}<w:wordWrap w:val="0"/>
      <w:spacing w:before="${Math.round(gap * 57)}" w:after="50" w:line="288" w:lineRule="auto"/>
      ${level === undefined ? "" : `<w:outlineLvl w:val="${level}"/>`}
    </w:pPr>
    <w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/>
      ${font === "bold" ? "<w:b/>" : font === "italic" ? "<w:i/>" : ""}
      <w:color w:val="${hex(color)}"/><w:sz w:val="${size * 2}"/>
    </w:rPr>
  </w:style>`
}

export async function renderWord({ paragraphs, theme, logo, signal }: Report): Promise<Buffer> {
  const zip = new JSZip()
  const body: string[] = []
  const styles = new Map<string, string>()
  if (logo) {
    zip.file(`word/media/logo.${logo.format}`, logo.bytes)
    body.push(logoParagraph(logo))
  }
  for (const [i, { kind, text }] of paragraphs.entries()) {
    if (i % 256 === 0) await setImmediate(undefined, { signal })
    if (!styles.has(kind)) styles.set(kind, paragraphStyle(kind, theme))
    body.push(`<w:p><w:pPr><w:pStyle w:val="${kind}"/></w:pPr>${textRun(text)}</w:p>`)
  }
  zip.file("[Content_Types].xml", `${xml}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Default Extension="xml" ContentType="application/xml"/>
    ${logo ? `<Default Extension="${logo.format}" ContentType="image/${logo.format}"/>` : ""}
    <Override PartName="/word/document.xml" ContentType="${mime}.document.main+xml"/>
    <Override PartName="/word/styles.xml" ContentType="${mime}.styles+xml"/>
  </Types>`)
  zip.file("_rels/.rels", relationships(`<Relationship Id="doc" Type="${rel}/officeDocument" Target="word/document.xml"/>`))
  zip.file("word/_rels/document.xml.rels", relationships(
    `<Relationship Id="styles" Type="${rel}/styles" Target="styles.xml"/>` +
    (logo ? `<Relationship Id="logo" Type="${rel}/image" Target="media/logo.${logo.format}"/>` : "")
  ))
  zip.file("word/styles.xml", `${xml}<w:styles xmlns:w="${word}">${Array.from(styles.values()).join("")}</w:styles>`)
  zip.file("word/document.xml", `${xml}<w:document xmlns:w="${word}" xmlns:r="${rel}"><w:body>${body.join("")}
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1000" w:bottom="1134" w:left="1000" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr>
  </w:body></w:document>`)
  const stream = zip.generateInternalStream({ type: "nodebuffer", compression: "DEFLATE", streamFiles: true })
  if (!signal) return stream.accumulate()
  // JSZip's generateAsync cannot be interrupted. Stop feeding its workers
  // when a large export is cancelled, including during compression.
  try { return await withAbort(() => stream.accumulate(), signal) }
  finally { if (signal.aborted) stream.pause() }
}
