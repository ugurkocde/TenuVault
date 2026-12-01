import { useId, useRef, type ReactNode } from "react"
import { Upload } from "lucide-react"
import { Button } from "~/components/ui/button"
import { Input } from "~/components/ui/input"
import { SYSLOG_FACILITIES, SYSLOG_FORMAT_LABELS, SYSLOG_FORMATS, type SyslogFormat } from "../../../shared/notifications/syslog"
import type { PublicChannel } from "./api"
import type { SyslogField, SyslogForm } from "./syslog-form"

const selectClass = "mt-1 h-10 w-full rounded-full border border-gray-200 bg-white px-4 text-sm dark:bg-input/30"
const invalidClass = "border-red-500 focus-visible:ring-red-500"

export const SYSLOG_CHANNEL_NOTE =
  "Syslog over TLS sends only while TenuVault runs on this computer, and only to a collector this computer can reach (on the network or through VPN). The Azure watcher does not send to it, so alerts that go only here stop while this computer is off."

/** One labelled field with its error right under it, tied together for screen readers. */
function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string; children: (props: { id: string; "aria-invalid": boolean; "aria-describedby"?: string }) => ReactNode }) {
  const id = useId()
  const describedBy = [error ? `${id}-error` : null, hint ? `${id}-hint` : null].filter(Boolean).join(" ") || undefined
  return (
    <div className="block text-sm text-gray-700">
      <label htmlFor={id}>{label}</label>
      {children({ id, "aria-invalid": Boolean(error), "aria-describedby": describedBy })}
      {error && <span id={`${id}-error`} className="mt-1 block text-xs text-red-700" role="alert">{error}</span>}
      {hint && <span id={`${id}-hint`} className="mt-1 block text-xs text-gray-500">{hint}</span>}
    </div>
  )
}

/**
 * The collector part of the channel dialog. Turning on the private address permission asks for
 * a confirmation first, unless the stored channel already had it.
 */
