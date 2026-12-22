"use client"

import { useUiText } from "@desktop/lib/i18n"
import { useState } from "react"
import { 
  CheckCircle2, 
  XCircle, 
  Loader2,
  RefreshCw,
  FileDown,
  Database,
  Upload,
  GitBranch,
  AlertCircle
} from "lucide-react"
import { Button } from "~/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "~/components/ui/dialog"
import { cn } from "~/lib/utils"
import { LinkedMessage } from "~/components/linked-message"

import { adminCenterLink } from "../../../shared/intune/admin-links"

interface RevertProgressModalProps {
  isOpen: boolean
  onClose: () => void
  action: "revert" | "restore"
  policyName: string
  currentStep?: number
  error?: string | null
  isComplete?: boolean
  isSuccess?: boolean
  onComplete?: (success: boolean) => void
  newPolicyId?: string
  folder?: string
}

interface ProgressStep {
  id: string
  label: string
  status: "pending" | "active" | "completed" | "error"
  icon: React.ReactNode
}

export function RevertProgressModal({
  isOpen,
  onClose,
  action,
  policyName,
  currentStep = 0,
  error = null,
  isComplete = false,
  isSuccess = false,
  onComplete,
  newPolicyId,
  folder
}: RevertProgressModalProps) {
  const ui = useUiText()
  const adminLink = isSuccess && folder && newPolicyId ? adminCenterLink(folder, newPolicyId, { displayName: policyName }) : undefined

  const steps: ProgressStep[] = [
    {
      id: "fetch",
      label: ui("drift.fetchingPolicyFromBackup"),
      status: "pending",
      icon: <FileDown className="h-5 w-5" />
    },
    {
      id: "prepare",
      label: ui("drift.preparingPolicyData"),
      status: "pending",
      icon: <Database className="h-5 w-5" />
    },
    {
      id: "apply",
      label: action === "revert" ? ui("drift.applyingChangesToTheTenant") : ui("drift.creatingAPolicyInThe"),
      status: "pending",
      icon: <Upload className="h-5 w-5" />
    },
    {
      id: "metadata",
      label: ui("drift.updatingMetadata"),
      status: "pending",
      icon: <GitBranch className="h-5 w-5" />
    },
    {
      id: "refresh",
      label: ui("drift.refreshingDriftDetection"),
      status: "pending",
      icon: <RefreshCw className="h-5 w-5" />
    }
  ]

  // Update step statuses based on current progress
  const getSteps = () => {
    return steps.map((step, index) => {
      if (error && index === currentStep) {
        return { ...step, status: "error" as const }
      }
      if (index < currentStep) {
        return { ...step, status: "completed" as const }
      }
      if (index === currentStep && !isComplete) {
        return { ...step, status: "active" as const }
      }
      return step
    })
  }

  const displaySteps = getSteps()

  const getStepIcon = (step: ProgressStep) => {
    switch (step.status) {
      case "completed":
        return <CheckCircle2 className="h-5 w-5 text-green-600" />
      case "active":
        return <Loader2 className="h-5 w-5 text-blue-600 animate-spin" />
      case "error":
        return <XCircle className="h-5 w-5 text-red-600" />
      default:
        return <div className="h-5 w-5 opacity-40">{step.icon}</div>
    }
  }

  // The operation cannot be cancelled, so the dialog only closes once it has finished or failed.
  const running = !isComplete && !error
  const close = () => {
    onClose()
    if (onComplete) onComplete(isComplete && isSuccess)
  }

  return (
    <Dialog open={isOpen} onOpenChange={(open) => { if (!open && !running) close() }}>
      {/* overflow-hidden clips the bottom progress bar to the dialog's rounded corners. */}
      <DialogContent className={cn("max-w-md overflow-hidden p-8", running && "[&>button:last-child]:hidden")}>
        {/* Header */}
        <div className="text-center mb-8">
          <DialogTitle className="text-2xl font-medium tracking-tight text-gray-900 mb-2">
            {action === "revert" ? ui("drift.revertingPolicy") : ui("drift.restoringPolicy")}
          </DialogTitle>
          <DialogDescription className="break-words text-gray-600">
            {policyName}
          </DialogDescription>
        </div>

        {/* Progress Steps */}
        <div className="space-y-2 mb-8">
          {displaySteps.map((step) => (
            <div 
              key={step.id}
              className={cn(
                "flex items-center gap-4 px-4 py-3 rounded-2xl transition-all",
                step.status === "active" && "bg-blue-50",
                step.status === "completed" && "bg-green-50",
                step.status === "error" && "bg-red-50"
              )}
            >
              {getStepIcon(step)}
              <div className="flex-1">
                <p className={cn(
                  "font-medium",
                  step.status === "active" && "text-blue-900",
                  step.status === "completed" && "text-green-900",
                  step.status === "error" && "text-red-800",
                  step.status === "pending" && "text-gray-500"
                )}>
                  {step.label}
                </p>
                {step.status === "active" && (
                  <p className="text-xs text-blue-700 mt-1">{ui("drift.processing")}</p>
                )}
              </div>
            </div>
          ))}
        </div>

        {/* Error Message */}
        {error && (
          <div className="mb-6 rounded-2xl bg-red-50 p-4">
            <div className="flex items-start gap-3">
              <AlertCircle className="h-5 w-5 shrink-0 text-red-600 mt-0.5" />
              <div className="min-w-0">
                <p className="font-medium text-red-800">{ui("drift.operationFailed")}</p>
                <p className="break-words text-sm text-red-700 mt-1"><LinkedMessage text={error} /></p>
              </div>
            </div>
          </div>
        )}

        {/* Success State */}
        {isComplete && isSuccess && (
          <div className="text-center mb-6">
            <CheckCircle2 className="h-16 w-16 text-green-600 mx-auto mb-4 animate-in zoom-in duration-500" />
            <p className="text-lg font-medium tracking-tight text-gray-900">
              {action === "revert" ? ui("drift.policyRevertedSuccessfully") : ui("drift.policyRestoredSuccessfully")}
            </p>
            <p className="text-sm text-gray-600 mt-2">
              {action === "revert" 
                ? ui("drift.thePolicyHasBeenReverted")
                : ui("drift.aNewPolicyHasBeen")
              }
            </p>
          </div>
        )}

        {/* Actions */}
        <div className="flex gap-3">
          {isComplete ? (
            <>
              {adminLink && <Button variant="outline" className="flex-1" asChild>
                <a href={adminLink.url} target="_blank" rel="noopener noreferrer">{ui("drift.viewInCenter", { center: adminLink.center })}</a>
              </Button>}
              <Button
                className="flex-1 bg-coral-600 text-white hover:bg-coral-700"
                onClick={() => {
                  onClose()
                  if (onComplete) onComplete(isSuccess)
                }}
              >
                {ui("common.done")}
              </Button>
            </>
          ) : (
            <Button
              variant="outline"
              className="w-full"
              disabled={!error}
              onClick={() => {
                onClose()
                if (onComplete) onComplete(false)
              }}
            >
              {error ? ui("common.close") : ui("drift.running")}
            </Button>
          )}
        </div>

        {/* Progress indicator at bottom */}
        {!isComplete && !error && (
          <div className="absolute bottom-0 left-0 right-0 h-1 bg-gray-100">
            <div
              className="h-full rounded-r-full bg-coral-500 transition-all duration-1000 ease-out"
              style={{ width: `${(currentStep / steps.length) * 100}%` }}
            />
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

// Export a helper hook for managing the modal state
export function useRevertProgress() {
  const [modalState, setModalState] = useState<{
    isOpen: boolean
    action: "revert" | "restore"
    policyName: string
  }>({
    isOpen: false,
    action: "revert",
    policyName: ""
  })

  const openModal = (action: "revert" | "restore", policyName: string) => {
    setModalState({ isOpen: true, action, policyName })
  }

  const closeModal = () => {
    setModalState(prev => ({ ...prev, isOpen: false }))
  }

  const updateProgress = (_step: number, _error?: string) => {
    // This would be used to update the progress from the parent
    // For now, it's a placeholder
  }

  return {
    modalState,
    openModal,
    closeModal,
    updateProgress
  }
}