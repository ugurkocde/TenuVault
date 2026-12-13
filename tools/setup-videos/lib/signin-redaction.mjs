// Keeps account details out of the public CI log when Azure sign-in fails.

/** @param {string} text @param {string[]} [names] Tenant names, domains and prefixes to hide. */
export function redactSignInText(text, names = []) {
  let redacted = text
  for (const name of names.filter(value => value && value.length > 2).sort((a, b) => b.length - a.length)) {
    redacted = redacted.split(name).join("<tenant>")
    redacted = redacted.replace(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "<tenant>")
  }
  return redacted
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<email>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<guid>")
    .replace(/\b(?:[a-z0-9-]+\.)+(?:onmicrosoft\.com|com|net|org|io|de|example)\b/gi, "<domain>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160)
}
