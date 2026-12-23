import { installers, isMacInstaller } from "./installers"
import { known, say, sayLocale } from "../localize"
import { localizedUtcDate } from "../oib/report"
import type { IntuneAppDetails, IntuneAppScript } from "./types"
const escape = (value: unknown) => String(value ?? say("Not specified")).replace(/[&<>"']/g, char => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[char]!)
function printScript(content: string | null): string {
  if (content === null) return say("Content not available")
  const excerpt = content.slice(0,8000).split(/\r?\n/).slice(0,100).join("\n")
  return excerpt + (excerpt.length < content.length ? `\n${say("[Print preview truncated. View the full script in app details.]")}` : "")
}
const scriptKind = (kind: IntuneAppScript["kind"]) => kind === "pre-install" || kind === "post-install" ? kind : kind === "install" ? say("install") : kind === "uninstall" ? say("uninstall") : kind === "detection" ? say("detection") : say("requirement")
/** English reports keep the values of Microsoft Graph as they are. Other languages show the names of the app details. */
const english = () => sayLocale("en").startsWith("en")
function intentText(intent: string): string {
  if (english()) return intent
  switch (intent) {
    case "required": return say("Required")
    case "available": return say("Available")
    case "uninstall": return say("Uninstall")
    default: return intent
  }
}
function targetText(target: string): string {
  if (english()) return target
  switch (target) {
    case "allDevicesAssignmentTarget": return say("All devices")
    case "allLicensedUsersAssignmentTarget": return say("All users")
    case "groupAssignmentTarget": return say("Included group")
    case "exclusionGroupAssignmentTarget": return say("Excluded group")
    default: return target
  }
}
/** All app-controlled text is escaped; no remote assets or executable HTML are accepted. */
export function appDetailsHtml(app: IntuneAppDetails): string {
  const fields = [[say("Publisher"),app.publisher],[say("Version"),app.version],[say("App ID"),app.id],[say("Updated"),app.modifiedAt && (localizedUtcDate(app.modifiedAt) ?? app.modifiedAt)],[say("Install context"),app.installContext && known(app.installContext)],[say("Package"),app.fileName],[say("Restart behavior"),app.restartBehavior && known(app.restartBehavior)]]
  if (app.mac) {
    fields.splice(4, 3, [say("Package"), app.fileName], ["Bundle ID", app.mac.primaryBundleId], ["macOS", app.mac.minimumOS])
    for (const bundle of app.mac.includedApps) fields.push([bundle.bundleId, bundle.bundleVersion])
  }
  const commands = app.mac ? [] : [[say("Install command"),app.installCommand],[say("Uninstall command"),app.uninstallCommand]]
  return `<!doctype html><html lang="${escape(sayLocale("en"))}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${escape(app.name)}</title><style>@page{size:A4;margin:16mm}body{font:11pt system-ui,sans-serif;color:#1b1917;line-height:1.5}h1{font-size:24pt}h2{font-size:15pt;margin-top:24pt}dt{font-weight:600}dd{margin:0 0 8pt}pre{font:9pt monospace;white-space:pre-wrap;overflow-wrap:anywhere;padding:12pt;background:#f4f2ef}section{break-inside:avoid}footer{margin-top:30pt;font-size:9pt;color:#57534e}</style></head><body><h1>${escape(app.name)}</h1><p>${escape(isMacInstaller(app.appType) ? installers[app.appType].label : say("Intune Win32 app details"))} · TenuVault</p><dl>${fields.map(([label,value])=>`<dt>${escape(label)}</dt><dd>${escape(value)}</dd>`).join("")}</dl><h2>${escape(say("Description"))}</h2><p>${escape(app.description || say("Not provided"))}</p>${commands.map(([label,value])=>`<section><h2>${escape(label)}</h2><pre>${escape(value)}</pre></section>`).join("")}<h2>${escape(say("Scripts"))}</h2>${app.scripts.length ? app.scripts.map(script=>`<h3>${escape(script.name)} (${escape(scriptKind(script.kind))})</h3><pre>${escape(printScript(script.content))}</pre>`).join(""):`<p>${escape(say("No script content returned."))}</p>`}${app.scriptWarning?`<p>${escape(known(app.scriptWarning))}</p>`:""}<h2>${escape(say("Assignments"))}</h2>${app.assignments===null?`<p>${escape(app.assignmentWarning ? known(app.assignmentWarning) : say("Unavailable"))}</p>`:app.assignments.length?`<ul>${app.assignments.map(a=>`<li>${escape(intentText(a.intent))} · ${escape(targetText(a.target))}${a.groupId?` · ${escape(a.groupId)}`:""}</li>`).join("")}</ul>`:`<p>${escape(say("No assignments returned."))}</p>`}<footer>${escape(say("Read-only metadata snapshot. Assignments do not prove that a particular PC is targeted. This document does not contain installer content or establish restore readiness."))}</footer></body></html>`
}
