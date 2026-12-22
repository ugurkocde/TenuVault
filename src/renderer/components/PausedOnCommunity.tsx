import { UiText, useUiText } from "@desktop/lib/i18n"
import { Link } from "react-router-dom"

export function PausedOnCommunity() {
  const ui = useUiText()
  return <div role="status" className="rounded-2xl bg-amber-50 px-5 py-4 text-sm text-amber-900"><p className="font-medium">{ui("pausedOnCommunity.pausedOnCommunity")}</p><p><UiText id="pausedOnCommunity.yourSavedConfigurationIsKept" components={{ a: <Link className="underline" to="/license" /> }} /></p></div>
}
