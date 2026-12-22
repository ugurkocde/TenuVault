import { useEffect, useId, useState } from "react"
import { Loader2 } from "lucide-react"
import { Button } from "~/components/ui/button"
import { Input } from "~/components/ui/input"
import type { ReaderCredentialChoice, ReaderCredentialKind, WindowsCertificate } from "../../shared/app-sign-in"
import { isGuid } from "../../shared/security"
import { type UiKey, uiKnown, uiLocale, uiSource, useUiText } from "../lib/i18n"
import { bridge } from "../lib/bridge"

const day = (iso: string) => new Date(iso).toLocaleDateString(uiLocale(), { year: "numeric", month: "short", day: "numeric" })

const OPTIONS: Array<{ kind: ReaderCredentialKind; title: UiKey; copy: UiKey }> = [
  { kind: "generated", title: uiSource("settings.certificateFromTenuvault"), copy: uiSource("settings.tenuvaultCreatesItAndKeeps") },
  { kind: "windowsStore", title: uiSource("settings.certificateFromThisPc"), copy: uiSource("settings.yourOwnCertificateFromThe") },
  { kind: "managedIdentity", title: uiSource("settings.managedIdentity"), copy: uiSource("settings.forAzureVirtualMachinesAnd") },
]

/**
 * How the Backup Reader proves itself. The Windows options are offered on Windows only, and a
 * renewal never offers a managed identity, because that is a different identity.
 */
export function ReaderCredentialPicker({ windows, renewal = false, disabled, busy, onChoose, onCancel }: {
  windows: boolean
  renewal?: boolean
  disabled: boolean
  busy: boolean
  onChoose: (choice: ReaderCredentialChoice) => void
  onCancel?: () => void
}) {
  const ui = useUiText()
  const id = useId()
  const [kind, setKind] = useState<ReaderCredentialKind>("generated")
  const [certificates, setCertificates] = useState<WindowsCertificate[] | null>(null)
  const [certificate, setCertificate] = useState("")
  const [identity, setIdentity] = useState("")
  const [error, setError] = useState("")

  useEffect(() => {
    if (kind !== "windowsStore" || certificates) return
    let current = true
    bridge.backupReader.windowsCertificates().then(
      (found) => { if (current) { setCertificates(found); setCertificate(found[0] ? `${found[0].store}|${found[0].thumbprintSha256}` : "") } },
      (failure: unknown) => { if (current) { setCertificates([]); setError(failure instanceof Error ? failure.message : String(failure)) } },
    )
    return () => { current = false }
  }, [kind, certificates])

  const selected = certificates?.find((entry) => `${entry.store}|${entry.thumbprintSha256}` === certificate)
  const ready = kind === "generated" || (kind === "windowsStore" ? !!selected : !identity || isGuid(identity))
  const choose = () => {
    if (kind === "generated") onChoose({ kind })
    else if (kind === "managedIdentity") onChoose({ kind, ...(identity ? { clientId: identity } : {}) })
    else if (selected) onChoose({ kind, store: selected.store, thumbprintSha256: selected.thumbprintSha256 })
  }

  return (
    <div className="space-y-3">
      {windows && (
        <fieldset className="space-y-2" disabled={disabled || busy}>
          <legend className="mb-2 font-medium">{renewal ? ui("settings.whichCertificateComesNext") : ui("settings.howShouldTheBackupReader")}</legend>
          {OPTIONS.filter((option) => !renewal || option.kind !== "managedIdentity").map((option) => (
            <label key={option.kind} className="flex cursor-pointer items-start gap-3 rounded-xl border border-border p-3 has-[:checked]:border-foreground has-[:checked]:bg-secondary/60">
              <input type="radio" name={`${id}-kind`} className="mt-0.5 h-4 w-4 shrink-0" checked={kind === option.kind} onChange={() => setKind(option.kind)} />
              <span><span className="block font-medium">{ui(option.title)}</span><span className="block text-xs text-gray-500">{ui(option.copy)}</span></span>
            </label>
          ))}
        </fieldset>
      )}
      {kind === "windowsStore" && (certificates === null
        ? <p role="status" className="flex items-center gap-2 text-xs"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> {ui("settings.readingCertificates")}</p>
        : certificates.length ? (
          <div className="space-y-1.5">
            <label htmlFor={`${id}-certificate`} className="text-xs font-medium text-gray-500">{ui("settings.certificate")}</label>
            <select id={`${id}-certificate`} className="h-10 w-full rounded-full border border-gray-300 bg-white px-4" value={certificate} disabled={disabled || busy} onChange={(event) => setCertificate(event.target.value)}>
              {certificates.map((entry) => (
                <option key={`${entry.store}|${entry.thumbprintSha256}`} value={`${entry.store}|${entry.thumbprintSha256}`}>
                  {[ui("settings.subjectUntilDate", { subject: entry.subject, date: day(entry.notAfter) }), entry.hardware && "TPM", entry.store === "LocalMachine" && ui("settings.thisComputer")].filter(Boolean).join(", ")}
                </option>
              ))}
            </select>
            {selected && <p className="break-words text-xs text-gray-500">{ui("settings.issuedByIssuerThumbprintThumbprint", { issuer: selected.issuer, thumbprint: selected.thumbprint })} {selected.hardware ? ui("settings.theKeyIsHeldBy") : ui("settings.keyProviderProvider", { provider: selected.provider || ui("common.unknownInline") })}</p>}
          </div>
        ) : !error && <p className="text-xs">{ui("settings.noUsableCertificateWasFound")}</p>)}
      {kind === "managedIdentity" && (
        <div className="space-y-1.5">
          <label htmlFor={`${id}-identity`} className="text-xs font-medium text-gray-500">{ui("settings.clientIdOfAUser")}</label>
          <Input id={`${id}-identity`} value={identity} disabled={disabled || busy} placeholder="00000000-0000-0000-0000-000000000000" onChange={(event) => setIdentity(event.target.value.trim())} />
          <p className="text-xs text-gray-500">{ui("settings.everyProgramWithAccessTo")}</p>
        </div>
      )}
      {error && <p role="alert" className="text-xs text-red-700">{uiKnown(error)}</p>}
      <div className="flex flex-wrap gap-2">
        <Button disabled={disabled || busy || !ready} onClick={choose}>
          {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}{renewal ? ui("settings.useThisCertificate") : ui("settings.setUpTheBackupReader")}
        </Button>
        {onCancel && <Button variant="ghost" disabled={busy} onClick={onCancel}>{ui("common.cancel")}</Button>}
      </div>
    </div>
  )
}
