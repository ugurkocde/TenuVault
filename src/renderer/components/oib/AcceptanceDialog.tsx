import { useUiText } from "@desktop/lib/i18n"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { button, primary } from "./common"

export function AcceptanceDialog({ open, label, description, reason, onReason, busy, error, onCancel, onConfirm }: {
  open: boolean
  label: string
  description: string
  reason: string
  onReason: (value: string) => void
  busy: boolean
  error?: string
  onCancel: () => void
  onConfirm: () => void
}) {
  const ui = useUiText()
  return <Dialog open={open} onOpenChange={next => { if (!next && !busy) onCancel() }}>
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{label}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <form className="space-y-3" onSubmit={event => {
        event.preventDefault()
        if (!busy) onConfirm()
      }}>
        <label className="block text-sm">{ui("oib.reasonOptional")}
          <input className="mt-1 block w-full rounded border p-2" value={reason} maxLength={700} onChange={event => onReason(event.target.value)} />
        </label>
        {error && <p role="alert" className="text-sm text-red-800">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className={button} disabled={busy} onClick={onCancel}>{ui("common.cancel")}</button>
          <button type="submit" className={primary} disabled={busy}>{label}</button>
        </div>
      </form>
    </DialogContent>
  </Dialog>
}
