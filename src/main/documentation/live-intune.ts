import type { DocumentItem, DocumentSection } from "../../shared/documentation"
import { INTUNE_TYPES, type Item } from "../../shared/intune/registry"
import { isGuid } from "../../shared/security"
import { discloseOmissions, enrich, record, title } from "./live-intune-fields"
import type { LiveReader } from "./live-reader"
import { projectSections } from "./projection"

// Opt in by family, never by iterating all supported resources. In particular,
// there is no device/user inventory, script content, or secret retrieval here.
const families: Array<[folder: string, label: string, select?: string]> = [
  ["AssignmentFilters", "Assignment filters"],
  ["ConfigurationPolicies", "Settings Catalog and endpoint security"],
  ["DeviceConfigurations", "Device configuration and Windows update rings"],
  ["GroupPolicyConfigurations", "Administrative templates"],
  ["ImportedAdmxFiles", "Imported administrative templates", "id,fileName,status"],
  ["ReusablePolicySettings", "Reusable policy settings", "id,displayName,settingDefinitionId,settingInstance,referencingConfigurationPolicyCount"],
  ["EndpointSecurityIntents", "Security baselines and template profiles"],
  ["CompliancePolicies", "Device compliance policies"],
  ["ComplianceSettingsPolicies", "Compliance settings catalog"],
  ["CompliancePolicySettings", "Intune tenant and compliance settings"],
  ["FeatureUpdateProfiles", "Windows feature updates"],
  ["QualityUpdateProfiles", "Windows quality updates"],
  ["QualityUpdatePolicies", "Expedited quality updates"],
  ["DriverUpdateProfiles", "Windows driver updates"],
  ["Apps", "Mobile and desktop apps", "id,displayName,publisher,isFeatured,publishingState,isAssigned"],
  ["AppCategories", "App categories"],
  ["AppProtectionAndroid", "Android app protection"],
  ["AppProtectionIOS", "iOS app protection"],
  ["AppProtectionWindows", "Windows app protection"],
  ["AppConfigurationPolicies", "Managed device app configurations", "id,displayName,targetedMobileApps"],
  ["ManagedAppConfigurations", "Managed app configurations", "id,displayName,appGroupType"],
  ["WindowsInformationProtectionMdm", "Windows Information Protection"],
  ["IosProvisioningProfiles", "iOS app provisioning profiles", "id,displayName"],
  ["PolicySets", "Policy sets"],
  ["PowerShellScripts", "Windows script settings", "id,displayName,runAsAccount,runAs32Bit,enforceSignatureCheck"],
  ["ShellScripts", "macOS script settings", "id,displayName,runAsAccount,retryCount"],
  ["CustomAttributeScripts", "macOS custom attributes", "id,displayName,customAttributeType"],
  ["Remediations", "Remediation settings", "id,displayName,runAsAccount,runAs32Bit,enforceSignatureCheck"],
  ["ComplianceScripts", "Compliance script settings", "id,displayName,runAsAccount,runAs32Bit,enforceSignatureCheck"],
  ["EnrollmentConfigurations", "Enrollment restrictions and status pages"],
  ["AutopilotProfiles", "Windows Autopilot deployment profiles"],
  ["AndroidEnrollmentProfiles", "Android Enterprise enrollment profiles", "id,displayName,enrollmentMode"],
  ["AppleEnrollmentProfiles", "Apple user-initiated enrollment profiles"],
  ["AppleAutomatedEnrollment", "Apple automated device enrollment", "id,tokenName"],
  ["DeviceCategories", "Device categories"],
  ["ScopeTags", "Scope tags"],
  ["RoleDefinitions", "Intune roles"],
  ["RoleAssignments", "Intune role assignments"],
  ["DeviceCleanupRules", "Device cleanup rules"],
  ["NotificationTemplates", "Notification templates"],
  ["TermsAndConditions", "Terms and conditions", "id,displayName"],
  ["Branding", "Company Portal branding"],
  ["HardwareConfigurations", "Hardware configurations", "id,displayName"],
  ["MicrosoftTunnelConfigurations", "Microsoft Tunnel configurations"],
  ["MicrosoftTunnelSites", "Microsoft Tunnel sites"],
  ["RemoteHelpSettings", "Remote Help"],
  ["ManagedGooglePlay", "Managed Google Play", "bindStatus,deviceOwnerManagementEnabled,androidDeviceOwnerFullyManagedEnrollmentEnabled,enrollmentTarget"],
  ["VppTokens", "Apple volume purchasing", "id,displayName,state,automaticallyUpdateApps"],
  ["MobileThreatDefenseConnectors", "Mobile threat defense"],
  ["DeviceManagementPartners", "Device management partners"],
  ["ComplianceManagementPartners", "Compliance management partners"],
  ["RemoteAssistancePartners", "Remote assistance partners"],
]

