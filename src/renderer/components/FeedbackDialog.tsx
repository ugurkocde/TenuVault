import { UiText, uiKnown, useUiText } from "@desktop/lib/i18n"
import { useEffect, useId, useState, type RefObject } from "react"
import { returnFocusTo } from "../lib/return-focus"
import { Mail } from "lucide-react"
import { Button } from "~/components/ui/button"
import { Checkbox } from "~/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { Input } from "~/components/ui/input"
import { Label } from "~/components/ui/label"
import { cn } from "~/lib/utils"
import {
  FEEDBACK_EMAIL_MAX,
  FEEDBACK_TEXT_MAX,
  feedbackDiagnostics,
  feedbackEmailText,
  feedbackMailto,
  feedbackTextProblem,
  isValidFeedbackEmail,
  type FeedbackField,
  type FeedbackFieldErrors,
  type FeedbackSendResult,
  type FeedbackSnapshot,
} from "../../shared/feedback"
import { SUPPORT_EMAIL } from "../../shared/constants"
import { bridge } from "../lib/bridge"
import { toast } from "../lib/toast"

const textareaClass =
  "w-full resize-none rounded-2xl border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800 placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"

function Question({ id, label, value, onChange, disabled, error }: { id: string; label: string; value: string; onChange: (value: string) => void; disabled: boolean; error?: string }) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-3">
        <Label htmlFor={id}>{label}</Label>
        <span className="shrink-0 text-xs text-gray-500"><UiText id="settings.requiredLengthLimit" values={{ length: value.length, limit: FEEDBACK_TEXT_MAX }} components={{ span: <span id={`${id}-count`} /> }} /></span>
      </div>
      <textarea id={id} className={textareaClass} rows={3} maxLength={FEEDBACK_TEXT_MAX} required aria-invalid={error ? true : undefined} aria-describedby={error ? `${id}-count ${id}-error` : `${id}-count`} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)} />
      {error && <p id={`${id}-error`} className="text-xs text-red-700">{uiKnown(error)}</p>}
    </div>
  )
}

/**
 * Two questions, an optional reply-to address and an opt-in screenshot, sent to TenuVault only when
 * the admin clicks Send. The draft stays while the app runs, so closing the dialog loses nothing.
 */
