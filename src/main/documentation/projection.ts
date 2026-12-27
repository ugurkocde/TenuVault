import { createHash } from "node:crypto"
import { setImmediate } from "node:timers/promises"
import type { DocumentItem, DocumentSection } from "../../shared/documentation"
import { isGuid } from "../../shared/security"
import { isSecretKey } from "../../shared/compliance/export"
import { REPORT_ONLY } from "../../shared/intune/conditional-access"
import { humanize } from "../../shared/intune/drift-format"
import { assignmentsUnread } from "../../shared/intune/read"
import { INTUNE_TYPES, type Item, type IntuneType } from "../../shared/intune/registry"
import { loadSettingsCatalog } from "../settings-catalog/catalog"
import { redactMcpPayload, REDACTED } from "../mcp/redactor"
import { enumValues, inventoryFields } from "./projection-fields"

interface Input {
  snapshots: Map<string, Item[]>
  groupNames: Map<string, string>
  signal: AbortSignal
}
type Catalog = Awaited<ReturnType<typeof loadSettingsCatalog>>
type Names = Map<string, string>
const LIMIT = 512
const MAX_ITEMS = 20_000
const truncated = "Some entries were omitted at the documentation limit."
const incomplete = "Some captured details were incomplete or unsupported."
const hidden = "Value withheld"
const object = (v: unknown): Item | undefined => v && typeof v === "object" && !Array.isArray(v) ? v as Item : undefined
const id = (v: unknown) => typeof v === "string" && v.length <= 256 && /^[a-z0-9][a-z0-9_.:-]*$/i.test(v) && redactMcpPayload(v) !== REDACTED ? v : ""
const text = (v: unknown) => {
  if (typeof v !== "string" || v.length > 1024) return ""
  const value = v.replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029\ufffe\uffff]/gu, " ").replace(/\s+/gu, " ").trim()
  if (redactMcpPayload(value) === REDACTED || /[<>{}]|:\/\/|(?:password|token|secret|key|authorization)\s*[:=]|[a-z0-9+/]{64}/i.test(value)) return ""
  return [...value].length > 160 ? [...value].slice(0, 159).join("") + "…" : value
}
const lookupKey = (key: string) => isGuid(key) ? key.toLowerCase() : key
const named = (v: Item) => text(v.displayName) || text(v.name)
const token = (v: unknown) => typeof v === "string" && v.length <= 160 && /^[a-z0-9, ]+$/i.test(v) && v.split(",").every(s => enumValues.has(s.trim().toLowerCase())) ? v : ""
function scalar(v: unknown) {
  if (v === null) return "Unset"
  if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) return String(v)
  return ""
}

function index(items: Item[] = []): Names {
  const names = new Map<string, string>()
  for (const item of items.slice(0, MAX_ITEMS)) {
    const key = lookupKey(id(item?.id))
    if (key) names.set(key, names.has(key) ? "" : named(item))
  }
  return names
}

// Microsoft built-in role template and application IDs. Never apply these names to tenant object IDs.
const roles = new Map([
  ["62e90394-69f5-4237-9190-012177145e10", "Global Administrator"],
  ["194ae4cb-b126-40b2-bd5b-6091b380977d", "Security Administrator"],
  ["b1be1c3e-b65d-4f19-8427-f6fa0d97feb9", "Conditional Access Administrator"],
])
const apps = new Map([
  ["00000003-0000-0000-c000-000000000000", "Microsoft Graph"],
  ["00000002-0000-0ff1-ce00-000000000000", "Office 365 Exchange Online"],
  ["00000003-0000-0ff1-ce00-000000000000", "Office 365 SharePoint Online"],
])
const specials = new Set(["All", "None", "GuestsOrExternalUsers", "Office365", "MicrosoftAdminPortals", "AllTrusted", "ServicePrincipalsInMyTenant", "AllAgentIdentities", "urn:user:registersecurityinfo", "urn:user:registerdevice"])

function references(input: Input) {
  const from = (folder: string) => index(input.snapshots.get(folder))
  return {
    Groups: from("Groups"), Locations: from("NamedLocations"), Strength: from("AuthenticationStrengths"),
    Terms: from("TermsOfUseAgreements"), Context: from("AuthenticationContexts"), Filters: from("AssignmentFilters"),
    Assignments: input.groupNames, Apps: from("Apps"),
  }
}
type References = ReturnType<typeof references>

