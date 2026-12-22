import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { useEffect, useRef, useState } from "react"
import { Button } from "~/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { ADD_PERMISSION_ROLES, type PermissionAdditionPreview, type PermissionAdditionResult } from "../../shared/registration-additions"
import { bridge } from "../lib/bridge"

function Names({ title, names }: { title: string; names: string[] }) {
  const ui = useUiText()
  return <div><h4 className="font-medium">{title}</h4><p className="mt-1 break-words text-xs">{names.join(", ") || ui("common.none")}</p></div>
}

/** This dialog owns a single tenant's preview, and discards late answers when it is closed. */
export function AddPermissions({ tenantId, clientId, missing, restoring = false, onComplete }: { tenantId: string; clientId: string; missing: readonly string[]; restoring?: boolean; onComplete?: () => void }) {
  const ui = useUiText()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<"signingIn" | "applying" | "waiting" | "checking" | null>(null)
  const [preview, setPreview] = useState<PermissionAdditionPreview | null>(null)
  const [result, setResult] = useState<PermissionAdditionResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const generation = useRef(0)
  useEffect(() => () => { generation.current++; void bridge.services.cancelAddition?.(tenantId).catch(() => {}) }, [tenantId, clientId])
  // The main process says when both writes are saved and it waits for Microsoft to apply them.
  useEffect(() => bridge.services.onAdditionWaiting?.(id => { if (id.toLowerCase() === tenantId.toLowerCase()) setBusy(current => current === "applying" ? "waiting" : current) }), [tenantId])
  // Close stays available while waiting: the writes are saved, and closing stops only the verification.
  const locked = busy === "applying" || busy === "checking"
  const close = () => {
    if (locked) return
    generation.current++
    setOpen(false); setBusy(null); setPreview(null); setResult(null); setError(null)
    void bridge.services.cancelAddition(tenantId).catch(() => {})
  }
  const checkAgain = async () => {
    const sent = ++generation.current
    setBusy("checking"); setError(null)
    try {
      const next = await bridge.services.recheckAddition(tenantId)
      if (sent === generation.current) { setResult(next); setPreview(next.preview); onComplete?.() }
    } catch (failure) { if (sent === generation.current) setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { if (sent === generation.current) setBusy(null) }
  }
  const run = async (apply: boolean) => {
    const sent = ++generation.current
    setBusy(apply ? "applying" : "signingIn"); setError(null)
    try {
      if (apply && preview) {
        const next = await bridge.services.confirmAddition(tenantId, preview.id)
        if (sent === generation.current) { setResult(next); setPreview(next.preview); onComplete?.() }
      } else {
        // A restore may add restore permissions before the admin chooses Backup and restore in Services.
        const next = await (restoring ? bridge.services.previewAddition(tenantId, missing, true) : bridge.services.previewAddition(tenantId, missing))
        if (sent === generation.current && next.tenantId.toLowerCase() === tenantId.toLowerCase() && next.clientId.toLowerCase() === clientId.toLowerCase()) setPreview(next)
      }
    } catch (failure) { if (sent === generation.current) setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { if (sent === generation.current) setBusy(null) }
  }
  return <div data-no-select className="space-y-2 border-t border-blue-200 pt-3">
    <Button variant="outline" size="sm" onClick={() => setOpen(true)}>{ui("addPermissions.addInTheApp")}</Button>
    <p className="text-xs">{ui("addPermissions.signInToReviewThe")}</p>
    <Dialog open={open} onOpenChange={value => { if (!value) close() }}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto" hideClose={locked} onEscapeKeyDown={event => { if (locked) event.preventDefault() }} onInteractOutside={event => event.preventDefault()}>
        <DialogHeader><DialogTitle>{busy === "waiting" ? ui("addPermissions.waitingForMicrosoftToApply") : error && result?.notActive?.length ? ui("addPermissions.couldNotCheckAccess") : result?.state === "changed" ? ui("addPermissions.changedSinceThePreview") : result?.notActive?.length ? ui("common.permissionsAddedNotActiveYet") : result?.state === "partial" ? ui("addPermissions.permissionsPartlyAdded") : result ? ui("addPermissions.permissionResult") : preview ? ui("addPermissions.reviewPermissionAdditions") : ui("addPermissions.addPermissionsInTheApp")}</DialogTitle>
          <DialogDescription>{ui("addPermissions.changeOnlyTheAppRegistration")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4 text-sm text-gray-700">
          {!preview && <>
            <p>{ui("addPermissions.useAnRolesActivateAn", { roles: uiKnown(ADD_PERMISSION_ROLES) })}</p>
            <p>{ui("addPermissions.thisSignInUsesMicrosoft")}</p>
            <Names title={ui("addPermissions.permissionsToReview")} names={[...missing]} />
            <p className="break-all text-xs">{ui("addPermissions.clientIdClientId", { clientId })}<br />{ui("addPermissions.tenantTenantId", { tenantId })}</p>
            {!busy && !error && <Button onClick={() => void run(false)}>{ui("addPermissions.signInToPreview")}</Button>}
          </>}
          {preview && <>
            <div className="rounded-xl bg-blue-50 p-3 text-blue-900"><p className="font-medium">{preview.displayName}</p><p className="break-all text-xs">{ui("addPermissions.clientIdClientId", { clientId: preview.clientId })}<br />{ui("addPermissions.tenantTenantId", { tenantId: preview.tenantId })}</p></div>
            <Names title={ui("addPermissions.permissionsToDeclare")} names={preview.declare} />
            <Names title={ui("addPermissions.scopesToAddToTenant")} names={preview.consent} />
            <p className="text-xs">{ui("addPermissions.onlyTheseAdditionsAreApproved")}</p>
            <p className="text-xs">{ui("addPermissions.microsoftGraphReplacesTheseValues")}</p>
            {!result && !error && <Button disabled={!!busy} onClick={() => void run(true)}>{ui("addPermissions.addApprovedPermissions")}</Button>}
          </>}
          {busy && <p role="status">{busy === "signingIn" ? ui("addPermissions.finishTheMicrosoftSignIn") : busy === "waiting" ? ui("addPermissions.bothChangesWereSavedWaiting") : busy === "checking" ? ui("addPermissions.requestingANewSignIn") : ui("addPermissions.checkingForChangesAddingApproved")}</p>}
          {result && <section role="status" className="space-y-3 rounded-xl bg-muted p-3">
            <p>{uiKnown(result.message)}</p>
            {result.state === "changed" ? <><Names title={ui("addPermissions.verifiedDeclarationAdditions")} names={result.declared} /><details open><summary>{ui("addPermissions.currentRegistrationAndConsent")}</summary><Names title={ui("addPermissions.currentDeclarationsApiTypePermission")} names={result.preview.declared} /><Names title={ui("addPermissions.currentTenantWideGraphConsent")} names={result.preview.consented} /></details></> : <>
              <Names title={ui("addPermissions.verifiedDeclarationAdditions")} names={result.declared} />
              <Names title={ui("addPermissions.verifiedConsentAdditions")} names={result.consented} />
              <Names title={ui("addPermissions.declarationsStillMissingOrUnverified")} names={result.missingDeclarations} />
              <Names title={ui("addPermissions.consentStillMissingOrUnverified")} names={result.missingConsent} />
              {!!result.notActive?.length && <Names title={ui("addPermissions.savedNotInANew")} names={result.notActive} />}
            </>}
          </section>}
          {error && <p role="alert" className="rounded-xl bg-muted p-3">{uiKnown(error)}</p>}
          {result?.notActive?.length && !error ? <p>{ui("addPermissions.youDoNotNeedTo")}</p> : (error || result) && <p>{ui("addPermissions.closeThisResultToUse")}</p>}
          <div className="flex flex-wrap gap-2">
            {!!result?.notActive?.length && <Button disabled={!!busy} onClick={() => void checkAgain()}>{ui("common.checkAgain")}</Button>}
            <Button variant="outline" disabled={locked} onClick={close}>{busy === "signingIn" ? ui("common.cancel") : ui("common.close")}</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  </div>
}
