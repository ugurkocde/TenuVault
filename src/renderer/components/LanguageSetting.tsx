import { ChevronDown, Globe } from "lucide-react"
import { useRef, useState, type ReactNode } from "react"
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "~/components/ui/dropdown-menu"
import { bridge } from "../lib/bridge"
import { toast } from "../lib/toast"
import { languagePreference, languages, setLanguage, type Language, type Preference, uiKnown, uiText, useUiText } from "../lib/i18n"

// Drawn here because Windows shows flag emoji as two letters. Each flag is 24 by 16.
const FLAGS: Record<Language, ReactNode> = {
  en: <>
    <path fill="#012169" d="M0 0h24v16H0z" />
    <path stroke="#fff" strokeWidth="3.2" d="m0 0 24 16M24 0 0 16" />
    <path stroke="#c8102e" strokeWidth="1.2" d="m0 0 24 16M24 0 0 16" />
    <path stroke="#fff" strokeWidth="5.4" d="M12 0v16M0 8h24" />
    <path stroke="#c8102e" strokeWidth="3.2" d="M12 0v16M0 8h24" />
  </>,
  de: <><path d="M0 0h24v5.34H0z" /><path fill="#d00" d="M0 5.33h24v5.34H0z" /><path fill="#ffce00" d="M0 10.66h24V16H0z" /></>,
  fr: <><path fill="#0055a4" d="M0 0h8v16H0z" /><path fill="#fff" d="M8 0h8v16H8z" /><path fill="#ef4135" d="M16 0h8v16h-8z" /></>,
  es: <><path fill="#aa151b" d="M0 0h24v16H0z" /><path fill="#f1bf00" d="M0 4h24v8H0z" /></>,
  nl: <><path fill="#ae1c28" d="M0 0h24v5.34H0z" /><path fill="#fff" d="M0 5.33h24v5.34H0z" /><path fill="#21468b" d="M0 10.66h24V16H0z" /></>,
  tr: <>
    <path fill="#e30a17" d="M0 0h24v16H0z" />
    <circle cx="8.5" cy="8" r="4" fill="#fff" />
    <circle cx="9.5" cy="8" r="3.2" fill="#e30a17" />
    <path fill="#fff" d="m11.4 8 3.62 1.18-2.24-3.08v3.8l2.24-3.08z" />
  </>,
}

function Option({ value }: { value: Preference }) {
  const ui = useUiText()
  if (value === "system") return <><Globe className="size-4 w-6 shrink-0 text-muted-foreground" aria-hidden="true" />{ui("settings.useSystemLanguage")}</>
  return <>
    <svg viewBox="0 0 24 16" className="h-4 w-6 shrink-0 rounded-[3px] ring-1 ring-black/10 dark:ring-white/20" aria-hidden="true">{FLAGS[value]}</svg>
    <span lang={value}>{languages[value]}</span>
  </>
}

export function LanguageSetting() {
  const ui = useUiText()
  const [preference, setPreference] = useState(languagePreference)
  const latest = useRef(0)
  const choose = (value: string) => {
    const request = ++latest.current
    const apply = (next: Preference, system?: Language) => {
      setPreference(next)
      setLanguage(next, system)
    }
    apply(value as Preference)
    // The main process keeps the choice and uses it for dialogs, notifications, the tray and reports.
    void bridge.preferences.set({ language: value as Preference }).then(({ language = "system", systemLanguage }) => {
      // A later choice is already shown and has its own answer.
      if (request === latest.current) apply(language, systemLanguage)
    }).catch((error: unknown) => {
      if (request === latest.current) apply(preference)
      toast(uiText("settings.couldNotSaveTheLanguage", { error: uiKnown(error instanceof Error ? error.message : String(error)) }), "error")
    })
  }
  return <>
    <div className="mt-4 flex flex-wrap items-center gap-3 text-sm font-medium text-gray-600">
      <span id="language-label">{ui("settings.language")}</span>
      <DropdownMenu>
        <DropdownMenuTrigger id="language-value" aria-labelledby="language-label language-value"
          className="inline-flex h-10 items-center gap-2.5 rounded-full border border-gray-200 bg-white px-4 text-gray-900 transition-colors hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <Option value={preference} />
          <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-56">
          <DropdownMenuRadioGroup value={preference} onValueChange={choose}>
            {(["system", ...Object.keys(languages)] as Preference[]).map((value) => (
              <DropdownMenuRadioItem key={value} value={value} className="gap-2.5"><Option value={value} /></DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
    <p className="mt-2 text-sm text-muted-foreground">
      {ui("settings.whatStaysEnglish")}
    </p>
  </>
}