function project(type: IntuneType, source: Item, key: string, refs: References, catalog: Catalog, warn: (reason: string) => void): DocumentItem {
  const folder = type.folder
  const privateIdentity = ["CorporateDeviceIdentifiers", "AutopilotDevices", "EntraDevices"].includes(folder)
  const name = type.singleton?.name ?? (privateIdentity ? type.label : named(source) || "Name not captured")
  const item: DocumentItem = { id: key, name, fields: [], assignments: [] }
  let remaining = LIMIT * 2
  function each(value: unknown, visit: (entry: unknown, i: number) => void) {
    if (!Array.isArray(value)) return warn(incomplete)
    for (let i = 0; i < value.length; i++) {
      if (--remaining < 0) return warn(truncated)
      visit(value[i], i)
    }
  }
  function field(label: string, value: string) {
    if (item.fields.length >= LIMIT) return warn(truncated)
    item.fields.push({ label, value })
  }
  function assign(value: string) {
    if (item.assignments.length >= LIMIT) return warn(truncated)
    item.assignments.push(value)
  }
  function ref(value: unknown, names?: Names): string {
    const target = id(value)
    if (!target) {
      warn(incomplete)
      return "Identifier not captured"
    }
    const reference = names === roles || names === apps
    const resolved = text(names?.get(lookupKey(target)))
    return resolved ? `${resolved} (${target}${reference ? ", reference name v1" : ""})` : `${target} (name not captured)`
  }
  function values(label: string, value: unknown) {
    if (value === undefined) return
    const show = (v: unknown) => {
      const shown = scalar(v) || token(v) || (/version$/i.test(label) && typeof v === "string" && /^(Windows (10|11), version )?[0-9.H]{1,20}$/i.test(v) ? v : "")
      field(label, shown || hidden)
    }
    if (Array.isArray(value)) each(value, show)
    else show(value)
  }
  for (const path of inventoryFields.get(folder)?.split(" ") ?? []) {
    if (!path) continue
    const value = path.split(".").reduce<unknown>((parent, part) => object(parent)?.[part], source)
    if (Array.isArray(value)) field(humanize(path) + " (count)", String(value.length))
    else values(humanize(path), value)
  }
  if (Array.isArray(source.omaSettings)) field("OMA values", hidden)
  if (folder === "BuiltInRoleAssignments") field("Role permissions", "Not fully captured")
  if (folder === "Groups" && Array.isArray(source.groupTypes)) {
    if (source.groupTypes.length > LIMIT) warn(truncated)
    else field("Dynamic membership", String(source.groupTypes.includes("DynamicMembership")))
  }
  if (folder === "Apps" && source.relationships != null) each(source.relationships, entry => {
    const link = object(entry)
    const kind = idType(link)
    const relation = kind === "mobileappdependency" ? "Dependency" : kind === "mobileappsupersedence" ? "Supersedence" : "Related app"
    field(relation, ref(link?.targetId, refs.Apps))
  })
  if (folder === "AppleAutomatedEnrollment" && source.enrollmentProfiles != null) each(source.enrollmentProfiles, (profile, i) => {
    const groups = object(profile)?.enrollmentTimeAzureAdGroupIds
    if (groups != null) each(groups, value => assign(`Enrollment profile ${i + 1} · Include group · ${ref(value, refs.Assignments)}`))
  })
  if (folder === "AuthenticationMethodsPolicy" && source.authenticationMethodConfigurations != null) each(source.authenticationMethodConfigurations, method => {
    const entry = object(method)
    field("Method " + (id(entry?.id) || "unknown"), token(entry?.state) || "Unknown")
  })
  if (folder === "MdmEnrollmentPolicies" || folder === "MamEnrollmentPolicies") {
    if (source.appliesTo === "selected") each(source.includedGroups, v => assign("Include group · " + ref(v, refs.Groups)))
  }

  if (type.expand?.includes("assignments") || type.extras?.some(e => e.property === "assignments")) {
    if (!Array.isArray(source.assignments) || assignmentsUnread(type, source) || source.assignmentsIncomplete === true || object(source.collectionStatus)?.assignments === "incomplete") {
      warn("Assignments were not fully captured.")
      assign("Assignments not fully captured")
    } else if (!source.assignments.length) assign("No assignments")
    else each(source.assignments, entry => {
      const assignment = object(entry)
      const target = object(assignment?.target)
      const kind = idType(target)
      let line = ""
      if (kind === "alllicensedusersassignmenttarget" || kind === "allusersassignmenttarget") line = "Include All users"
      else if (kind === "alldevicesassignmenttarget") line = "Include All devices"
      else if (kind === "groupassignmenttarget" || kind === "exclusiongroupassignmenttarget") {
        line = (kind.startsWith("exclusion") ? "Exclude" : "Include") + " group · " + ref(target?.groupId, refs.Assignments)
      } else {
        warn("Some assignment targets could not be classified.")
        line = "Unknown target" + (target?.groupId ? " · " + ref(target.groupId, refs.Assignments) : "")
      }
      const mode = target?.deviceAndAppManagementAssignmentFilterType
      const filter = target?.deviceAndAppManagementAssignmentFilterId
      if (filter || (mode != null && mode !== "none")) {
        const action = mode === "include" || mode === "exclude" ? mode : "unknown"
        if (action === "unknown") warn(incomplete)
        line += ` · Filter ${action} · ${ref(filter, refs.Filters)}`
      }
      const intent = token(assignment?.intent)
      assign(line + (intent ? " · " + intent : ""))
    })
  }

  if (folder === "ConditionalAccessPolicies") {
    const conditions = object(source.conditions)
    const grant = object(source.grantControls)
    for (const key of ["users", "applications", "clientApplications", "locations", "platforms", "devices"]) {
      if (conditions?.[key] != null && !object(conditions[key])) warn(incomplete)
    }
    if (source.grantControls != null && !grant) warn(incomplete)
    if (!conditions || !["enabled", "disabled", REPORT_ONLY].includes(id(source.state))) warn(incomplete)
    field("State", source.state === REPORT_ONLY ? "Report-only" : token(source.state) || "Unknown")
    const targets = (parent: Item | undefined, property: string, names?: Names) => {
      if (parent?.[property] == null) return
      each(parent[property], v => assign(humanize(property) + " · " + (specials.has(id(v)) ? id(v) : ref(v, names))))
    }
    const users = object(conditions?.users)
    const applications = object(conditions?.applications)
    const clients = object(conditions?.clientApplications)
    for (const action of ["exclude", "include"]) {
      targets(users, action + "Users")
      targets(users, action + "Groups", refs.Groups)
      targets(users, action + "Roles", roles)
      targets(applications, action + "Applications", apps)
      targets(clients, action + "ServicePrincipals")
      targets(object(conditions?.locations), action + "Locations", refs.Locations)
      values(humanize(action + "Platforms"), object(conditions?.platforms)?.[action + "Platforms"])
      const guests = object(users?.[action + "GuestsOrExternalUsers"])
      if (guests) {
        const guestTypes = token(guests.guestOrExternalUserTypes)
        assign(humanize(action + "GuestsOrExternalUsers") + (guestTypes ? " · " + guestTypes : ""))
        const tenants = object(guests.externalTenants)
        values("External tenant scope", tenants?.membershipKind)
        targets(tenants, "members")
      }
    }
    targets(applications, "includeUserActions")
    targets(applications, "includeAuthenticationContextClassReferences", refs.Context)
    for (const property of ["clientAppTypes", "signInRiskLevels", "userRiskLevels", "servicePrincipalRiskLevels"]) values(humanize(property), conditions?.[property])
    for (const [label, filter] of [["Device", object(conditions?.devices)?.deviceFilter], ["Application", applications?.applicationFilter], ["Workload", clients?.servicePrincipalFilter]] as const) {
      if (filter) field(label + " filter", (token(object(filter)?.mode) || "Unknown") + " · rule withheld")
    }
    values("Grant operator", grant?.operator)
    values("Grant control", grant?.builtInControls)
    targets(grant, "termsOfUse", refs.Terms)
    if (grant?.authenticationStrength) field("Authentication strength", ref(object(grant.authenticationStrength)?.id, refs.Strength))
    const session = object(source.sessionControls)
    for (const control of ["signInFrequency", "persistentBrowser", "cloudAppSecurity", "applicationEnforcedRestrictions", "disableResilienceDefaults", "secureSignInSession"]) {
      const setting = object(session?.[control])
      values(humanize(control), setting?.isEnabled ?? session?.[control])
      if (setting) for (const property of ["mode", "type", "value", "frequencyInterval"]) values(humanize(control + "." + property), setting[property])
    }
  }

  function setting(raw: unknown, path: string, depth: number) {
    if (depth > 10) return warn(truncated)
    const wrapper = object(raw)
    const instance = object(wrapper?.settingInstance) ?? wrapper
    const definition = id(instance?.settingDefinitionId)
    if (!instance || !definition) return warn(incomplete)
    const settings = catalog?.catalog.settings
    const known = settings && Object.hasOwn(settings, definition) ? settings[definition] : undefined
    const label = path + " " + (text(known?.n) || definition)
    const sensitive = (entry?: Item) => entry?.isEncrypted === true || /secret|credential|encrypted|certificate|scriptcontent/i.test(idType(entry))
    if (isSecretKey(definition) || /passcode|pinvalue|privatekey|preshared|certificate|scriptcontent/i.test(definition) || sensitive(instance) || sensitive(wrapper)) return field(label, hidden)
    const kind = ["choiceSettingValue", "simpleSettingValue", "choiceSettingCollectionValue", "simpleSettingCollectionValue", "groupSettingCollectionValue", "groupSettingValue"].find(k => Object.hasOwn(instance, k))
    if (!kind) {
      warn(incomplete)
      return field(label, "Unsupported setting")
    }
    function visit(entry: unknown, at: number) {
      const value = object(entry)
      const current = Array.isArray(rawValue) ? `${path}[${at + 1}]` : path
      const title = current + label.slice(path.length)
      if (sensitive(value)) return field(title, hidden)
      if (entry === null) return field(title, "Unset")
      if (!value) return warn(incomplete)
      const v = value.value
      if (typeof v === "string" && /^\*{3,}$/.test(v)) return field(title, "Masked")
      if (v === undefined && !kind?.startsWith("group")) warn(incomplete)
      if (kind?.startsWith("group") && !Array.isArray(value.children)) warn(incomplete)
      const option = kind?.startsWith("choice") && typeof v === "string" && known?.o && Object.hasOwn(known.o, v) ? text(known.o[v]) : ""
      const numericChoice = kind?.startsWith("choice") && typeof v === "string" && v.startsWith(definition + "_") && /^(?:\d{1,8}|true|false)$/i.test(v.slice(definition.length + 1))
      const shown = scalar(v) || option || (numericChoice ? String(v).slice(definition.length + 1) : "")
      field(title, shown || (kind?.startsWith("group") ? "Group" : hidden))
      if (value.children != null) each(value.children, (child, i) => setting(child, current + "." + (i + 1), depth + 1))
    }
    const rawValue = instance[kind]
    if (Array.isArray(rawValue)) {
      if (!rawValue.length) field(label, "Empty collection")
      each(rawValue, visit)
    } else visit(rawValue, 0)
  }
  if (folder === "ConfigurationPolicies" || folder === "ComplianceSettingsPolicies") {
    each(source.settings, (v, i) => setting(v, String(i + 1), 0))
    if (typeof source.settingCount === "number" && Array.isArray(source.settings) && source.settingCount > source.settings.length) warn(incomplete)
  }
  if (folder === "ReusablePolicySettings") setting(source, "1", 0)
  if (folder === "GroupPolicyConfigurations") each(source.definitionValues, entry => {
    const row = object(entry)
    field("Definition " + (id(object(row?.definition)?.id) || id(row?.definitionId) || "unknown"), scalar(row?.enabled) || "Unknown")
  })
  if (folder === "EndpointSecurityIntents") each(source.settings, entry => {
    const row = object(entry)
    const definition = id(row?.definitionId)
    field("Setting " + (definition || "unknown"), definition && !isSecretKey(definition) && row?.isEncrypted !== true ? scalar(row?.value) || hidden : hidden)
  })
  return item
}

