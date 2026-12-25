# Desktop translations

TenuVault uses the system language on startup. **Settings > Appearance > Language** overrides it on this computer and takes effect at once. All catalogs are bundled, so no text leaves the computer.

Every language is one file in `src/renderer/locales`. `en.json` is the source. English, German, French, Spanish, Dutch and Turkish are complete, and `npm run translate` fails when a text is missing in any of them. To add a language, add its file, register it in `src/renderer/lib/i18n.tsx`, in `src/renderer/components/LanguageSetting.tsx` (flag) and in `scripts/translate.mjs`, and add a column to the glossary.

## Adding or changing text

1. Add the English text to `en.json`, in the section of the screen, or in `common` when several screens use it.
2. Use the key: `const ui = useUiText()` and `ui("oib.reviewDeployment")` in components, `uiText("...")` in helper functions. Never call `uiText` while a module loads.
3. Add the text to every other language file, with the terms from [translation-glossary.md](translation-glossary.md).
   Until the English change is merged, each run of `npm run translate -- --update` removes translations of that string that match the merge base with `origin/main` (or `HEAD` if unavailable), even if you just restored them. Restore any that are still correct after the last run.
4. Run `npm run translate`. CI runs it too.

| Case | How |
| --- | --- |
| Values | `"Back up {{tenant}}"` and `ui("backup.backUpTenant", { tenant: tenant.name })` |
| Plurals | Keys ending in `_one` and `_other`, called without the ending and with a numeric `count` |
| Links and other elements in a sentence | `"Open <a>Settings</a>."` and `<UiText id="..." components={{ a: <Link to="..." /> }} />` |
| Labels in a constant | `uiSource("...")` in the constant, `ui(label)` where it is shown. Never compare or store it |
| Text from shared code, the main process or an API | `uiKnown(text)` where it is shown |
| Dates, numbers, percentages, lists | `uiLocale()`, `uiPercent()`, `Intl.ListFormat(uiLanguage())` |
| Scripts, exports and records that stay English | `uiEnglish("...")` or a literal with `// i18n-ignore: reason` |

Always write whole sentences. Do not glue fragments or endings such as "s".

## Text from the main process and shared code

`src/main` and `src/shared` write English, because logs, stored records and exports use the same text. The main process follows the language preference (`src/main/language.ts`).

| Text | How |
| --- | --- |
| Shown in the window | `uiKnown(text)` recognises it by the `known` section of `en.json`. Texts with values are matched as patterns |
| Dialogs and notifications | Import `dialog` and `noticeText` from `src/main/native-dialog.ts` and keep the English text at the call site |
| PDF reports, printed pages and requests an admin copies | `say("{{count}} settings", { count })` from `src/shared/localize.ts`, always with one plain literal. `known(text)` for stored labels |
| The same builder used for an email or a stored record | Wrap the call in `inEnglish(() => ...)` |
| Help header of the PowerShell setup scripts | `localizedScript(script)`. The code and the runbooks stay as they are |

Values inside such a text are numbered, and the collector marks what they are by the inserted expression (`productLabel` and `appMessage` in `scripts/known-text.mjs`):

- `{{1}}` is inserted unchanged, because it can be a name or a note an admin wrote.
- `{{label1}}` is a name of the product, such as a policy type, or several of them. It is translated.
- `{{message1}}` is another message, such as an error. A known one is translated, technical detail stays.

A sentence with a tenant name uses `say()` with a named value. A value that reads like a sentence only fits `{{1}}` after a colon or in brackets, so an unknown error stays completely English instead of partly translated. Write whole sentences in the code: an inserted fragment such as "the backup folder" keeps the message in English.

A screen that shows a name next to built-in labels needs to know which one it has, for example `targetNamed` of an app assignment. Never pass a name to `uiKnown()`.

The main process keeps the language preference and resolves the system language. The window only has a copy, for a start in the right language.

The collector takes every sentence in `src/main`, `src/shared` and the portal API, whatever call it stands in. Short labels only count where the context shows that they are displayed. What stays out is listed in `excluded` and `internal` in `scripts/known-text.mjs`.

After changing such a text run `npm run translate -- --update`, which collects it from the source, and translate what the check reports as missing.

Turkish PDF reports embed regular, bold and italic subsets of Arimo (`resources/fonts`) to cover the Turkish letters missing from the built-in fonts.
To rebuild the static italic face with the same 350 characters as the regular face, download [Arimo Italic 1.341](https://github.com/google/fonts/blob/903d46673260c1f4c7f7ef67f5190fb03eab5042/ofl/arimo/Arimo-Italic%5Bwght%5D.ttf) and run these commands with fontTools 4.69.1 in the download directory.

```sh
python -m fontTools.varLib.instancer 'Arimo-Italic[wght].ttf' wght=400 --no-recalc-timestamp -o static.ttf
python -m fontTools.subset static.ttf --output-file=Arimo-Italic.ttf \
  --notdef-outline --recalc-bounds --no-hinting --layout-features='' --name-IDs='*' \
  --unicodes=0020-007E,00A0-017F,0192,0218-021B,02C6,02DC,2013-2014,2018-201A,201C-201E,2020-2022,2026,2030,2039-203A,20AC,2122,2190-2193,2212,2264-2265
```

## What stays English

CIS certification statements and benchmark content, official requirement texts, license lines, CSV and JSON exports, PowerShell code and runbooks, stored records, messages sent by email, Teams and webhooks, the Local MCP interface, and lab builds.

## Optional machine translation

`npm run translate -- --fill fr` fills missing texts from a LibreTranslate server on this machine (`libretranslate --host 127.0.0.1 --port 5055`). Its results are poor for technical terms, so review them before use.
