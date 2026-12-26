import { useState } from "react"
import { useUiText } from "@desktop/lib/i18n"
import type { CisWork } from "../../../shared/frameworks/cis-work"

export function FindingWork({ saved, save, busy }: { saved?: CisWork; save?: (value: CisWork) => void; busy: boolean }) {
  const ui = useUiText()
  const [value, set] = useState(saved ?? { owner: "", due: "", note: "" })
  if (!save && !saved) return null
  return <details className="my-3 text-sm">
    <summary className="cursor-pointer break-words font-medium">{[ui("frameworks.hubWork"), saved?.owner, saved?.due].filter(Boolean).join(" · ")}</summary>
    <fieldset disabled={busy || !save} className="mt-2 grid gap-2 sm:grid-cols-2">
      <label>{ui("common.owner")}<input className="block w-full" value={value.owner} maxLength={200} onChange={e => set({ ...value, owner: e.target.value })} /></label>
      <label>{ui("frameworks.hubDue")}<input className="block w-full" type="date" value={value.due} onChange={e => set({ ...value, due: e.target.value })} /></label>
      <label className="sm:col-span-2">{ui("frameworks.hubNote")}<textarea className="block w-full" maxLength={2000} value={value.note} onChange={e => set({ ...value, note: e.target.value })} /></label>
      {save && <button className="justify-self-start rounded-full border px-3 py-1" type="button" onClick={() => save(value)}>{ui("common.save")}</button>}
    </fieldset>
  </details>
}