function idType(entry?: Item) {
  const value = entry?.["@odata.type"]
  return typeof value === "string" && value.length < 200 ? value.toLowerCase().replace(/^#?microsoft\.graph\./, "") : ""
}

export async function projectSections(input: Input): Promise<{ sections: DocumentSection[]; catalogHash?: string }> {
  const { snapshots, signal } = input
  signal.throwIfAborted()
  const catalog = await loadSettingsCatalog()
  signal.throwIfAborted()
  const refs = references(input)
  const sections: DocumentSection[] = []
  let rows = 60_000
  let count = 0
  for (const type of INTUNE_TYPES) {
    const folder = type.folder
    const items = snapshots.get(folder)
    if (!items || !inventoryFields.has(folder)) continue
    const section: DocumentSection = { folder, label: type.label, status: "complete", warnings: [], items: [] }
    sections.push(section)
    const warn = (reason: string) => {
      section.status = "partial"
      if (!section.warnings.includes(reason)) section.warnings.push(reason)
    }
    if (items.length && ["ConfigurationPolicies", "ComplianceSettingsPolicies", "ReusablePolicySettings"].includes(folder)) {
      // Informational provenance must not disable comparisons or scheduled reports.
      section.label += catalog ? " (en-US labels or recorded IDs)" : " (local en-US catalog unavailable, using recorded IDs)"
    }
    for (const source of items) {
      if (++count % 128 === 0) await setImmediate()
      signal.throwIfAborted()
      if (count > MAX_ITEMS || rows <= 0) {
        warn(truncated)
        break
      }
      const raw = source?.id ?? type.singleton?.id
      const key = typeof raw === "string" && raw.length && raw.length <= 1024
        ? (folder !== "CorporateDeviceIdentifiers" && id(raw)) || "opaque-" + createHash("sha256").update(raw).digest("hex")
        : ""
      if (!key || !object(source)) {
        warn(incomplete)
        continue
      }
      const item = project(type, source, key, refs, catalog, warn)
      rows -= 1 + item.assignments.length + item.fields.length
      section.items.push(item)
    }
  }
  return { sections, ...(catalog ? { catalogHash: catalog.meta.sha256 } : {}) }
}