export function SyslogChannelFields({ form, channel, confirmPrivate }: { form: SyslogForm; channel?: PublicChannel; confirmPrivate: () => Promise<boolean> }) {
  const { state, issues, update } = form
  const fileInput = useRef<HTMLInputElement>(null)
  const privateErrorId = useId()
  const stored = channel?.syslog?.caCertificates ?? []
  const error = (field: SyslogField) => issues[field]
  const loadFile = async (file: File | undefined) => {
    if (!file) return
    if (file.size > 64_000) {
      form.fail(new Error("That file is too large to be a CA certificate. Pick the CA certificate in PEM form."))
      return
    }
    update({ caPem: await file.text(), clearCa: false })
  }
  return (
    <div className="space-y-3">
      <p className="rounded-2xl bg-gray-50 p-4 text-sm text-gray-700 dark:bg-gray-900">{SYSLOG_CHANNEL_NOTE}</p>
      <div className="grid gap-3 sm:grid-cols-[1fr_8rem]">
        <Field label="Collector host name or IP address" error={error("host")} hint="The name must match the collector's TLS certificate.">
          {(props) => <Input {...props} className={`mt-1 ${props["aria-invalid"] ? invalidClass : ""}`} maxLength={253} autoComplete="off" spellCheck={false} placeholder="siem-collector.contoso.com" value={state.host} onChange={(event) => update({ host: event.target.value })} />}
        </Field>
        <Field label="Port" error={error("port")}>
          {(props) => <Input {...props} className={`mt-1 ${props["aria-invalid"] ? invalidClass : ""}`} inputMode="numeric" maxLength={5} value={state.port} onChange={(event) => update({ port: event.target.value })} />}
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Format">
          {(props) => (
            <select {...props} className={selectClass} value={state.format} onChange={(event) => update({ format: event.target.value as SyslogFormat })}>
              {SYSLOG_FORMATS.map((format) => <option key={format} value={format}>{SYSLOG_FORMAT_LABELS[format]}</option>)}
            </select>
          )}
        </Field>
        <Field label="Facility" hint="Severity follows the event: info 6, warning 4, critical 2.">
          {(props) => (
            <select {...props} className={selectClass} value={state.facility} onChange={(event) => update({ facility: Number(event.target.value) })}>
              {SYSLOG_FACILITIES.map((facility) => <option key={facility.code} value={facility.code}>{facility.name} ({facility.code})</option>)}
            </select>
          )}
        </Field>
      </div>
      <Field label="App name" error={error("appName")} hint="The APP-NAME of each message. Most collectors filter on it.">
        {(props) => <Input {...props} className={`mt-1 ${props["aria-invalid"] ? invalidClass : ""}`} maxLength={48} spellCheck={false} value={state.appName} onChange={(event) => update({ appName: event.target.value })} />}
      </Field>
      <Field label={stored.length ? "Replace the CA certificate (optional)" : "CA certificate (optional)"} error={error("caPem")} hint="Needed when the collector's certificate comes from your own CA. Paste the PEM, or load the .pem or .crt file. It is public, not a secret; never paste a private key.">
        {(props) => (
          <>
            <textarea {...props} rows={4} spellCheck={false} className={`mt-1 w-full resize-y rounded-2xl border bg-white px-3 py-2 font-mono text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring dark:bg-input/30 ${props["aria-invalid"] ? "border-red-500" : "border-gray-200 dark:border-gray-700"}`} placeholder="-----BEGIN CERTIFICATE-----" value={state.caPem} onChange={(event) => update({ caPem: event.target.value, clearCa: false })} />
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => fileInput.current?.click()}><Upload className="h-4 w-4" aria-hidden="true" />Load from file</Button>
              <input ref={fileInput} type="file" className="hidden" accept=".pem,.crt,.cer,.txt" aria-hidden="true" tabIndex={-1} onChange={(event) => { void loadFile(event.target.files?.[0]); event.target.value = "" }} />
            </div>
          </>
        )}
      </Field>
      {stored.length > 0 && (
        <div className="space-y-1 text-sm text-gray-700">
          <p className="font-medium">Trusted CA certificates on this channel</p>
          <ul className="space-y-0.5 text-xs text-gray-600">
            {stored.map((certificate) => <li key={certificate.fingerprint}>{certificate.subject}, valid until {new Date(certificate.notAfter).toLocaleDateString()}</li>)}
          </ul>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" className="size-4 accent-coral-600" checked={state.clearCa} disabled={Boolean(state.caPem.trim())} onChange={(event) => update({ clearCa: event.target.checked })} />
            Remove them and trust only this computer's certificate store
          </label>
        </div>
      )}
      <div>
        <label className="flex items-start gap-2 text-sm text-gray-700">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-coral-600"
            checked={state.allowPrivate}
            aria-invalid={Boolean(error("allowPrivate"))}
            aria-describedby={error("allowPrivate") ? privateErrorId : undefined}
            onChange={async (event) => {
              const next = event.target.checked
              if (next && !channel?.syslog?.allowPrivate && !(await confirmPrivate())) return
              update({ allowPrivate: next })
            }}
          />
          <span>
            Allow a private network address
            <span className="block text-xs text-gray-500">Collectors usually sit inside your network. Turn this on when the host is, or resolves to, a private, loopback or internal address. Link-local and cloud metadata addresses stay blocked.</span>
          </span>
        </label>
        {error("allowPrivate") && <p id={privateErrorId} className="mt-1 text-xs text-red-700" role="alert">{error("allowPrivate")}</p>}
      </div>
      <p className="text-xs text-gray-500">TLS 1.2 or later, with the certificate and host name always checked. No plain TCP or UDP. Delivered means the TLS write completed: syslog has no receipt, so check the collector to see that events arrive.</p>
    </div>
  )
}

/** The explanation shown the first time the private address permission is turned on. */
export const PRIVATE_ADDRESS_CONFIRMATION = {
  title: "Send to a private network address?",
  description: "TenuVault refuses private and internal addresses for webhooks, so an alert cannot be pointed at a machine inside your network by mistake. A syslog collector normally is such a machine. Turn this on only for your own collector. Events still go only to this host, over TLS with its certificate checked.",
  confirmLabel: "Allow private address",
}
