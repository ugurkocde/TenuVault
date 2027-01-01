import { useUiText } from "@desktop/lib/i18n"
import type { RefObject } from "react"
import { returnFocusTo } from "../lib/return-focus"
import { BookOpen, Mail } from "lucide-react"
import { Button } from "~/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "~/components/ui/dialog"
import { DOCS_HOME_URL, GITHUB_ISSUES_URL, SUPPORT_EMAIL } from "../../shared/constants"
import { bridge } from "../lib/bridge"
import { hasPaidLicense, useLicense } from "../lib/license"
import { GithubMark } from "./GithubMark"
import { SetupCallLink } from "./SetupCallLink"

/** Docs and the free setup call for everyone; email support for Pro and MSP, a GitHub issue for Community. */
export function SupportDialog({ open, onOpenChange, returnFocus }: { open: boolean; onOpenChange: (open: boolean) => void; returnFocus?: RefObject<HTMLElement | null> }) {
  const ui = useUiText()
  const { status } = useLicense()
  const licensed = status ? hasPaidLicense(status) : false
  const openLink = (url: string) => {
    void bridge.app.openExternal(url)
    onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" onCloseAutoFocus={returnFocusTo(returnFocus)}>
        <DialogHeader>
          <DialogTitle>{ui("common.support")}</DialogTitle>
          <DialogDescription>
            {licensed
              ? ui("supportDialog.browseTheDocumentationOrEmail")
              : ui("supportDialog.browseTheDocumentationOrReport")}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          <Button variant="outline" className="justify-start" onClick={() => openLink(DOCS_HOME_URL)}>
            <BookOpen className="mr-2 h-4 w-4" />
            {ui("supportDialog.documentation")}
          </Button>
          {licensed ? (
            <Button className="justify-start" onClick={() => openLink(`mailto:${SUPPORT_EMAIL}`)}>
              <Mail className="mr-2 h-4 w-4" />
              {ui("supportDialog.emailSupport")}
            </Button>
          ) : (
            <Button className="justify-start" onClick={() => openLink(GITHUB_ISSUES_URL)}>
              <GithubMark className="mr-2 h-4 w-4" />
              {ui("supportDialog.openGithubIssue")}
            </Button>
          )}
          <SetupCallLink source="support" variant="button" size="default" className="justify-start" onOpened={() => onOpenChange(false)} />
        </div>
      </DialogContent>
    </Dialog>
  )
}
