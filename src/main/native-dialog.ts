import { dialog as electronDialog, type NotificationConstructorOptions } from "electron"
import { nativeText } from "./language"

type Options = { title?: string; message?: string; detail?: string; buttonLabel?: string; checkboxLabel?: string; buttons?: string[]; filters?: Array<{ name: string; extensions: string[] }> }

function localized<T>(value: T): T {
  // The other argument is the parent window, a class instance.
  if (typeof value !== "object" || value === null || Object.getPrototypeOf(value) !== Object.prototype) return value
  const options: Options = { ...value }
  for (const name of ["title", "message", "detail", "buttonLabel", "checkboxLabel"] as const) if (options[name]) options[name] = nativeText(options[name])
  if (options.buttons) options.buttons = options.buttons.map(nativeText)
  if (options.filters) options.filters = options.filters.map((filter) => ({ ...filter, name: nativeText(filter.name) }))
  return options as T
}

const wrap = <Args extends unknown[], Result>(show: (...args: Args) => Result) => (...args: Args): Result => show(...args.map(localized) as Args)

/** Electron's dialogs in the language of the interface. Call sites keep their English text. */
export const dialog = {
  showMessageBox: wrap((...args: unknown[]) => (electronDialog.showMessageBox as (...all: unknown[]) => unknown)(...args)) as typeof electronDialog.showMessageBox,
  showMessageBoxSync: wrap((...args: unknown[]) => (electronDialog.showMessageBoxSync as (...all: unknown[]) => unknown)(...args)) as typeof electronDialog.showMessageBoxSync,
  showOpenDialog: wrap((...args: unknown[]) => (electronDialog.showOpenDialog as (...all: unknown[]) => unknown)(...args)) as typeof electronDialog.showOpenDialog,
  showSaveDialog: wrap((...args: unknown[]) => (electronDialog.showSaveDialog as (...all: unknown[]) => unknown)(...args)) as typeof electronDialog.showSaveDialog,
  showErrorBox: (title: string, content: string) => electronDialog.showErrorBox(nativeText(title), nativeText(content)),
}

export function noticeText<T extends Pick<NotificationConstructorOptions, "title" | "body">>(options: T): T {
  return { ...options, ...(options.title && { title: nativeText(options.title) }), ...(options.body && { body: nativeText(options.body) }) }
}
