import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { copyFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { findVideoTools } from "./lib/recorder.mjs"

const approvedHash = "1276d33a2058d9dad898e35f350e1ea8b92ba25db7f547ea2e53a9debbaa68f7"
const baseName = "azure-storage-setup-v2"
const fps = 30
const navy = "0x101927"
const blue = "0x9CCBFF"
const pale = "0xE0E9F8"
const white = "0xFFFFFF"
const fontPath = style => run("fc-match", ["--format=%{file}", `DejaVu Sans:style=${style}`], {
  stdio: ["ignore", "pipe", "inherit"], encoding: "utf8",
}).trim()
const font = fontPath("Book")
const fontBold = fontPath("Bold")

// Times are in source seconds and end before the named frame. Holds clone the final
// already-redacted frame. Text, chapters and stills share this same edit timeline.
const clip = (start, end, { hold = 0, filters = [], still } = {}) => ({ start, end, hold, filters, still })
const card = seconds => ({ hold: seconds, filters: [] })
const box = (x, y, w, h, color = white) => `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=${color}:t=fill`
const text = (value, x, y, size, { color = white, bold = false } = {}) => {
  // Single quotes here are FFmpeg filtergraph quoting. Timeline copy uses plain text.
  if (value.includes("'")) throw new Error("Timeline text must not contain straight apostrophes.")
  return `drawtext=fontfile='${bold ? fontBold : font}':text='${value.replaceAll(":", "\\:")}':expansion=none:x=${x}:y=${y}:fontsize=${size}:fontcolor=${color}`
}

// Source-coordinate masks use opaque fills. The picker scenes and unfiltered
// assignment results are cut, including their opening and closing animations.
const iam = [box(0, 40, 1540, 32)]
const deployment = [
  // Leave the completion status and Go to resource visible.
  box(54, 75, 629, 34), text("Storage deployment", 57, 82, 23, { color: "0x242424", bold: true }),
  box(317, 220, 520, 75), box(934, 218, 470, 74),
]
const membership = [...iam, box(429, 409, 248, 25, "0xEEF1F4")]
const review = [
  ...iam, box(170, 250, 1010, 34), text("This storage account", 178, 257, 14, { color: "0x242424" }),
  box(510, 338, 320, 28, "0xEEF1F4"),
]
const settings = [
  box(590, 328, 440, 32), // Availability message appears before and after the dialog.
  "crop=1344:388:282:0", "pad=1920:1080:96:272:" + navy,
]
const modal = [
  // Keep the dialog after it opens and before it closes. The opaque dialog
  // covers the availability message in this crop, which starts at its left edge.
  "crop=620:624:650:230", "scale=868:874:flags=lanczos", "pad=1920:1080:96:118:" + navy,
  box(96, 118, 868, 18, navy),
]

const scenes = [
  {
    chapter: "Azure storage setup",
    layout: "card", label: "TenuVault",
    title: "Back up to Azure Storage",
    copy: ["Create a storage account, grant access,", "and connect it to TenuVault."],
    parts: [card(4)],
  },
  {
    chapter: "Create a resource group and storage account",
    title: "Create a resource group",
    copy: ["Use a dedicated resource group", "in your backup subscription."],
    parts: [
      clip(16, 20.6, { hold: 1 }),
      clip(26.9, 28.3, { filters: [box(0, 372, 780, 110)] }),
    ],
  },
  {
    title: "Choose the account basics",
    copy: ["In Storage accounts, select Create.", "Choose Azure Blob Storage,", "Standard performance and LRS."],
    parts: [
      clip(36.7, 45.6),
      clip(45.6, 46.6, { hold: 2.1, still: ["basics.png", 0.6] }),
    ],
  },
  {
    chapter: "Configure and deploy storage",
    title: "Set the access tier",
    copy: ["Use the Hot tier and keep", "hierarchical namespace off."],
    parts: [clip(46.7, 51.3, { hold: 1.4 })],
  },
  {
    title: "Review networking",
    copy: ["If access is restricted by IP, allow", "the computers running TenuVault."],
    parts: [clip(51.5, 54.4, { hold: 5.1 })],
  },
  {
    title: "Enable soft delete",
    copy: ["Keep deleted blobs and containers", "recoverable for seven days."],
    parts: [clip(54.9, 62.4)],
  },
  {
    title: "Secure the storage account",
    copy: ["Require HTTPS and TLS 1.2.", "Turn off anonymous access", "and shared key access."],
    parts: [
      clip(62.5, 67.7, { still: ["security.png", 5] }),
      clip(67.7, 68.5, { hold: 2 }),
    ],
  },
  {
    title: "Review and deploy",
    copy: ["Review the settings and select Create."],
    parts: [clip(69, 74.4, { hold: 0.1 })],
  },
  {
    chapter: "Grant the admin group access",
    title: "After deployment",
    copy: ["Select Go to resource, then open", "Access Control (IAM)."],
    parts: [
      clip(104.9, 106.3, { hold: 2, filters: deployment }),
      clip(106.3, 106.9, { filters: deployment }),
    ],
  },
  {
    title: "Add a role assignment",
    copy: ["Under Access Control (IAM),", "select Add role assignment."],
    parts: [clip(109.6, 112.4, { filters: iam })],
  },
  {
    title: "Select the contributor role",
    copy: ["Choose Storage Blob Data Contributor.", "Open Members and select", "your admin group."],
    parts: [clip(114.6, 119.9, { filters: iam })],
  },
  {
    title: "Assign the contributor role",
    copy: ["Check the admin group and account", "scope, then select Review + assign."],
    parts: [
      clip(123.6, 124.3, { filters: membership }),
      clip(124.5, 127.2, { filters: review }),
    ],
  },
  {
    title: "Repeat for Reader",
    copy: ["Give the same admin group Reader", "on this storage account."],
    parts: [
      clip(134.2, 135.9, { filters: iam }),
      clip(141.8, 144.3, { filters: review }),
    ],
  },
  {
    title: "Verify both role assignments",
    copy: ["Both roles should show “This resource”", "for the admin group."],
    parts: [
      clip(149.9, 150.7, {
        hold: 6.5,
        filters: [
          ...iam, box(355, 485, 256, 20, "0xEEF1F4"), box(355, 565, 256, 20, "0xEEF1F4"),
        ],
      }),
    ],
  },
  {
    chapter: "Connect Azure storage in TenuVault",
    layout: "settings", title: "Open Change storage",
    copy: ["In TenuVault, open Settings → Sign-in → Change storage."],
    parts: [clip(159.1, 160.5, { hold: 3.6, filters: settings })],
  },
  {
    layout: "modal", title: "Choose your Azure account",
    copy: ["Select Your Azure storage account,", "then choose the account you created."],
    parts: [clip(160.8, 163.4, { hold: 3.4, filters: modal })],
  },
  {
    layout: "modal", title: "Run Check access",
    copy: ["Select Check access and wait for confirmation.", "This demo uses a simulated access result."],
    parts: [clip(163.4, 166.7, { hold: 2.7, filters: modal, still: ["app-access-confirmed.png", 4.1] })],
  },
  {
    layout: "modal", title: "Save the storage selection",
    copy: ["Once access is confirmed in your", "environment, select Save."],
    parts: [
      clip(166.7, 167.5, { hold: 4, filters: modal }),
      // Include the click ring, then cut before the dialog exposes the background.
      clip(167.5, 5031 / fps, { filters: modal }),
    ],
  },
  {
    layout: "settings", title: "Confirm where new backups go",
    copy: ["New backups use the selected location. Existing backups stay where they are."],
    parts: [clip(168, 169, { hold: 4, filters: settings })],
  },
  {
    chapter: "Run your first backup",
    layout: "card", label: "TenuVault   /   Next step",
    title: "Run your first backup",
    copy: [
      "Check access in your own environment, save, then run a backup.",
      "TenuVault creates intune-backups and audit-logs as needed.",
    ],
    parts: [card(8)],
  },
]

function sceneFilters({ title, copy, layout, label }) {
  if (layout === "card") {
    return [
      box(144, 311, 100, 5, blue),
      text(label, 144, 354, 36, { bold: true, color: blue }),
      text(title, 144, 442, 78, { bold: true }),
      ...copy.map((line, index) => text(line, 148, 580 + index * 54, 38, { color: pale })),
    ]
  }
  if (layout === "modal" || layout === "settings") {
    const x = layout === "modal" ? 1018 : 96
    const y = layout === "modal" ? 452 : 729
    return [
      box(96, 48, 550, 52, "0x234571"),
      text("Desktop demo · Simulated access", 112, 62, 27, { bold: true }),
      box(x, y - 28, 72, 4, blue),
      text(title, x, y, 46, { bold: true }),
      ...copy.map((line, index) => text(line, x, y + 77 + index * 45, 31, { color: pale })),
    ]
  }
  return [
    box(1696, 0, 224, 40, "0x0078D4"),
    box(1510, 40, 410, 155), // Portal notifications and their shadows.
    box(0, 1065, 590, 15), // Portal status text and hover URLs.
    box(1370, 833, 550, 247, navy),
    box(1370, 833, 550, 4, blue),
    text("Azure Portal", 1404, 858, 22, { color: blue, bold: true }),
    text(title, 1404, 897, 29, { bold: true }),
    ...copy.map((line, index) => text(line, 1404, 949 + index * 34, 23, { color: pale })),
  ]
}

function timestamp(frame, separator = ".") {
  const ms = Math.round(frame * 1000 / fps)
  const fields = [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60]
  return fields.map(field => String(field).padStart(2, "0")).join(":") + separator + String(ms % 1000).padStart(3, "0")
}

function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { stdio: "inherit", ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${basename(cmd)} exited with ${result.status ?? result.signal}.`)
  return result.stdout
}

async function render(source, output, screenshots) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(source)) hash.update(chunk)
  if (hash.digest("hex") !== approvedHash) throw new Error("This edit requires the approved v1 recording. The input SHA-256 differs.")

  const { ffmpeg, ffprobe } = await findVideoTools()
  const staging = await mkdtemp(join(output, ".tenuvault-video-v2-"))
  try {
    const inputArgs = []
    const filters = []
    const cues = []
    const chapters = []
    const stills = [["poster.png", fps]]
    let frame = 0
    let input = 0
    let partCount = 0

    for (const scene of scenes) {
      const start = frame
      if (scene.chapter) chapters.push([start, scene.chapter])
      for (const part of scene.parts) {
        const partFilters = []
        const hold = Math.round(part.hold * fps)
        let sourceFrames = 0
        if (part.start === undefined) {
          partFilters.push(`color=c=${navy}:s=1920x1080:r=${fps}`, `trim=end_frame=${hold}`)
        } else {
          // Seek to the preceding exact whole second, then trim by decoded frame.
          // Input seeks stay clear of rounded fractional-frame timestamps.
          const seek = Math.floor(part.start)
          const firstFrame = Math.round(part.start * fps) - seek * fps
          sourceFrames = Math.round(part.end * fps) - seek * fps - firstFrame
          inputArgs.push("-threads", "1", "-ss", String(seek), "-i", source)
          partFilters.push(`[${input++}:v]trim=start_frame=${firstFrame}:end_frame=${firstFrame + sourceFrames}`)
          partFilters.push("setpts=PTS-STARTPTS", ...part.filters)
          if (hold) partFilters.push(`tpad=stop=${hold}:stop_mode=clone`)
          if (part.still) {
            const [name, offset] = part.still
            stills.push([name, frame + Math.round(offset * fps)])
          }
        }
        partFilters.push(...sceneFilters(scene), "setsar=1", "format=yuv420p")
        filters.push(partFilters.join(",") + `[part${partCount++}]`)
        frame += sourceFrames + hold
      }
      cues.push({ start, end: frame, lines: [scene.title, ...scene.copy] })
    }

    const names = Array.from({ length: partCount }, (_, index) => `[part${index}]`).join("")
    filters.push(`${names}concat=n=${partCount}:v=1:a=0,setpts=N/(${fps}*TB)[video]`)
    const video = join(staging, baseName + ".mp4")
    run(ffmpeg, [
      "-hide_banner", "-loglevel", "error", ...inputArgs,
      "-filter_complex_threads", "2", "-filter_complex", filters.join(";\n"), "-map", "[video]",
      "-map_metadata", "-1", "-map_chapters", "-1", "-an", "-r", String(fps), "-c:v", "libx264",
      "-threads", "4", "-preset", "medium", "-crf", "16", "-g", "60", "-sc_threshold", "0",
      "-pix_fmt", "yuv420p", "-movflags", "+faststart", video,
    ])

    const info = JSON.parse(run(ffprobe, [
      "-v", "error", "-show_entries", "stream=codec_name,width,height,pix_fmt,r_frame_rate,nb_frames",
      "-of", "json", video,
    ], { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" }))
    const [stream] = info.streams
    if (info.streams.length !== 1 || stream.codec_name !== "h264" || stream.width !== 1920
      || stream.height !== 1080 || stream.pix_fmt !== "yuv420p" || stream.r_frame_rate !== "30/1"
      || Number(stream.nb_frames) !== frame) throw new Error("Rendered video does not match the edit timeline.")

    const subtitle = (cue, separator) => [
      `${timestamp(cue.start, separator)} --> ${timestamp(cue.end, separator)}`, ...cue.lines,
    ].join("\n")
    const chapterTime = start => timestamp(start).slice(3).replace(/\.000$/, "")
    const docs = {
      ".vtt": "WEBVTT\n\n" + cues.map(cue => subtitle(cue, ".")).join("\n\n") + "\n",
      ".srt": cues.map((cue, index) => `${index + 1}\n${subtitle(cue, ",")}`).join("\n\n") + "\n",
      "-chapters.txt": chapters.map(([start, title]) => `${chapterTime(start)} ${title}`).join("\n") + "\n",
      "-transcript.md": "# Back up to Azure Storage with TenuVault\n\n"
        + "Silent walkthrough. The desktop portion uses a simulated access result.\n\n"
        + cues.map(({ start, lines: [title, ...copy] }) => `## ${chapterTime(start)} ${title}\n\n${copy.join(" ")}`).join("\n\n") + "\n",
    }
    for (const [suffix, content] of Object.entries(docs)) {
      await writeFile(join(staging, baseName + suffix), content)
    }
    for (const [name, position] of stills) {
      // Use the output frame number directly, including any reading holds.
      const seek = Math.floor(position / (2 * fps)) * 2
      run(ffmpeg, [
        "-v", "error", "-ss", String(seek), "-i", video,
        "-vf", `select=eq(n\\,${position - seek * fps})`, "-frames:v", "1", join(staging, name),
      ])
    }
    for (const suffix of [".mp4", ...Object.keys(docs)]) {
      await rename(join(staging, baseName + suffix), join(output, baseName + suffix))
    }
    await rename(join(staging, "poster.png"), join(output, baseName + "-poster.png"))
    for (const [name] of stills.slice(1)) await copyFile(join(staging, name), join(screenshots, name))
    console.log(`Rendered ${frame} frames (${frame / fps} seconds) to ${output}`)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

const [source = join(homedir(), "tenuvault-videos", "azure-storage-setup-v1.mp4")] = process.argv.slice(2)
const sourcePath = resolve(source)
await render(sourcePath, resolve(sourcePath, ".."), fileURLToPath(new URL("./screenshots/", import.meta.url)))
