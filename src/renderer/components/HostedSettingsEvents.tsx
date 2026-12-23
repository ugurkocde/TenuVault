import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { useEffect } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { getAppearance, setAppearance } from "../lib/appearance"
import { bridge } from "../lib/bridge"
import { toast } from "../lib/toast"

export function HostedSettingsEvents() {
  const ui = useUiText()
  const queryClient = useQueryClient()
  useEffect(() => {
    const api = bridge.hostedSettings
    if (!api) return
    const unsubscribe = api.onApplied(({ reason, result, tenantId }) => {
      if (result.appearance) setAppearance(result.appearance, false)
      if (result.items.some(({ id }) => id.includes(":service:"))) {
        void queryClient.invalidateQueries({ queryKey: ["services-status", tenantId] })
      }
      if (result.items.some(({ id }) => id.includes(":notification-"))) {
        void queryClient.invalidateQueries({ queryKey: ["notifications-status", tenantId] })
        void queryClient.invalidateQueries({ queryKey: ["notifications-card-layout", tenantId] })
      }
      if (reason === "conflict") toast(ui("settings.anotherAdminChangedTheShared"), "info")
      const skipped = result.items.find(item => item.outcome === "skipped" && item.id.endsWith(":schedule"))
      if (skipped?.message) toast(ui("settings.personalScheduleSkippedMessage", { message: uiKnown(skipped.message) }), "info")
      else if (reason === "sign-in") toast(ui("settings.appliedSharedSettingsFromYour"), "success")
    })
    void api.ready(getAppearance()).catch((error: unknown) => console.warn("[hosted-settings]", error))
    return unsubscribe
  }, [queryClient])
  return null
}
