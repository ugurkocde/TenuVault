import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { Fragment } from "react"
import { Link } from "react-router-dom"
import { SERVICES_HREF, SERVICES_PAGE } from "../../shared/services/modules"

/**
 * A backup or restore message with "Services and permissions" linked to that Settings card, so a type
 * left out or a restore stopped for a missing permission leads straight to the fix.
 */
export function LinkedMessage({ text }: { text: string }) {
  useUiText()
  const shown = uiKnown(text)
  const translatedPage = uiKnown(SERVICES_PAGE)
  const page = shown.includes(translatedPage) ? translatedPage : SERVICES_PAGE
  const parts = shown.split(page)
  if (parts.length === 1) return <>{shown}</>
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={index}>
          {part}
          {index < parts.length - 1 ? <Link to={SERVICES_HREF} className="font-medium underline underline-offset-2">{page}</Link> : null}
        </Fragment>
      ))}
    </>
  )
}
