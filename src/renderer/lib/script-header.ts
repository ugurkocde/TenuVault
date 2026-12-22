import { localizedScript } from "../../shared/localize"

/** Puts comment lines in front of a copied script. Each entry stays one line, whatever a translation contains. */
export function scriptWithHeader(lines: string[], script: string): string {
  return `${lines.map((line) => `# ${line.replace(/\s+/g, " ").trim()}`).join("\n")}\n\n${script}`
}

/** A setup script with its comment lines and its help text in the interface language. Runbooks keep their original text. */
export function setupScriptWithHeader(lines: string[], script: string): string {
  return scriptWithHeader(lines, localizedScript(script))
}
