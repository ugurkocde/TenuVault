import { useEffect, useId, useState } from "react"
import { Loader2 } from "lucide-react"
import { Button } from "~/components/ui/button"
import { Input } from "~/components/ui/input"
import type { ReaderCredentialChoice, ReaderCredentialKind, WindowsCertificate } from "../../shared/app-sign-in"
import { isGuid } from "../../shared/security"
import { bridge } from "../lib/bridge"

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })

const OPTIONS: Array<{ kind: ReaderCredentialKind; title: string; copy: string }> = [
  { kind: "generated", title: "Certificate from TenuVault", copy: "TenuVault creates it and keeps its key encrypted on this computer. Works everywhere." },
  { kind: "windowsStore", title: "Certificate from this PC", copy: "Your own certificate from the Windows certificate store. Its key stays in Windows or the TPM." },
  { kind: "managedIdentity", title: "Managed identity", copy: "For Azure virtual machines and Azure Arc servers. No certificate to renew." },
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
          <legend className="mb-2 font-medium">{renewal ? "Which certificate comes next?" : "How should the Backup Reader prove itself?"}</legend>
          {OPTIONS.filter((option) => !renewal || option.kind !== "managedIdentity").map((option) => (
            <label key={option.kind} className="flex cursor-pointer items-start gap-3 rounded-xl border border-gray-200 p-3 has-[:checked]:border-blue-600">
              <input type="radio" name={`${id}-kind`} className="mt-0.5 h-4 w-4" checked={kind === option.kind} onChange={() => setKind(option.kind)} />
              <span><span className="block font-medium">{option.title}</span><span className="block text-xs text-gray-500">{option.copy}</span></span>
            </label>
          ))}
        </fieldset>
      )}
      {kind === "windowsStore" && (certificates === null
        ? <p role="status" className="flex items-center gap-2 text-xs"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Reading certificates...</p>
        : certificates.length ? (
          <div className="space-y-1.5">
            <label htmlFor={`${id}-certificate`} className="text-xs font-medium text-gray-500">Certificate</label>
            <select id={`${id}-certificate`} className="h-10 w-full rounded-full border border-gray-300 bg-white px-4" value={certificate} disabled={disabled || busy} onChange={(event) => setCertificate(event.target.value)}>
              {certificates.map((entry) => (
                <option key={`${entry.store}|${entry.thumbprintSha256}`} value={`${entry.store}|${entry.thumbprintSha256}`}>
                  {entry.subject}, until {day(entry.notAfter)}{entry.hardware ? ", TPM" : ""}{entry.store === "LocalMachine" ? ", this computer" : ""}
                </option>
              ))}
            </select>
            {selected && <p className="break-all text-xs text-gray-500">Issued by {selected.issuer}. Thumbprint {selected.thumbprint}. {selected.hardware ? "The key is held by the TPM." : `Key provider: ${selected.provider || "unknown"}.`}</p>}
          </div>
        ) : !error && <p className="text-xs">No usable certificate was found. It needs an RSA key of at least 2048 bits that this Windows account may use.</p>)}
      {kind === "managedIdentity" && (
        <div className="space-y-1.5">
          <label htmlFor={`${id}-identity`} className="text-xs font-medium text-gray-500">Client ID of a user-assigned identity (leave empty for the computer&apos;s own)</label>
          <Input id={`${id}-identity`} value={identity} disabled={disabled || busy} placeholder="00000000-0000-0000-0000-000000000000" onChange={(event) => setIdentity(event.target.value.trim())} />
          <p className="text-xs text-gray-500">Every program with access to this computer&apos;s identity gets the same read permissions.</p>
        </div>
      )}
      {error && <p role="alert" className="text-xs text-red-700">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button disabled={disabled || busy || !ready} onClick={choose}>
          {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}{renewal ? "Use this certificate" : "Set up the Backup Reader"}
        </Button>
        {onCancel && <Button variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>}
      </div>
    </div>
  )
}