const incomplete = "Some captured details were incomplete or unsupported."
function failure(error: unknown) {
  const status = record(error)?.status
  return status === 401 || status === 403 ? "Access denied by Microsoft Graph." : "Microsoft Graph could not return this configuration."
}

async function each<T>(reader: LiveReader, rows: T[], visit: (row: T) => Promise<void>, finished?: () => void) {
  let index = 0
  async function worker() {
    while (index < rows.length) {
      reader.signal.throwIfAborted()
      await visit(rows[index++]!)
      finished?.()
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, rows.length) }, worker))
  reader.signal.throwIfAborted()
}

export async function collectIntune(reader: LiveReader): Promise<DocumentSection[]> {
  const sections: DocumentSection[] = []
  const groupNames = new Map<string, string>()
  let filters: Item[] = []
  for (const [folder, label, select] of families) {
    reader.signal.throwIfAborted()
    // Starting the next family also reports the previous family's completion.
    const progress = { label, completed: sections.length, total: families.length }
    reader.progress(progress)
    function trackRows(itemsTotal: number) {
      // At most 100 updates after the initial zero, even for paged inventories.
      const stride = Math.ceil(itemsTotal / 100)
      let processed = 0
      reader.signal.throwIfAborted()
      reader.progress({ ...progress, processed, itemsTotal })
      return () => {
        reader.signal.throwIfAborted()
        processed++
        if (processed === itemsTotal || processed % stride === 0)
          reader.progress({ ...progress, processed, itemsTotal })
      }
    }
    const section: DocumentSection = { folder, label, status: "complete", warnings: [], items: [] }
    if (select || folder === "NotificationTemplates") section.selectedFieldsOnly = true
    sections.push(section)
    function warn(message = incomplete) {
      section.status = "partial"
      if (!section.warnings.includes(message)) section.warnings.push(message)
    }
    try {
      if (folder === "RoleAssignments") {
        const roles = await reader.list("deviceManagement/roleAssignments?$expand=roleDefinition")
        const finished = trackRows(roles.length)
        for (let role of roles) {
          const id = title(role.id)
          if (!id) { warn(); finished(); continue }
          if (!role.roleDefinition && isGuid(id)) {
            reader.signal.throwIfAborted()
            try {
              role = await reader.get("deviceManagement/roleAssignments/" + id + "?$expand=roleDefinition")
            } catch (error) {
              reader.signal.throwIfAborted()
              warn(failure(error))
            }
          }
          const item: DocumentItem = { id, name: title(role.displayName) || label, fields: [], assignments: [] }
          const shown = new Set<string>()
          const add = (key: string, label: string, value: string) => {
            item.fields.push({ label, value })
            shown.add(key)
          }
          const name = title(record(role.roleDefinition)?.displayName)
          if (name) add("roleDefinition", "Role", name)
          else warn()
          if (title(role.scopeType)) add("scopeType", "Scope", title(role.scopeType))
          for (const [key, caption] of Object.entries({ members: "Admin groups", scopeMembers: "Scope groups", resourceScopes: "Resource scopes" })) {
            const values = role[key]
            if (Array.isArray(values)) add(key, caption, String(values.length))
          }
          discloseOmissions(role, item, shown)
          if (item.omitted) warn()
          section.items.push(item)
          finished()
        }
        continue
      }
      const type = INTUNE_TYPES.find(entry => entry.folder === folder)
      if (!type) throw Error()
      const base = type.path + (select ? "?$select=" + select : "")
      const expansions = type.expand?.split(",").filter(key => [
        "assignments", "apps", "items", "localizedNotificationMessages", "scheduledActionsForRule($expand=scheduledActionConfigurations)",
      ].includes(key)) ?? []
      const expand = expansions.map(key => key === "localizedNotificationMessages" ? key + "($select=id,locale)" : key).join(",")
      let rows: Item[]
      if (type.singleton) rows = [await reader.get(base)]
      else if (!expand) rows = await reader.list(base)
      else {
        try {
          rows = await reader.list(base + (select ? "&" : "?") + "$expand=" + expand)
        } catch (error) {
          reader.signal.throwIfAborted()
          if (record(error)?.status !== 400) throw error
          rows = await reader.list(base)
        }
      }
      if (folder === "AssignmentFilters") filters = rows
      const groups = new Set<string>()
      await each(reader, rows, async row => {
        if (type.singleton) return
        const id = row.id
        if (typeof id !== "string" || !/^[a-z0-9][a-z0-9_.:-]{0,255}$/i.test(id)) { warn(); return }
        const read = async (key: string, child = key) => {
          reader.signal.throwIfAborted()
          try {
            row[key] = await reader.list(type.path + "/" + encodeURIComponent(id) + "/" + child)
          } catch (error) {
            reader.signal.throwIfAborted()
            warn(failure(error))
            delete row[key]
          }
        }
        // Never assume an expanded array is complete if Graph supplies a continuation.
        for (const part of expansions) {
          const key = part.split("(")[0]!
          if (!Array.isArray(row[key]) || row[key + "@odata.nextLink"]) {
            const query = key === "localizedNotificationMessages" ? "?$select=id,locale" : key === "scheduledActionsForRule" ? "?$expand=scheduledActionConfigurations" : ""
            await read(key, key + query)
          }
        }
        if (type.extras?.some(extra => extra.property === "assignments")) await read("assignments")
        if (["ConfigurationPolicies", "ComplianceSettingsPolicies", "EndpointSecurityIntents"].includes(folder)) await read("settings")
        if (folder === "ComplianceSettingsPolicies") await read("scheduledActionsForRule", "scheduledActionsForRule?$expand=scheduledActionConfigurations")
        if (folder === "GroupPolicyConfigurations") await read("definitionValues", "definitionValues?$expand=definition($select=id,displayName),presentationValues")
        if (folder === "Branding" || folder === "ImportedAdmxFiles") row.displayName = row[type.nameKey] ?? row.displayName ?? null
        if (folder === "MobileThreatDefenseConnectors") row.displayName = row.partnerDisplayName ?? null
        if (folder === "AppleAutomatedEnrollment") {
          row.displayName = row.tokenName ?? null
          await read("enrollmentProfiles", "enrollmentProfiles?$select=id,displayName,requiresUserAuthentication")
        }
        if (row.isAssigned === true && Array.isArray(row.assignments) && !row.assignments.length) row.assignmentsIncomplete = true
        if (Array.isArray(row.assignments)) for (const assignment of row.assignments) {
          const target = record(record(assignment)?.target)
          const group = target?.groupId
          if (isGuid(group)) groups.add(group.toLowerCase())
          const filter = target?.deviceAndAppManagementAssignmentFilterId
          // Remediations use the empty GUID to mean no assignment filter.
          if (target?.deviceAndAppManagementAssignmentFilterType === "none" && filter === "00000000-0000-0000-0000-000000000000") {
            delete target.deviceAndAppManagementAssignmentFilterId
          } else if (filter && !filters.some(f => f.id === filter)) warn()
        }
      }, type.singleton ? undefined : trackRows(rows.length))
      await each(reader, [...groups], async id => {
        if (!groupNames.has(id)) {
          try {
            const group = await reader.get("groups/" + id + "?$select=id,displayName")
            groupNames.set(id, isGuid(group.id) && group.id.toLowerCase() === id ? title(group.displayName) : "")
          } catch (error) {
            reader.signal.throwIfAborted()
            groupNames.set(id, "")
            warn(failure(error))
          }
        }
        if (!groupNames.get(id)) warn()
      })
      const snapshots = new Map([[folder, rows], ["AssignmentFilters", filters]])
      const result = await projectSections({ snapshots, groupNames, signal: reader.signal, live: true })
      const projected = result.sections.find(entry => entry.folder === folder)
      if (!projected) throw Error()
      for (const message of projected.warnings) warn(message)
      const byId = new Map(rows.map(row => [row.id ?? type.singleton?.id, row]))
      for (const item of projected.items) {
        const source = byId.get(item.id)
        if (item.name === "Name not captured") item.name = label
        if (source) {
          enrich(folder, source, item)
          if (item.omitted) warn()
        } else warn()
        section.items.push(item)
      }
    } catch (error) {
      reader.signal.throwIfAborted()
      warn(failure(error))
      if (!section.items.length) section.status = "unavailable"
    }
  }
  reader.signal.throwIfAborted()
  const last = sections.at(-1)
  if (last) reader.progress({ label: last.label, completed: sections.length, total: families.length })
  return sections
}
