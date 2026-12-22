import { displayCheckValue } from "../../shared/compliance/check-results"
import { COLLECTION_FAMILY_LABELS, COLLECTION_STATUS_LABELS } from "../../shared/compliance/presentation"
import { type UiKey, uiKnown, uiLanguage, uiSource, uiText } from "./i18n"

// Comparisons are saved in English and joined from several sentences. These functions show them in
// the interface language. English text is returned exactly as saved.

const english = () => uiLanguage() === "en-GB"
const families = Object.keys(COLLECTION_FAMILY_LABELS).join("|")

/** Sentences the code joined into one text. The longest known run is translated, unknown sentences stay. */
export function knownSentences(text: string): string
export function knownSentences(text: string | null | undefined): string | undefined
export function knownSentences(text: string | null | undefined): string | undefined {
  if (!text || english()) return text ?? undefined
  const sentences = text.split(/(?<=[.!?]) (?=\p{Lu})/u)
  const shown: string[] = []
  for (let start = 0; start < sentences.length;) {
    let end = sentences.length
    for (; end > start + 1; end--) {
      const run = sentences.slice(start, end)
      const translated = uiKnown(run.join(" "))
      // A pattern with values can also match more than its own sentences. Those would stay English inside a value.
      if (translated !== run.join(" ") && !run.some((sentence) => translated.includes(sentence))) {
        shown.push(translated)
        break
      }
    }
    if (end === start + 1) shown.push(uiKnown(sentences[start]!))
    start = end
  }
  return shown.join(" ")
}

const statusPattern = new RegExp(`\\b(${families}): (${Object.keys(COLLECTION_STATUS_LABELS).join("|")})(?=[.;]|$)`, "g")
const familyPattern = new RegExp(`\\b(${families})(?=\\s?:)`, "g")

/** Limitations, reasons and collection notes of a comparison, which name policy families by their key. */
export function complianceText(text: string): string
export function complianceText(text: string | null | undefined): string | undefined
export function complianceText(text: string | null | undefined): string | undefined {
  if (!text || english()) return text ?? undefined
  const compared = /^TenuVault compares selected capabilities: (.+?)\. (.+)$/s.exec(text)
  if (compared) return `${uiText("frameworks.comparesSelectedCapabilities", { capabilities: compared[1]!.split(", ").map((name) => uiKnown(name)).join(", ") })} ${knownSentences(compared[2]!)}`
  const family = (key: string) => uiKnown(COLLECTION_FAMILY_LABELS[key]!)
  return knownSentences(text.replace(statusPattern, (_, key: string, status: string) => `${family(key)}: ${uiKnown(COLLECTION_STATUS_LABELS[status]!)}`))
    .replace(familyPattern, (_, key: string) => family(key))
}

/** "Policy name: error" of a policy that could not be read. The name stays as it is. */
export function collectionErrorText(text: string): string {
  if (english()) return text
  const whole = uiKnown(text)
  if (whole !== text) return whole
  // The parts are names of Graph properties, such as "assignments".
  const [, policy, parts] = /^(.*): incomplete ([\w, ]+)$/s.exec(text) ?? []
  if (policy) return uiText("frameworks.policyIncompleteParts", { policy, parts })
  for (let at = text.indexOf(": "); at > 0; at = text.indexOf(": ", at + 1)) {
    const error = text.slice(at + 2)
    if (uiKnown(error) !== error) return `${text.slice(0, at)}: ${uiKnown(error)}`
  }
  return text
}

/** Titles of framework controls are official and stay. Where a framework is only referenced by number, TenuVault wrote the title. */
export function controlTitleText(title: string): string {
  const id = /^Endpoint evidence mapping(?: (\S+))?$/.exec(title)
  if (!id) return title
  return id[1] ? uiText("frameworks.endpointEvidenceMappingId", { id: id[1] }) : uiText("frameworks.endpointEvidenceMapping")
}

/**
 * The expected value of a check: its words are translated, its values stay. `show` names the
 * identifiers in it, such as displayCheckValue.
 */
export function expectedText(value: string, show: (value: string) => string = displayCheckValue): string {
  if (english()) return show(value)
  const either = (text: string) => text.split(" or ").reduce((first, second) => uiText("frameworks.valueOrValue", { first, second }))
  const part = (text: string): string => {
    const known = uiKnown(text)
    if (known !== text) return known
    const [main = "", ...required] = text.split("; requires ")
    const limit = /^At (least|most) (.+)$/.exec(main)
    const expected = limit ? uiText(limit[1] === "least" ? "frameworks.atLeastValue" : "frameworks.atMostValue", { value: limit[2] })
      : main === "A non-empty string" ? uiText("frameworks.aNonEmptyString") // i18n-ignore: compared with the saved value
      : either(main)
    return show(required.length ? uiText("frameworks.valueRequiresSettings", { value: expected, settings: either(required.join("; requires ")) }) : expected)
  }
  return [...new Set(value.split("; alternative: ").map(part))].reduce((first, second) => uiText("frameworks.valueAlternativeValue", { first, second }))
}

/** The value a check found. A few checks describe it in a sentence. */
export function observedText(value: string, show: (value: string) => string = displayCheckValue): string {
  return uiKnown(show(value))
}

// i18n-ignore: compared with the saved target
const targetLabels: Record<string, UiKey> = { "All Devices": uiSource("frameworks.allDevicesTarget"), "All Users": uiSource("frameworks.allUsersTarget") }
const targetKinds: Record<string, UiKey> = { Group: uiSource("frameworks.groupTarget"), Users: uiSource("frameworks.usersTarget"), Applications: uiSource("frameworks.applicationsTarget"), Conditions: uiSource("frameworks.conditionsTarget") }

/** An assignment target of a policy: "Group: Berlin devices". Group names and conditions stay. */
export function assignmentTargetText(target: string): string {
  if (Object.hasOwn(targetLabels, target)) return uiText(targetLabels[target]!)
  const [, kind = "", value] = /^(\w+): (.*)$/s.exec(target) ?? []
  return Object.hasOwn(targetKinds, kind) ? uiText(targetKinds[kind]!, { value }) : target
}

const assignmentStates = { assigned: uiSource("notifications.assigned"), notAssigned: uiSource("frameworks.notAssignedState"), unknown: uiSource("common.unknownInline") }
export const assignmentStateText = (state: keyof typeof assignmentStates) => uiText(assignmentStates[state] ?? state)

const priorities = { critical: uiSource("common.criticalInline"), high: uiSource("scores.highPriority"), medium: uiSource("scores.mediumPriority"), low: uiSource("scores.lowPriority") }
export const priorityText = (level: keyof typeof priorities) => uiText(priorities[level] ?? level)
