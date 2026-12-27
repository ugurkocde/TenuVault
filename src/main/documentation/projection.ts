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
  live?: boolean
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
const text = (v: unknown, name = false) => {
  if (typeof v !== "string" || v.length > 1024) return ""
  const value = v.replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029\ufffe\uffff]/gu, " ").replace(/\s+/gu, " ").trim()
  // The renderers escape literal name tags. Keep rejecting markup, payloads and credentials.
  const checked = name ? value.replace(/<[a-z][a-z0-9_-]{0,30}>/gi, " ") : value
  if (redactMcpPayload(value) === REDACTED || /[<>{}]|:\/\/|(?:password|token|secret|key|authorization)\s*[:=]|[a-z0-9+/]{64}/i.test(checked)) return ""
  return [...value].length > 160 ? [...value].slice(0, 159).join("") + "…" : value
}
const lookupKey = (key: string) => isGuid(key) ? key.toLowerCase() : key
const referenceId = (value: unknown) => lookupKey(id(value))
const named = (v: Item) => text(v.displayName, true) || text(v.name, true) || ([v.displayName, v.name].some(n => typeof n === "string" && n.trim()) ? "Name withheld" : "")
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
const specials = new Set(["All", "None", "GuestsOrExternalUsers", "Office365", "MicrosoftAdminPortals", "AllTrusted", "ServicePrincipalsInMyTenant", "AllAgentIdentities", "AllAgentIdUsers", "urn:user:registersecurityinfo", "urn:user:registerdevice"])

// Only authenticationMethodModes enum members can appear in the report.
// Keep factors in one combination together, even across a Graph reorder.
const methods = new Set((
  "password voice hardwareOath softwareOath sms fido2 windowsHelloForBusiness microsoftAuthenticatorPush deviceBasedPush " +
  "temporaryAccessPassOneTime temporaryAccessPassMultiUse email x509CertificateSingleFactor x509CertificateMultiFactor " +
  "federatedSingleFactor federatedMultiFactor qrCodePin"
).split(" "))

export function strengthDetails(source: Item, field: (label: string, value: string, meta?: Omit<DocumentItem["fields"][number], "label" | "value">) => void,
  unsupported: () => void, live: boolean) {
  const combinations = source.allowedCombinations
  const restrictions = source.combinationConfigurations
  // Older snapshots can contain only the strength reference. Keep it
  // comparable, but disclose the gap. A live read should return both lists.
  if (!Array.isArray(combinations) || !combinations.length || !Array.isArray(restrictions)) {
    field("Authentication strength details", "Not fully captured", { coverage: true })
    if (live) unsupported()
  }
  if (source["allowedCombinations@odata.nextLink"] || source["combinationConfigurations@odata.nextLink"]) unsupported()
  if (Array.isArray(combinations)) {
    if (combinations.length > LIMIT) unsupported()
    for (const combination of combinations.slice(0, LIMIT)) {
      const modes = typeof combination === "string" && combination.length <= 256 ? combination.split(",").map(mode => mode.trim()) : []
      if (!modes.length || !modes.every(mode => methods.has(mode))) { unsupported(); continue }
      field("Allowed combination", modes.sort().map(mode => mode === "fido2" ? "FIDO2" : humanize(mode)).join(" + "))
    }
  } else if (combinations != null) unsupported()
  if (Array.isArray(restrictions)) {
    field("Combination restrictions (count)", String(restrictions.length), {
      countOf: "Combination restrictions", ...(!restrictions.length && { empty: true }),
    })
  } else if (restrictions != null) unsupported()
}

