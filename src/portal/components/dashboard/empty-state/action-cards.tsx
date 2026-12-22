"use client"

import { useUiText } from "@desktop/lib/i18n"
import { Building2 } from "lucide-react"
import { Button } from "~/components/ui/button"

interface ActionCardsProps {
  onStartSetup: () => void
}

export function ActionCards({ onStartSetup }: ActionCardsProps) {
  const ui = useUiText()
  return <div className="mx-auto max-w-2xl rounded-xl border border-gray-200 bg-white p-6">
    <Building2 className="mb-4 h-8 w-8 text-blue-600" />
    <h2 className="text-2xl font-semibold text-gray-900">{ui("dashboard.protectYourTenantConfiguration")}</h2>
    <p className="mt-3 text-gray-600">{ui("dashboard.connectATenantToBack")}</p>
    <div className="mt-6 flex flex-wrap gap-3">
      <Button onClick={onStartSetup}>{ui("common.setUpTenuvault")}</Button>
    </div>
  </div>
}
