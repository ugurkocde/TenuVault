import { useState } from "react"
import { Button } from "~/components/ui/button"
import type { ManagedChannel, ChannelStatus } from "../../shared/managed-access"
import { toast } from "../lib/toast"
import { bridge } from "../lib/bridge"
import { uiKnown, useUiText } from "../lib/i18n"

export function ServiceChannels({ tenant, channels, licensed, onSaved }: { tenant: string; channels: ChannelStatus[]; licensed: boolean; onSaved: (channels: ChannelStatus[]) => void }) {
  const ui = useUiText()
  const [rows, setRows] = useState<{ id: string; kind: ManagedChannel["kind"]; signed: boolean }[]>([])
  const [clear, setClear] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const add = () => setRows([...rows, { id: crypto.randomUUID(), kind: "webhook", signed: false }])
  const field = "block w-full rounded-lg border bg-background p-2"
  return <form onSubmit={async event => {
    event.preventDefault()
    if (!rows.length && !clear) return
    const data = new FormData(event.currentTarget)
    const inputs = rows.map(({ id, kind, signed }) => ({
      kind, url: String(data.get(id)), signRequests: signed,
      headerName: String(data.get(id + "-name") ?? "") || undefined,
      headerValue: String(data.get(id + "-value") ?? "") || undefined,
    }))
    setError(""); setBusy(true)
    try {
      onSaved((await bridge.backups.saveChannels(tenant, inputs)).channels ?? [])
      setRows([]); setClear(false)
      toast(ui("roles.channelsUpdated"), "success")
    }
    catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }}>
    {error && <p role="alert">{uiKnown(error)}</p>}
    <fieldset disabled={busy || !licensed} className="min-w-0 space-y-3">
      {channels.map((channel, i) => <p key={i} className="break-all">{channel.kind === "teams" ? ui("notifications.teams") : ui("notifications.webhook")} · {channel.host} · {channel.hasSecret ? ui("roles.set") : ui("roles.unset")}{channel.signed && " · " + ui("roles.sign")}</p>)}
      {rows.map(row => <div key={row.id} className="grid gap-3 rounded-xl border p-3 md:grid-cols-2">
        <select className={field} aria-label={ui("common.notifications")} value={row.kind} onChange={e =>
          setRows(rows.map(item => item === row ? { ...item, kind: e.target.value as ManagedChannel["kind"], signed: false } : item))}>
          <option value="webhook">{ui("notifications.webhook")}</option><option value="teams">{ui("notifications.teams")}</option>
        </select>
        <label>{ui("roles.address")}<input type="password" autoComplete="new-password" required className={field} name={row.id} /></label>
        {row.kind === "webhook" && <>
          {!row.signed && <label>{ui("roles.header")}<input className={field} name={row.id + "-name"} /></label>}
          <label>{ui("roles.secret")}<input type="password" autoComplete="new-password" className={field} name={row.id + "-value"} required={row.signed} /></label>
          <label><input type="checkbox" checked={row.signed} onChange={() => setRows(rows.map(item => item === row ? { ...item, signed: !item.signed } : item))} /> {ui("roles.sign")}</label>
        </>}
        <Button type="button" variant="outline" size="sm" onClick={() => setRows(rows.filter(item => item !== row))}>{ui("common.remove")}</Button>
      </div>)}
      <div className="flex flex-wrap gap-2">
        {!clear && <Button type="button" variant="outline" size="sm" disabled={rows.length >= 10} onClick={add}>{ui("notifications.addChannel")}</Button>}
        {!!rows.length && <Button type="submit" size="sm">{ui("roles.replace")}</Button>}
        {!rows.length && !!channels.length && !clear && <Button type="button" size="sm" variant="outline" onClick={() => setClear(true)}>{ui("roles.clear")}</Button>}
        {clear && <Button type="submit" size="sm">{ui("confirmDialog.confirm")} · {ui("roles.clear")}</Button>}
        {(clear || !!rows.length) && <Button type="button" size="sm" variant="outline" onClick={() => { setClear(false); setRows([]) }}>{ui("common.cancel")}</Button>}
      </div>
    </fieldset>
  </form>
}
