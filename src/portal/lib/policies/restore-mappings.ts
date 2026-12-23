import { typeForFolder, type IntuneType, type Item, type Json } from "../../../shared/intune/registry"

// A short scope tag ID can also be a configuration value or an ID in a different collection.
const fields = new Map([
  ["roleScopeTagIds", "ScopeTags"], ["scopeTagIds", "ScopeTags"],
  ["filterId", "AssignmentFilters"], ["deviceAndAppManagementAssignmentFilterId", "AssignmentFilters"],
  ["notificationTemplateId", "NotificationTemplates"], ["notificationMessageTemplateId", "NotificationTemplates"],
  ["deviceCategoryId", "DeviceCategories"], ["mobileAppId", "Apps"], ["roleDefinitionId", "RoleDefinitions"],
  ["reusableSettingId", "ReusablePolicySettings"], ["reusablePolicySettingId", "ReusablePolicySettings"],
])

function referenceCollection(type: IntuneType, path: string, key: string, parent: Item): string | undefined {
  if (type.folder === "AppleAutomatedEnrollment" && path === "enrollmentProfiles.enrollmentTimeAzureAdGroupIds") return "groups"
  if (path === "assignments.target.groupId") return "groups"
  let folder = fields.get(key)
  if (type.folder === "MicrosoftTunnelSites" && path === "microsoftTunnelConfiguration.id") folder = "MicrosoftTunnelConfigurations"
  if (path === "categories.id") folder = "AppCategories"
  if (path === "relationships.targetId") folder = "Apps"
  if (key === "value" && parent["@odata.type"] === "#microsoft.graph.deviceManagementConfigurationReferenceSettingValue") folder = "ReusablePolicySettings"
  if (type.folder === "ConditionalAccessPolicies") {
    if (path === "conditions.locations.includeLocations" || path === "conditions.locations.excludeLocations") folder = "NamedLocations"
    if (path === "grantControls.authenticationStrength.id") folder = "AuthenticationStrengths"
  }
  return folder ? typeForFolder(folder)?.path : undefined
}

interface Binding { targetId: string; reviewed: boolean }

/** Mappings belong to one restore run. A reviewed destination takes precedence over a later copy. */
export class RestoreMappings {
  private readonly bySource = new Map<string, Map<string, Binding>>()

  remember(collection: string, sourceId: string, targetId: string, reviewed = false): void {
    const source = sourceId.toLowerCase()
    const targets = this.bySource.get(source) ?? new Map<string, Binding>()
    if (reviewed || !targets.get(collection)?.reviewed) targets.set(collection, { targetId, reviewed })
    this.bySource.set(source, targets)
  }

  /** A verified object in one collection cannot satisfy a reference to another. */
  resolvedTargets(): (id: string, collection?: string) => boolean {
    const ids = new Map<string, Set<string>>()
    for (const targets of this.bySource.values()) {
      for (const [collection, { targetId }] of targets) {
        const id = targetId.toLowerCase()
        const collections = ids.get(id) ?? new Set<string>()
        collections.add(collection)
        ids.set(id, collections)
      }
    }
    return (id, collection) => {
      const collections = ids.get(id.toLowerCase())
      return collection ? collections?.has(collection) === true : Boolean(collections)
    }
  }

  apply(type: IntuneType, snapshot: Item): Item {
    if (!this.bySource.size) return snapshot
    const walk = (value: Json, path: string, key: string, parent: Item): Json => {
      if (Array.isArray(value)) return value.map(entry => walk(entry, path, key, parent))
      if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([child, entry]) =>
        [child, walk(entry, path ? `${path}.${child}` : child, child, value)]))
      if (typeof value !== "string" || !value) return value
      if (key === "bind" || key === "@odata.id" || key.endsWith("@odata.bind")) return this.bind(value, key)
      const targets = this.bySource.get(value.toLowerCase())
      if (!targets) return value
      // Policy sets can carry several types of payload. A group mapping is only for assignments.
      if (type.folder === "PolicySets" && path === "items.payloadId") {
        const payloads = [...targets].filter(([collection]) => collection !== "groups")
        return payloads.length === 1 ? payloads[0]![1].targetId : value
      }
      const collection = referenceCollection(type, path, key, parent)
      return collection ? targets.get(collection)?.targetId ?? value : value
    }
    return walk(snapshot, "", "", snapshot) as Item
  }

  private bind(value: string, key: string): string {
    // Replace only the final ID on a binding to the same Graph collection.
    const match = key === "bind" ? /^(filters)\('([^']+)'\)$/.exec(value)
      : /^https:\/\/graph\.microsoft\.com\/(?:beta|v1\.0)\/(.+?)(?:\/([a-zA-Z0-9_-]+)|\('([a-zA-Z0-9_-]+)'\))$/.exec(value)
    if (!match) return value
    const collection = key === "bind" ? typeForFolder("AssignmentFilters")!.path : match[1]!
    const id = match[2] ?? match[3]!
    const target = this.bySource.get(id.toLowerCase())?.get(collection)
    if (!target || collection === "groups") return value
    const start = value.lastIndexOf(id)
    return value.slice(0, start) + target.targetId + value.slice(start + id.length)
  }
}
