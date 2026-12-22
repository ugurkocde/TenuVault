import { useUiText } from "@desktop/lib/i18n"
import { Fragment } from "react"
import { Link } from "react-router-dom"
import { knownMarked, MARKED } from "../../shared/localize"
import { SERVICES_HREF, SERVICES_PAGE } from "../../shared/services/modules"

const [OPEN, CLOSE] = MARKED
// How TenuVault itself points to the card: as the start of a sentence about what the card shows.
const CARD = new RegExp(`(?<=^|[.:] )${SERVICES_PAGE}(?= (?:in Settings )?(?:shows|turns) )`)

/**
 * A backup or restore message with "Services and permissions" linked to that Settings card, so a type
 * left out or a restore stopped for a missing permission leads straight to the fix.
 */
export function LinkedMessage({ text }: { text: string }) {
  useUiText()
  const shown = knownMarked(text, SERVICES_PAGE)
  // In a translated message only the place where the code named the card is a link. A policy can have the same name.
  const parts = shown === text ? text.split(CARD).flatMap((part, index) => index ? [SERVICES_PAGE, part] : [part]) : shown.split(new RegExp(`${OPEN}(.*?)${CLOSE}`, "s"))
  return (
    <>
      {parts.map((part, index) => index % 2
        ? <Link key={index} to={SERVICES_HREF} className="font-medium underline underline-offset-2">{part}</Link>
        : <Fragment key={index}>{part}</Fragment>)}
    </>
  )
}