function references(input: Input) {
  const from = (folder: string) => index(input.snapshots.get(folder))
  return {
    Groups: from("Groups"), Locations: from("NamedLocations"), Strength: from("AuthenticationStrengths"),
    Terms: from("TermsOfUseAgreements"), Context: from("AuthenticationContexts"), Filters: from("AssignmentFilters"),
    Assignments: input.groupNames, Apps: from("Apps"), RoleTemplates: from("DirectoryRoleTemplates"), live: !!input.live,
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
  function field(label: string, value: string, metadata: Omit<DocumentItem["fields"][number], "label" | "value"> = {}) {
    if (item.fields.length >= LIMIT) return warn(truncated)
    item.fields.push({ label, value, ...metadata })
  }
  function referenceField(label: string, value: unknown, names: Names) {
    field(label, ref(value, names), { referenceId: referenceId(value) })
  }
  function assign(value: string, ...identity: string[]) {
    if (item.assignments.length >= LIMIT) return warn(truncated)
    item.assignments.push(value)
    const keys = item.assignmentKeys ??= []
    keys.push(identity.length ? JSON.stringify(identity) : value)
  }
  function ref(value: unknown, names?: Names): string {
    const target = id(value)
    if (!target) {
      warn(incomplete)
      return "Identifier not captured"
    }
    const roleName = names === roles ? refs.RoleTemplates.get(lookupKey(target)) : undefined
    const reference = (names === roles && !roleName) || names === apps
    const resolved = text(roleName || names?.get(lookupKey(target)), true)
    return resolved ? `${resolved} (${target}${reference ? ", reference name v1" : ""})` : `${target} (name not captured)`
  }
  const paths = inventoryFields.get(folder)?.split(" ") ?? []
  for (const path of paths) {
    if (!path) continue
    const value = path.split(".").reduce<unknown>((parent, part) => object(parent)?.[part], source)
    if (value === undefined) continue
    const label = humanize(path)
    if (Array.isArray(value)) {
      field(label + " (count)", String(value.length), { countOf: label, ...(value.length === 0 && { empty: true }) })
    } else if (value === null || (typeof value === "string" && !value.trim())) {
      field(label, "Unset", { empty: true })
    } else {
      const version = /version$/i.test(label) && typeof value === "string" && /^(Windows (10|11), version )?[0-9.H]{1,20}$/i.test(value)
      field(label, scalar(value) || token(value) || (version ? value : hidden))
    }
  }
  if (Array.isArray(source.omaSettings)) field("OMA values", hidden, { coverage: true })
  if (folder === "AuthenticationStrengths") strengthDetails(source, field, () => warn(incomplete), refs.live)
  if (folder === "BuiltInRoleAssignments") field("Role permissions", "Not fully captured", { coverage: true })
  if (folder === "Groups" && Array.isArray(source.groupTypes)) {
    if (source.groupTypes.length > LIMIT) warn(truncated)
    else field("Dynamic membership", String(source.groupTypes.includes("DynamicMembership")))
  }
  if (folder === "Apps" && source.relationships != null) each(source.relationships, entry => {
    const link = object(entry)
    const kind = idType(link)
    const relation = kind === "mobileappdependency" ? "Dependency" : kind === "mobileappsupersedence" ? "Supersedence" : "Related app"
    referenceField(relation, link?.targetId, refs.Apps)
  })
  if (folder === "AppleAutomatedEnrollment" && source.enrollmentProfiles != null) each(source.enrollmentProfiles, (profile, i) => {
    const entry = object(profile)
    const groups = entry?.enrollmentTimeAzureAdGroupIds
    const profileId = referenceId(entry?.id)
    if (groups != null) each(groups, value => {
      if (!profileId) warn(incomplete)
      assign(`Enrollment profile ${profileId || i + 1} · Include group · ${ref(value, refs.Assignments)}`, "enrollment", profileId, referenceId(value))
    })
  })
  if (folder === "AuthenticationMethodsPolicy" && source.authenticationMethodConfigurations != null) each(source.authenticationMethodConfigurations, method => {
    const entry = object(method)
    field("Method " + (id(entry?.id) || "unknown"), token(entry?.state) || "Unknown")
  })
  if (folder === "MdmEnrollmentPolicies" || folder === "MamEnrollmentPolicies") {
    if (source.appliesTo === "selected") each(source.includedGroups, v => assign("Include group · " + ref(v, refs.Groups), "includedGroups", referenceId(v)))
  }

  if (type.expand?.includes("assignments") || type.extras?.some(e => e.property === "assignments")) {
    if (!Array.isArray(source.assignments) || assignmentsUnread(type, source) || source.assignmentsIncomplete === true || object(source.collectionStatus)?.assignments === "incomplete") {
      warn("Assignments were not fully captured.")
      assign("Assignments not fully captured")
    } else if (!source.assignments.length) assign("No assignments")
    else each(source.assignments, entry => {
      const assignment = object(entry)
      const target = object(assignment?.target)
      let kind = idType(target)
      let line = ""
      let group = ""
      if (kind === "alllicensedusersassignmenttarget") kind = "allusersassignmenttarget"
      if (kind === "allusersassignmenttarget") line = "Include All users"
      else if (kind === "alldevicesassignmenttarget") line = "Include All devices"
      else if (kind === "groupassignmenttarget" || kind === "exclusiongroupassignmenttarget") {
        group = referenceId(target?.groupId)
        line = (kind.startsWith("exclusion") ? "Exclude" : "Include") + " group · " + ref(target?.groupId, refs.Assignments)
      } else {
        kind = "unknown"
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
      // The target kind encodes both the target type and inclusion/exclusion.
      assign(line + (intent ? " · " + intent : ""), kind, group, referenceId(filter), filter ? token(mode) : "", intent)
    })
  }

  if (folder === "ConditionalAccessPolicies") {
    let limited = false
    const unsupported = () => {
      limited = true
      warn(incomplete)
    }
    // Validate each container where it is consumed. Never print unrecognized keys or values.
    function container(value: unknown, keys: string): Item | undefined {
      if (value == null) return
      const record = object(value)
      if (!record) {
        unsupported()
        return
      }
      const known = keys.split(" ")
      for (const [property, v] of Object.entries(record)) {
        if (known.includes(property)) continue
        // Graph annotates expanded navigation properties, including nested
        // combinationConfigurations. A continuation still indicates missing data.
        const annotation = /^(\w*)@odata\.(context|type|id|etag|count)$/.exec(property)
        if (annotation && (!annotation[1] || known.includes(annotation[1]))) continue
        if (v == null || v === "" || (typeof v === "object" && !Object.keys(v).length)) continue
        unsupported()
        break
      }
      return record
    }
    function option(label: string, value: unknown) {
      if (value == null) return
      const show = (v: unknown) => {
        const shown = token(v)
        if (!shown || /unknownFutureValue/i.test(shown)) unsupported()
        field(label, shown || hidden)
      }
      if (Array.isArray(value)) each(value, show)
      else show(value)
    }
    container(source, "id displayName description createdDateTime modifiedDateTime deletedDateTime templateId state conditions grantControls sessionControls")
    const conditions = container(source.conditions, "users applications clientApplications locations platforms devices authenticationFlows clientAppTypes signInRiskLevels userRiskLevels servicePrincipalRiskLevels insiderRiskLevels agentIdRiskLevels")
    const grant = container(source.grantControls, "operator builtInControls termsOfUse customAuthenticationFactors authenticationStrength")
    const controls = {
      signInFrequency: ["type", "value", "frequencyInterval", "authenticationType"],
      persistentBrowser: ["mode"], cloudAppSecurity: ["cloudAppSecurityType"],
      applicationEnforcedRestrictions: [], secureSignInSession: [], continuousAccessEvaluation: ["mode"],
      globalSecureAccessFilteringProfile: ["profileId"],
    }
    const session = container(source.sessionControls, "disableResilienceDefaults " + Object.keys(controls).join(" "))
    if (!conditions || (!grant && !session) || !["enabled", "disabled", REPORT_ONLY].includes(id(source.state))) unsupported()
    field("State", source.state === REPORT_ONLY ? "Report-only" : token(source.state) || "Unknown")
    const targets = (parent: Item | undefined, property: string, names?: Names, label = humanize(property)) => {
      if (parent?.[property] == null) return
      each(parent[property], v => assign(label + " · " + (specials.has(id(v)) ? id(v) : ref(v, names)), label, property, referenceId(v)))
    }
    const users = container(conditions?.users, "includeUsers excludeUsers includeGroups excludeGroups includeRoles excludeRoles includeGuestsOrExternalUsers excludeGuestsOrExternalUsers")
    const applications = container(conditions?.applications, "includeApplications excludeApplications includeUserActions includeAuthenticationContextClassReferences applicationFilter")
    const clients = container(conditions?.clientApplications, "includeServicePrincipals excludeServicePrincipals servicePrincipalFilter")
    const locations = container(conditions?.locations, "includeLocations excludeLocations")
    const platforms = container(conditions?.platforms, "includePlatforms excludePlatforms")
    const devices = container(conditions?.devices, "deviceFilter")
    const populated = (v: unknown) => Array.isArray(v) && v.length > 0
    if (![users?.includeUsers, users?.includeGroups, users?.includeRoles, clients?.includeServicePrincipals].some(populated)
      && !users?.includeGuestsOrExternalUsers && !clients?.servicePrincipalFilter) unsupported()
    if (![applications?.includeApplications, applications?.includeUserActions, applications?.includeAuthenticationContextClassReferences].some(populated)
      && !applications?.applicationFilter) unsupported()
    for (const action of ["exclude", "include"]) {
      targets(users, action + "Users")
      targets(users, action + "Groups", refs.Groups)
      targets(users, action + "Roles", roles)
      targets(applications, action + "Applications", apps)
      targets(clients, action + "ServicePrincipals")
      targets(locations, action + "Locations", refs.Locations)
      option(humanize(action + "Platforms"), platforms?.[action + "Platforms"])
      const guestLabel = humanize(action + "GuestsOrExternalUsers")
      const guests = container(users?.[action + "GuestsOrExternalUsers"], "guestOrExternalUserTypes externalTenants")
      if (guests) {
        const guestTypes = token(guests.guestOrExternalUserTypes)
        if (!guestTypes) unsupported()
        assign(guestLabel + " · " + (guestTypes || hidden))
        const tenants = container(guests.externalTenants, "membershipKind members")
        option(guestLabel + " · External tenant scope", tenants?.membershipKind)
        targets(tenants, "members", undefined, guestLabel + " · Members")
      }
    }
    targets(applications, "includeUserActions")
    targets(applications, "includeAuthenticationContextClassReferences", refs.Context)
    for (const property of ["clientAppTypes", "signInRiskLevels", "userRiskLevels", "servicePrincipalRiskLevels", "insiderRiskLevels", "agentIdRiskLevels"]) option(humanize(property), conditions?.[property])
    const flows = container(conditions?.authenticationFlows, "transferMethods")
    if (flows && !token(flows.transferMethods)) unsupported()
    option("Authentication flows · Transfer methods", flows?.transferMethods)
    for (const [label, filter] of [["Device", devices?.deviceFilter], ["Application", applications?.applicationFilter], ["Workload", clients?.servicePrincipalFilter]] as const) {
      const setting = container(filter, "mode rule")
      if (setting) {
        const mode = setting.mode === "exclude" || setting.mode === "include" ? setting.mode : "Unknown"
        if (mode === "Unknown" || !setting.rule) unsupported()
        field(label + " filter", mode + " · rule withheld")
      }
    }
    option("Grant operator", grant?.operator)
    option("Grant control", grant?.builtInControls)
    targets(grant, "termsOfUse", refs.Terms)
    if (grant?.customAuthenticationFactors != null) {
      if (!Array.isArray(grant.customAuthenticationFactors)) unsupported()
      else if (grant.customAuthenticationFactors.length) field("Custom authentication factors (count)", String(grant.customAuthenticationFactors.length))
    }
    const strength = container(grant?.authenticationStrength, "id displayName description createdDateTime modifiedDateTime policyType requirementsSatisfied allowedCombinations combinationConfigurations")
    if (strength) {
      referenceField("Authentication strength", strength.id, refs.Strength)
      strengthDetails(strength, field, unsupported, refs.live)
    }
    function flag(label: string, value: unknown) {
      if (value == null) return
      if (typeof value !== "boolean") unsupported()
      else field(label, String(value))
    }
    flag("Disable resilience defaults", session?.disableResilienceDefaults)
    for (const [control, properties] of Object.entries(controls)) {
      const setting = container(session?.[control], ["isEnabled", ...properties].join(" "))
      if (!setting) continue
      if (control === "continuousAccessEvaluation" ? !token(setting.mode) : setting.isEnabled == null) unsupported()
      flag(humanize(control), setting.isEnabled)
      for (const property of properties) {
        const label = humanize(property === "cloudAppSecurityType" ? property : control + "." + property)
        const value = setting[property]
        if (property === "profileId") {
          if (isGuid(value)) field(label, value)
          else if (setting.isEnabled || value != null) unsupported()
        } else if (property !== "value") option(label, value)
        else if (typeof value === "number" && Number.isSafeInteger(value)) field(label, String(value))
        else if (value != null) unsupported()
      }
    }
    if (limited) {
      // Keep the caveat before any block control, even on a truncated policy.
      if (item.fields.length >= LIMIT) item.fields.pop()
      item.fields.unshift({ label: "Coverage", value: "Policy scope or controls may be incomplete.", coverage: true })
    }
  }

  function setting(raw: unknown, path: string, depth: number, parent?: number) {
    if (depth > 10) return warn(truncated)
    const wrapper = object(raw)
    const instance = object(wrapper?.settingInstance) ?? wrapper
    const settings = catalog?.catalog.settings
    // ADMX-backed definitions use "~", and some Linux settings end in "_$type".
    // Also admit exact IDs from the local catalog without relaxing object IDs.
    const rawDefinition = instance?.settingDefinitionId
    const definition = typeof rawDefinition === "string" ? rawDefinition : ""
    if (!instance || !definition ||
      (!(settings && Object.hasOwn(settings, definition)) &&
        (!/^[a-z0-9][a-z0-9._~$:-]{0,319}$/i.test(definition) || redactMcpPayload(definition) === REDACTED))) return warn(incomplete)
    const known = settings && Object.hasOwn(settings, definition) ? settings[definition] : undefined
    const identity = { definitionId: definition, parent }
    const emit = (title: string, value: string) => field(title, value, { setting: identity })
    const label = path + " " + (text(known?.n) || definition)
    const sensitive = (entry?: Item) => entry?.isEncrypted === true || /secret|credential|encrypted|certificate|scriptcontent/i.test(idType(entry))
    if (isSecretKey(definition) || /passcode|pinvalue|privatekey|preshared|certificate|scriptcontent/i.test(definition) || sensitive(instance) || sensitive(wrapper)) return emit(label, hidden)
    const kind = ["choiceSettingValue", "simpleSettingValue", "choiceSettingCollectionValue", "simpleSettingCollectionValue", "groupSettingCollectionValue", "groupSettingValue"].find(k => Object.hasOwn(instance, k))
    if (!kind) {
      warn(incomplete)
      return emit(label, "Unsupported setting")
    }
    function visit(entry: unknown, at: number) {
      const value = object(entry)
      const current = Array.isArray(rawValue) ? `${path}[${at + 1}]` : path
      const title = current + label.slice(path.length)
      if (sensitive(value)) return emit(title, hidden)
      if (entry === null) return emit(title, "Unset")
      if (!value) return warn(incomplete)
      const v = value.value
      if (typeof v === "string" && /^\*{3,}$/.test(v)) return emit(title, "Masked")
      if (v === undefined && !kind?.startsWith("group")) warn(incomplete)
      if (kind?.startsWith("group") && !Array.isArray(value.children)) warn(incomplete)
      const option = kind?.startsWith("choice") && typeof v === "string" && known?.o && Object.hasOwn(known.o, v) ? text(known.o[v]) : ""
      const numericChoice = kind?.startsWith("choice") && typeof v === "string" && v.startsWith(definition + "_") && /^(?:\d{1,8}|true|false)$/i.test(v.slice(definition.length + 1))
      const shown = scalar(v) || option || (numericChoice ? String(v).slice(definition.length + 1) : "")
      const index = item.fields.length
      emit(title, shown || (kind?.startsWith("group") ? "Group" : hidden))
      if (value.children != null) each(value.children, (child, i) => setting(child, current + "." + (i + 1), depth + 1, index))
    }
    const rawValue = instance[kind]
    if (Array.isArray(rawValue)) {
      if (!rawValue.length) emit(label, "Empty collection")
      each(rawValue, visit)
    } else visit(rawValue, 0)
  }
  if (folder === "ConfigurationPolicies" || folder === "ComplianceSettingsPolicies") {
    each(source.settings, (v, i) => setting(v, String(i + 1), 0))
    if (typeof source.settingCount === "number" && Array.isArray(source.settings) && source.settingCount > source.settings.length) warn(incomplete)
  }
  if (folder === "ReusablePolicySettings") setting(source, "1", 0)
  if (folder === "GroupPolicyConfigurations") {
    let hasPresentationValues = false
    each(source.definitionValues, entry => {
      const row = object(entry)
      const values = row?.presentationValues
      if (Array.isArray(values)) hasPresentationValues ||= values.length > 0
      else if (values != null) warn(incomplete)
      field("Definition " + (id(object(row?.definition)?.id) || id(row?.definitionId) || "unknown"), scalar(row?.enabled) || "Unknown")
    })
    if (hasPresentationValues) field("ADMX presentation values", "Not documented", { coverage: true })
  }
  if (folder === "EndpointSecurityIntents") each(source.settings, entry => {
    const row = object(entry)
    const definition = id(row?.definitionId)
    field("Setting " + (definition || "unknown"), definition && !isSecretKey(definition) && row?.isEncrypted !== true ? scalar(row?.value) || hidden : hidden)
  })
  if (folder !== "ConditionalAccessPolicies") {
    // Count only top-level properties. Never expose the names of omitted keys.
    const shown = new Set(["id", "name", "displayName", ...paths.map(path => path.split(".")[0])])
    if (item.assignments.length) shown.add("assignments")
    const catalogPolicy = folder === "ConfigurationPolicies" || folder === "ComplianceSettingsPolicies"
    if (catalogPolicy) shown.add("settings")
    if (folder === "Groups") shown.add("groupTypes")
    if (folder === "AuthenticationMethodsPolicy") shown.add("authenticationMethodConfigurations")
    if (folder === "AuthenticationStrengths") shown.add("combinationConfigurations")
    const omitted = Object.keys(source).filter(k => !k.includes("@odata.") && !shown.has(k)).length
    if (omitted) field("Top-level properties omitted", String(omitted), { coverage: true })
    else if (!item.fields.length && !catalogPolicy) field("Coverage", "Inventory only", { coverage: true })
  }
  return item
}

function idType(entry?: Item) {
  const value = entry?.["@odata.type"]
  return typeof value === "string" && value.length < 200 ? value.toLowerCase().replace(/^#?microsoft\.graph\./, "") : ""
}

export async function projectSections(input: Input): Promise<{ sections: DocumentSection[]; catalogHash?: string }> {
  const { snapshots, signal } = input
  signal.throwIfAborted()
  const needsCatalog = ["ConfigurationPolicies", "ComplianceSettingsPolicies", "ReusablePolicySettings"].some(folder => snapshots.has(folder))
  const catalog = needsCatalog ? await loadSettingsCatalog() : null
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