export function FeedbackDialog({ open, onOpenChange, snapshot, onOpenSupport, returnFocus }: {
  open: boolean
  /** Where focus goes when the dialog closes, since it opens from a menu or button, not a DialogTrigger. */
  returnFocus?: RefObject<HTMLElement | null>
  onOpenChange: (open: boolean) => void
  /**
   * What the main process recorded when the dialog opened: the screenshot preview, the context and
   * the page. Send uses the same snapshot. Null when it could not be recorded.
   */
  snapshot: FeedbackSnapshot | null
  onOpenSupport: () => void
}) {
  const ui = useUiText()
  const ids = useId()
  const [goal, setGoal] = useState("")
  const [blocker, setBlocker] = useState("")
  const [replyTo, setReplyTo] = useState("")
  const [submissionId, setSubmissionId] = useState(() => crypto.randomUUID())
  const [includeScreenshot, setIncludeScreenshot] = useState(false)
  const [sending, setSending] = useState(false)
  const [failure, setFailure] = useState<Extract<FeedbackSendResult, { ok: false }> | null>(null)
  // The service's or main process's message per answer, until that answer is edited.
  const [fieldErrors, setFieldErrors] = useState<FeedbackFieldErrors>({})

  // Each opening starts with the screenshot unticked and no old error; the answers are kept.
  useEffect(() => {
    if (!open) return
    setIncludeScreenshot(false)
    setFailure(null)
    setFieldErrors({})
  }, [open])

  const preview = snapshot?.preview ?? null
  const context = snapshot?.context ?? null
  const page = snapshot?.page
  const edit = (field: FeedbackField, set: (value: string) => void) => (value: string) => {
    set(value)
    setFieldErrors(({ [field]: _cleared, ...rest }) => rest)
  }
  const email = replyTo.trim()
  const emailError = email !== "" && !isValidFeedbackEmail(email) ? ui("settings.enterAValidEmailAddress") : fieldErrors.replyTo
  const goalError = feedbackTextProblem(goal) ?? fieldErrors.goal
  const blockerError = feedbackTextProblem(blocker) ?? fieldErrors.blocker
  const screenshot = includeScreenshot && preview !== null
  const canSend = !sending && snapshot !== null && goal.trim() !== "" && blocker.trim() !== "" && !feedbackTextProblem(goal) && !feedbackTextProblem(blocker) && (email === "" || isValidFeedbackEmail(email))

  const close = (next: boolean) => {
    if (next) return onOpenChange(true)
    if (sending) return
    if (snapshot) void bridge.feedback.discardCapture(snapshot.id).catch(() => undefined)
    onOpenChange(false)
  }

  const send = async () => {
    if (!canSend || !snapshot) return
    setSending(true)
    setFailure(null)
    let result: FeedbackSendResult
    try {
      result = await bridge.feedback.send(snapshot.id, { submissionId, goal, blocker, ...(email ? { replyTo: email } : {}), includeScreenshot: screenshot })
    } catch {
      result = { ok: false, kind: "server", message: ui("settings.theFeedbackCouldNotBe") }
    }
    setSending(false)
    if (!result.ok) {
      setFieldErrors(result.fields ?? {})
      return setFailure(result)
    }
    setGoal("")
    setBlocker("")
    setReplyTo("")
    setSubmissionId(crypto.randomUUID())
    toast(ui("settings.thanksYourFeedbackWasSent"), "success")
    onOpenChange(false)
  }

  // The full text goes to the clipboard first: a mailto draft may be shortened, and admins on web
  // mail have no mail app to open at all.
  const copyAsEmail = async () => {
    const draft = { goal, blocker, context, page, submissionId, ...(email && isValidFeedbackEmail(email) ? { replyTo: email } : {}) }
    let copied = false
    try {
      await navigator.clipboard.writeText(feedbackEmailText(draft))
      copied = true
    } catch {
      copied = false
    }
    try {
      await bridge.app.openExternal(feedbackMailto(draft))
      toast(copied ? ui("settings.yourFeedbackWasCopiedIf") : ui("settings.yourFeedbackCouldNotBe"), copied ? "success" : "info")
    } catch {
      toast(copied
        ? ui("settings.noEmailAppCouldBeOpened", { email: SUPPORT_EMAIL })
        : ui("settings.noEmailAppCouldBe", { email: SUPPORT_EMAIL }), "error")
    }
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-h-[calc(100vh-2rem)] overflow-y-auto sm:max-w-lg" onCloseAutoFocus={returnFocusTo(returnFocus)}>
        <DialogHeader>
          <DialogTitle>{ui("common.shareFeedback")}</DialogTitle>
          <DialogDescription>
            <UiText id="settings.somethingBrokenOrNeedHelp" components={{ button: <button type="button" className="font-medium text-blue-600 hover:underline disabled:opacity-50" disabled={sending} onClick={() => { close(false); onOpenSupport() }} /> }} />
          </DialogDescription>
        </DialogHeader>

        <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void send() }}>
          <Question id={`${ids}-goal`} label={ui("settings.whatWereYouTryingTo")} value={goal} onChange={edit("goal", setGoal)} disabled={sending} error={goalError} />
          <Question id={`${ids}-blocker`} label={ui("settings.whatGotInYourWay")} value={blocker} onChange={edit("blocker", setBlocker)} disabled={sending} error={blockerError} />

          {preview !== null && (
            <div className="flex items-start gap-3">
              <Checkbox id={`${ids}-screenshot`} className="mt-0.5" checked={includeScreenshot} disabled={sending} onCheckedChange={(checked) => setIncludeScreenshot(checked === true)} />
              <div className="min-w-0 flex-1 space-y-1">
                <Label htmlFor={`${ids}-screenshot`}>{ui("settings.attachAScreenshotOfThis")}</Label>
                <p className="text-xs text-gray-500">{ui("settings.itMayShowTenantPolicy")}</p>
              </div>
              <img src={preview} alt={ui("settings.screenshotOfThisWindow")} className={cn("h-16 shrink-0 rounded-lg border border-gray-200", !includeScreenshot && "opacity-60")} />
            </div>
          )}

          <div className="space-y-1.5">
            <div className="flex items-baseline justify-between gap-3">
              <Label htmlFor={`${ids}-email`}>{ui("settings.replyToEmail")}</Label>
              <span className="shrink-0 text-xs text-gray-500">{ui("common.optional")}</span>
            </div>
            <Input id={`${ids}-email`} type="email" autoComplete="email" maxLength={FEEDBACK_EMAIL_MAX} value={replyTo} disabled={sending} aria-invalid={emailError ? true : undefined} aria-describedby={emailError ? `${ids}-email-error` : undefined} onChange={(event) => edit("replyTo", setReplyTo)(event.target.value)} />
            {emailError && <p id={`${ids}-email-error`} className="text-xs text-red-700">{uiKnown(emailError)}</p>}
          </div>

          <div className="rounded-2xl bg-secondary px-4 py-3 text-sm">
            <div className="font-medium text-foreground">{ui("settings.sentWithYourFeedback")}</div>
            <ul aria-label={ui("settings.sentWithYourFeedback")} className="mt-1.5 space-y-0.5 break-words text-gray-700">
              {context
                ? feedbackDiagnostics(context, page).map((row) => <li key={row.label}>{uiKnown(row.label)}: {uiKnown(row.value)}</li>)
                : <li className="text-red-700">{ui("settings.theAppDetailsCouldNot")}</li>}
              {email && isValidFeedbackEmail(email) && <li>{ui("settings.replyToEmailEmail", { email })}</li>}
              <li>{ui("settings.aRandomMessageIdSo")}</li>
              {screenshot && <li>{ui("settings.screenshotOfThisWindow")}</li>}
            </ul>
          </div>

          {failure && (
            <div role="alert" className="space-y-3 rounded-2xl bg-red-50 px-4 py-3 text-sm text-red-700">
              <p>{uiKnown(failure.message)}</p>
              <Button type="button" size="sm" variant="outline" onClick={() => void copyAsEmail()}>
                <Mail className="mr-2 h-4 w-4" />
                {ui("settings.copyAsEmail")}
              </Button>
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" disabled={sending} onClick={() => close(false)}>{ui("common.cancel")}</Button>
            <Button type="submit" disabled={!canSend}>{sending ? ui("settings.sending") : ui("settings.sendFeedback")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
