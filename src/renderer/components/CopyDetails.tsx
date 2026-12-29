import { uiLocale, useUiText } from "@desktop/lib/i18n"
import { sizeText } from "../lib/duration"
import type { CopyStatus } from "../../shared/managed-backup"

export function CopyDetails({ state }: { state: CopyStatus }) {
  const ui = useUiText()
  const { lastUploaded, sizeBytes, segmentCount, keyFingerprint, progress, location } = state
  const json = location?.kind === "s3" && location.format === "json"
  return <>
    {location && <p className="font-medium">{json ? ui("settings.jsonFormat") : ui("settings.encryptedFormat")}</p>}
    {lastUploaded != null && <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
      <span>{ui("settings.uploadedAt", { date: new Date(lastUploaded).toLocaleString(uiLocale()) })}</span>
      {sizeBytes != null && <span>{sizeText(sizeBytes)}</span>}
      {segmentCount != null && <span>{ui("settings.copySegments", { segments: segmentCount })}</span>}
      {keyFingerprint && <span>{ui("settings.copyKeyFingerprint", { fingerprint: keyFingerprint })}</span>}
    </div>}
    {progress && <label className="block">
      {ui("settings.uploadSpeed", { sent: sizeText(progress.sentBytes), speed: sizeText(progress.bytesPerSecond) })}
      <progress className="block w-full" max={progress.totalBytes || undefined} value={progress.totalBytes ? progress.sentBytes : undefined} />
    </label>}
  </>
}
