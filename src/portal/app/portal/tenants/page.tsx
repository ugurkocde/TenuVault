"use client"

import { useTenantAccess } from "@desktop/lib/tenant-access"
import { type UiKey, uiKnown, uiSource, useUiText } from "@desktop/lib/i18n"
import { AppMetadataRemovalNotice } from "~/components/tenants/app-metadata-removal-notice"
import { Link } from "react-router-dom"
import { BACKUP_SERVICES } from "@desktop/lib/backup-service"
import { ServiceBackupNotice } from "@desktop/components/ServiceBackupNotice"
import { useBackupProgress } from "~/contexts/BackupProgressContext"
import { trackBackup } from "@desktop/lib/backups"
import { RunBackupDialog } from "@desktop/components/RunBackupDialog"
import { useState, useEffect, useRef, Suspense, type MouseEvent as ReactMouseEvent } from "react"
import { useSearchParams } from "next/navigation"
import {
  Search,
  Plus,
  MoreVertical,
  Database,
  Download,
  RefreshCw,
  Tag,
  Globe,
  Grid3X3,
  List,
  Cloud,
  Pencil,
  Check,
  X,
  Loader2
} from "lucide-react"
import { cn } from "~/lib/utils"
import { useConfirm } from "~/components/ConfirmDialog"
import { Button } from "~/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu"
import { AddTenantModal, type TenantCredentials } from "~/components/tenants/add-tenant-modal-redesigned"
import { storageLabel } from "~/lib/storage-label"
import { backupButtonLabel } from "~/lib/backup-job-display"
import { BackupProgressModal } from "~/components/tenants/backup-progress-modal"
import { TagManagementModal } from "~/components/tenants/tag-management-modal"
import { useTenants, useTenantOperations, useTenantAzureSync, type Tenant } from "~/contexts/TenantContext"
import { nameAfterRefresh } from "~/lib/tenant-refresh"
import { useSchedules, formatWhen } from "@desktop/lib/schedules"
import { tenantPlanName, tenantLicense, tenantPlan, useLicense } from "@desktop/lib/license"
import { GatedButton } from "@desktop/components/PlanGate"
import { PlanBadge } from "@desktop/components/UpgradeNote"
import { allows, type Plan } from "../../../../shared/plans"
import { comparisonTypeText, LEGACY_COMPARISON_NOTICE, type ComparisonCoverageNotice } from "../../../../shared/intune/backup-read-coverage"
import { Badge } from "~/components/ui/badge"
import { Checkbox } from "~/components/ui/checkbox"
import {
  addTenantIds,
  hiddenSelectedCount,
  pruneSelection,
  removeTenantIds,
  toggleTenantId,
  visibleSelectionState,
} from "~/lib/tenant-selection"


const statusLabels: Record<string, UiKey> = { healthy: uiSource("tenants.healthy"), warning: uiSource("common.warningInline"), critical: uiSource("common.criticalInline") }

// Inner component that uses useSearchParams
/** A count read from Microsoft Graph, or n/a when Graph could not read it: never a made-up zero. */
function GraphCount({ value }: { value: number | null | undefined }) {
  const ui = useUiText()
  return typeof value === "number" ? <>{value}</> : <span title={ui("tenants.microsoftGraphCouldNotRead")}>{ui("tenants.nA")}</span>
}

function TenantBackupLinks({ tenant }: { tenant: Tenant }) {
  const ui = useUiText()
  const tenantId = tenant.credentials?.tenantId
  if (!tenantId) return null
  return <div className="flex flex-wrap gap-2" role="group" aria-label={ui("tenants.backupServicesForTenantName", { tenantName: tenant.name })} data-no-select>
    {BACKUP_SERVICES.map(service => <Link key={service.id}
      to={`/portal/backup?service=${service.id}&tenant=${encodeURIComponent(tenantId)}`}
      className="rounded-lg border border-border px-2 py-1 text-xs text-blue-700 hover:underline"
      aria-label={ui("tenants.viewServiceLabelBackupsFor", { serviceLabel: uiKnown(service.label), tenantName: tenant.name })}>{uiKnown(service.label)}</Link>)}
  </div>
}

function TenantsPageContent() {
  const ui = useUiText()
  const { confirm, confirmDialog } = useConfirm()
  const { schedules, error: schedulesError } = useSchedules()
  const { status: licenseStatus } = useLicense()
  // Cross tenant views and bulk actions are part of MSP.
  // The highest plan among licensed tenants decides whether these buttons act or explain here; the main process then checks MSP on every tenant a bulk run touches.
  const portfolioPlan: Plan | null = !licenseStatus ? null
    : licenseStatus.tenants.some((t) => t.entitled && t.plan === "msp") ? "msp"
    : licenseStatus.tenants.some((t) => t.entitled && t.plan === "pro") ? "pro" : "community"
  const [driftByTenant, setDriftByTenant] = useState<Record<string, ({ total: number; critical: number } & ComparisonCoverageNotice) | { error: string }>>({})
  const [checkingDrift, setCheckingDrift] = useState(false)
  const searchParams = useSearchParams()
  const [searchQuery, setSearchQuery] = useState("")
  const [selectedTenants, setSelectedTenants] = useState<number[]>([])
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid")
  const [showAddTenantModal, setShowAddTenantModal] = useState(searchParams.get("connect") === "1")
  const [showTagModal, setShowTagModal] = useState(false)
  const [tagModalTenant, setTagModalTenant] = useState<Tenant | null>(null)

  // Use context hooks
  const tenants = useTenants()
  const { forTenant } = useTenantAccess(tenants.map(t => t.credentials?.tenantId ?? ""))
  const backupDenied = (t: Tenant) => forTenant(t.credentials?.tenantId, "backup.run")
  const bulkDenied = tenants.filter(t => selectedTenants.includes(t.id)).map(backupDenied).find(Boolean)
  // The name a refresh must preserve is the one the tenant has when it finishes, which may
  // be a rename made while the fetch was in flight.
  const tenantsRef = useRef(tenants)
  useEffect(() => { tenantsRef.current = tenants }, [tenants])
  const { addJob, activeJobs } = useBackupProgress()
  const backupJobFor = (tenant: Tenant) => activeJobs.find((job) => !job.isComplete && tenant.credentials && job.tenantId.toLowerCase() === tenant.credentials.tenantId.toLowerCase())
  // A tracked backup started from another page counts too, even before this tenant's sync status catches up.
  const backupPending = (tenant: Tenant) => tenant.syncStatus === "pending" || backupJobFor(tenant) !== undefined
  const { addTenant, updateTenant, deleteTenant: deleteTenantFromContext, getTenant } = useTenantOperations()
  const { loadTenantFromAzure, syncTenantToAzureDirect } = useTenantAzureSync()
  const [editingTenantId, setEditingTenantId] = useState<number | null>(null)
  const [editingTenantName, setEditingTenantName] = useState("")
  const [showProgressModal, setShowProgressModal] = useState(false)
  const [backupJobId, setBackupJobId] = useState<string | null>(null)
  const [backupTenant, setBackupTenant] = useState<Tenant | null>(null)
  const [savedTenants, setSavedTenants] = useState<Set<number>>(new Set())
  const savedTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>())
  const [isBulkBackup, setIsBulkBackup] = useState(false)

  useEffect(() => {
    const timers = savedTimers.current
    return () => {
      timers.forEach(clearTimeout)
      timers.clear()
    }
  }, [])

  // Get all unique tags from tenants
  const allTenantTags = Array.from(
    new Set(tenants.flatMap(t => t.tags || []))
  ).sort()

  const filteredTenants = tenants.filter((tenant) => {
    const matchesSearch = tenant.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
                         tenant.domain.toLowerCase().includes(searchQuery.toLowerCase())
    return matchesSearch
  })

  const toggleTenantSelection = (id: number) => {
    setSelectedTenants(prev => toggleTenantId(prev, id))
  }

  const filteredTenantIds = filteredTenants.map(t => t.id)
  // The tenant being renamed is frozen for selection, including via select
  // all, matching its disabled checkbox.
  const selectableTenantIds = editingTenantId === null
    ? filteredTenantIds
    : filteredTenantIds.filter(id => id !== editingTenantId)
  const visibleSelection = visibleSelectionState(selectedTenants, selectableTenantIds)
  const hiddenSelected = hiddenSelectedCount(selectedTenants, filteredTenantIds)

  // Select all only ever adds or removes the tenants the search shows, so a
  // selection built under another search is never silently dropped.
  const toggleVisibleSelection = () => {
    setSelectedTenants(prev =>
      visibleSelection === "all"
        ? removeTenantIds(prev, selectableTenantIds)
        : addTenantIds(prev, selectableTenantIds)
    )
  }

  const selectAllRef = useRef<HTMLButtonElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const clearSelection = () => setSelectedTenants([])
  // The action group unmounts when the selection empties; land focus on the
  // always present select all box instead of dropping it to the body. When
  // the search matches nothing that box is disabled, so focus the search.
  const focusSelectionFallback = () => {
    if (selectAllRef.current && !selectAllRef.current.disabled) selectAllRef.current.focus()
    else searchInputRef.current?.focus()
  }
  const clearSelectionFromBar = () => {
    clearSelection()
    focusSelectionFallback()
  }

  // Clicking a card or row outside its controls toggles its selection.
  // Action containers opt out with data-no-select because a disabled button
  // takes no pointer events, so its clicks would land on the surface instead.
  const toggleFromSurface = (event: ReactMouseEvent, tenant: Tenant) => {
    if (editingTenantId === tenant.id) return
    if ((event.target as HTMLElement).closest("button, a, input, select, textarea, [role='menu'], [role='dialog'], [data-no-select]")) return
    toggleTenantSelection(tenant.id)
  }

  // A deleted or otherwise removed tenant leaves the selection with it.
  useEffect(() => {
    setSelectedTenants(prev => {
      const next = pruneSelection(prev, tenants.map(t => t.id))
      return next.length === prev.length ? prev : next
    })
  }, [tenants])

  // Escape clears the selection, unless a field, menu or dialog owns the key.
  useEffect(() => {
    if (selectedTenants.length === 0) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      if ((event.target as HTMLElement).closest?.("input, textarea, select, [contenteditable='true'], [role='menu'], [role='dialog']")) return
      // Clearing unmounts the bar actions; if one of them holds focus, move
      // it to a control that survives instead of dropping it to the body.
      const active = document.activeElement as HTMLElement | null
      const focusInsideBar = Boolean(active?.closest?.("[data-selection-bar]")) && active !== selectAllRef.current
      setSelectedTenants([])
      if (focusInsideBar) focusSelectionFallback()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [selectedTenants.length])

  const clearSavedConfirmation = (tenantId: number) => {
    clearTimeout(savedTimers.current.get(tenantId))
    savedTimers.current.delete(tenantId)
    setSavedTenants(prev => {
      const next = new Set(prev)
      next.delete(tenantId)
      return next
    })
  }

  const startEditingTenant = (tenant: Tenant) => {
    clearSavedConfirmation(tenant.id)
    setEditingTenantId(tenant.id)
    setEditingTenantName(tenant.name)
  }

  const saveTenantName = () => {
    const tenantId = editingTenantId
    const name = editingTenantName.trim()
    const tenant = tenantId !== null ? getTenant(tenantId) : undefined
    if (tenant && name && name !== tenant.name) {
      clearSavedConfirmation(tenant.id)
      updateTenant(tenant.id, { name })
      setSavedTenants(prev => new Set(prev).add(tenant.id))
      savedTimers.current.set(tenant.id, setTimeout(() => {
        savedTimers.current.delete(tenant.id)
        setSavedTenants(prev => {
          const next = new Set(prev)
          next.delete(tenant.id)
          return next
        })
      }, 2000))
    }
    setEditingTenantId(null)
    setEditingTenantName("")
  }

  const cancelEditingTenant = () => {
    setEditingTenantId(null)
    setEditingTenantName("")
  }

  const deleteTenant = async (tenantId: number) => {
    const name = getTenant(tenantId)?.name ?? ui("common.thisTenant")
    const shouldDelete = await confirm({ title: ui("tenants.removeNameFromTenuvault", { name }), description: ui("tenants.thisSignsYouOutOf"), confirmLabel: ui("tenants.removeTenant"), destructive: true })

    if (shouldDelete) {
      // The desktop tenant store releases the license, sign-in and schedule; backups are kept
      deleteTenantFromContext(tenantId)
      setSelectedTenants(prev => removeTenantIds(prev, [tenantId]))
    }
  }

  const openTagManagement = (tenant: Tenant) => {
    setTagModalTenant(tenant)
    setShowTagModal(true)
  }

  const handleTagsUpdate = async (tags: string[]) => {
    if (tagModalTenant) {
      // Update locally
      updateTenant(tagModalTenant.id, { tags })
    }
  }

  const handleBulkTagUpdate = () => {
    if (selectedTenants.length === 0) return

    // For bulk operations, we'll use the first selected tenant as a template
    const firstSelectedTenant = tenants.find(t => t.id === selectedTenants[0])
    if (firstSelectedTenant) {
      setTagModalTenant({
        ...firstSelectedTenant,
        name: ui("tenants.totalTenants", { total: selectedTenants.length }),
        id: -1 // Special ID to indicate bulk operation
      } as Tenant)
      setShowTagModal(true)
    }
  }

  const handleBulkTagsSave = (tags: string[]) => {
    if (tagModalTenant?.id === -1) {
      // Bulk operation
      selectedTenants.forEach(tenantId => {
        updateTenant(tenantId, { tags })
      })
      setSelectedTenants([])
    } else {
      handleTagsUpdate(tags)
    }
  }

  const handleBulkBackup = async () => {
    if (selectedTenants.length === 0) return

    const selectedTenantObjects = tenants.filter(t => selectedTenants.includes(t.id))

    // Confirm with user
    const shouldBackup = await confirm({ title: ui("tenants.startBackups"), description: ui("tenants.areYouSureYouWant", { count: selectedTenants.length }), confirmLabel: ui("common.startBackup") })

    if (!shouldBackup) return

    // Set bulk backup flag to prevent modal from showing
    setIsBulkBackup(true)

    // Only tenants that can start a backup take part, and every call names all of them so the
    // main process checks MSP on each one before the first job starts.
    const eligible = selectedTenantObjects.filter((tenant) => {
      if (!tenant.credentials?.tenantId || !tenant.resources?.storageAccountName) {
        console.warn(`Skipping tenant ${tenant.name}: missing credentials or resources`)
        return false
      }
      return true
    })
    const bulkTenantIds = eligible.map((tenant) => tenant.credentials!.tenantId)

    let refused = false
    for (const tenant of eligible) {
      try {
        await triggerBackup(tenant, bulkTenantIds)
      } catch (error) {
        console.error(`Failed to backup tenant ${tenant.name}:`, error)
        // A plan refusal applies to the whole bulk run, so nothing further starts.
        if (typeof (error as { upgrade?: unknown })?.upgrade === "string") {
          refused = true
          alert(error instanceof Error ? error.message : ui("tenants.thisBulkBackupNeedsThe"))
          break
        }
      }

      // Add small delay between requests to avoid overwhelming the API
      await new Promise(resolve => setTimeout(resolve, 500))
    }

    // Keep the selection after a plan refusal so it can be retried once the plans cover it.
    if (!refused) setSelectedTenants([])
    setIsBulkBackup(false)
  }

  // Compares each tenant's two newest complete backups, one tenant at a time. Every call names
  // all checked tenants so the main process checks MSP on each one before the first check runs.
  const checkAllDrift = async () => {
    setCheckingDrift(true)
    try {
      const eligible = tenants.flatMap((tenant) => {
        const tenantId = tenant.credentials?.tenantId?.toLowerCase()
        return tenantId && tenant.resources?.storageAccountName ? [{ tenant, tenantId }] : []
      })
      const bulkTenantIds = eligible.map(({ tenant }) => tenant.credentials!.tenantId)
      for (const { tenant, tenantId } of eligible) {
        try {
          const response = await fetch("/api/detect-drifts", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...tenant.credentials,
              storageAccountName: tenant.resources!.storageAccountName,
              bulk: true,
              targetTenants: bulkTenantIds.filter((id) => id.toLowerCase() !== tenantId).map((id) => ({ tenantId: id })),
            }),
          })
          const data = await response.json()
          // A plan refusal applies to the whole run, so no further tenant is checked.
          if (response.status === 402 && typeof data.upgrade === "string") {
            setDriftByTenant((current) => ({ ...current, [tenantId]: { error: data.error ?? ui("tenants.driftCheckFailed") } }))
            alert((data.error as string | undefined) ?? ui("tenants.checkingDriftAcrossTenantsNeeds"))
            break
          }
          setDriftByTenant((current) => ({
            ...current,
            [tenantId]: response.ok ? {
              total: data.summary?.total ?? 0,
              critical: data.summary?.critical ?? 0,
              unknownTypes: data.unknownTypes,
              legacyReadFailure: data.legacyReadFailure,
            } : { error: data.error ?? ui("tenants.driftCheckFailed") },
          }))
        } catch (error) {
          setDriftByTenant((current) => ({ ...current, [tenantId]: { error: error instanceof Error ? error.message : ui("tenants.driftCheckFailed") } }))
        }
      }
    } finally {
      setCheckingDrift(false)
    }
  }

  // A bulk run passes every tenant it touches, so each call names the others in targetTenants.
  const triggerBackup = async (tenant: Tenant, bulkTenantIds?: string[]): Promise<void> => {
    if (!tenant.credentials || !tenant.resources?.storageAccountName) {

      return Promise.reject(new Error(ui("tenants.backupStorageIsNotConfigured")))
    }

    updateTenant(tenant.id, { syncStatus: "pending" })
    try {
      const response = await fetch("/api/backup/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tenantId: tenant.credentials.tenantId,
          appId: tenant.credentials.appId,
          clientSecret: tenant.credentials.clientSecret,
          storageAccountName: tenant.resources.storageAccountName,
          ...(bulkTenantIds ? {
            bulk: true,
            targetTenants: bulkTenantIds.filter((id) => id.toLowerCase() !== tenant.credentials!.tenantId.toLowerCase()).map((tenantId) => ({ tenantId })),
          } : {}),
        }),
      })
      const data = await response.json()
      if (!response.ok || typeof data.jobId !== "string" || !data.jobId) {
        const failure = new Error(data.error || ui("tenants.failedToStartTheBackup")) as Error & { upgrade?: unknown }
        failure.upgrade = data.upgrade
        throw failure
      }

      trackBackup(tenant, data.jobId, addJob, { status: typeof data.status === "string" ? data.status : undefined })
    } catch (error) {
      console.error("Error starting backup:", error)
      updateTenant(tenant.id, { syncStatus: "error" })
      throw error
    }
  }

  // A single tenant's backup asks what to back up; bulk backups use each tenant's saved choice.
  const [scopeTenant, setScopeTenant] = useState<Tenant | null>(null)
  const chooseBackup = (tenant: Tenant) => {
    if (!tenant.credentials || !tenant.resources?.storageAccountName) {
      alert(ui("common.chooseWhereBackupsForThis"))
      return
    }
    setScopeTenant(tenant)
  }
  const backupStarted = (tenant: Tenant, jobId: string, status?: string) => {
    updateTenant(tenant.id, { syncStatus: "pending" })
    trackBackup(tenant, jobId, addJob, { status })
    setBackupJobId(jobId)
    setBackupTenant(tenant)
    setShowProgressModal(true)
  }

  /** Creates the profile for a tenant the admin just connected (signed in, storage chosen). */
  const handleTenantAdded = async (credentials: TenantCredentials) => {
    setShowAddTenantModal(false)
    const resourceLocation = credentials.resourceGroupLocation ?? ""
      const newTenant: Tenant = {
      id: Date.now(),
      name: credentials.displayName || "New tenant", // i18n-ignore: stored tenant name
      domain: "",
      status: "healthy",
      lastBackup: "",
      configCount: 0,
      storageUsed: "",
      client: "",
      license: "",
      region: resourceLocation ? formatAzureRegion(resourceLocation) : "",
      tags: [],
      users: 0,
      devices: 0,
      complianceRate: 0,
      industry: "",
      environment: "",
      lastSync: new Date().toISOString(),
      syncStatus: "idle",
      policies: {
        compliance: 0,
        configuration: 0,
        apps: 0,
      },
      credentials: { tenantId: credentials.tenantId, appId: credentials.appId, clientSecret: credentials.clientSecret },
      resources: {
        subscriptionId: credentials.subscriptionId ?? "",
        subscriptionName: "",
        resourceGroupName: credentials.resourceGroupName ?? "",
        storageAccountName: credentials.storageAccountName ?? "",
        automationAccountName: "",
        resourceGroupLocation: resourceLocation,
      },
      isLoading: true,
    }

    // Add to tenants list
    addTenant(newTenant)

    // Try to load metadata from Azure if it exists
    let finalName = credentials.displayName || "New Tenant" // i18n-ignore: stored placeholder that nameAfterRefresh compares
    // Restored fields go into the sync below too, so it never overwrites them with empty values.
    let restored: Partial<Tenant> = {}
    try {
      const metadata = await loadTenantFromAzure(credentials, credentials.storageAccountName ?? "")
      if (metadata) {
        console.log("Found existing metadata, updating tenant with restored data...")
        // Prioritize custom name from metadata
        finalName = metadata.customName || credentials.displayName || "New Tenant" // i18n-ignore: stored placeholder that nameAfterRefresh compares
        restored = {
          name: finalName,
          domain: metadata.domain || newTenant.domain,
          tags: metadata.tags || newTenant.tags,
          environment: metadata.environment || newTenant.environment,
          license: metadata.license || newTenant.license,
          industry: metadata.industry || newTenant.industry,
          preferredRunbook: metadata.preferences?.preferredRunbook,
          region: metadata.azureResources?.resourceGroupLocation
            ? formatAzureRegion(metadata.azureResources.resourceGroupLocation)
            : newTenant.region,
          resources: metadata.azureResources?.resourceGroupLocation && newTenant.resources ? {
            ...newTenant.resources,
            resourceGroupLocation: metadata.azureResources.resourceGroupLocation
          } : newTenant.resources
        }
        updateTenant(newTenant.id, restored)
      } else {
        // No metadata found, use displayName from credentials
        updateTenant(newTenant.id, {
          name: finalName
        })
      }
    } catch (error) {
      console.error("Error loading metadata:", error)
      // On error, use displayName from credentials
      updateTenant(newTenant.id, {
        name: finalName
      })
    }

    // Fetch fresh data from Microsoft Graph
    // Create an updated tenant object with the final name
    const tenantWithCorrectName = {
      ...newTenant,
      ...restored,
      name: finalName
    }
    setTimeout(() => {
      refreshTenantData(tenantWithCorrectName)
    }, 500)

    // Save metadata to Azure Storage with the correct name
    console.log("Saving tenant metadata to Azure Storage...")
    void syncTenantToAzureDirect(tenantWithCorrectName).then(() => {
      console.log("✅ Metadata saved to Azure Storage")
    }).catch((error) => {
      console.error("Failed to save metadata:", error)
    })

  }

  const refreshTenantData = async (tenant: Tenant) => {
    if (!tenant.credentials) {
      console.error("No credentials available for tenant")
      return
    }

    // Set loading state
    updateTenant(tenant.id, { isLoading: true })

    try {
      const response = await fetch("/api/fetch-tenant-details", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          tenantId: tenant.credentials.tenantId,
          appId: tenant.credentials.appId,
          clientSecret: tenant.credentials.clientSecret,
        }),
      })

      if (response.ok) {
        const details = await response.json()

        // Update tenant with fresh data. The name is decided from the latest state, so a
        // rename made while this fetch was in flight is kept instead of reverted.
        const latest = tenantsRef.current.find((entry) => entry.id === tenant.id) ?? tenant
        // A count Graph could not read arrives as null and keeps the value shown before.
        const stats = details.statistics
        const policies = stats.policies
        const kept = <T,>(value: T | null | undefined, previous: T): T => value ?? previous
        updateTenant(tenant.id, {
          name: nameAfterRefresh(latest.name, details.organization.displayName),
          domain: details.organization.primaryDomain,
          organizationId: details.organization.id,
          users: kept(stats.userCount, latest.users),
          devices: kept(stats.deviceCount, latest.devices),
          complianceRate: kept(stats.complianceRate, latest.complianceRate),
          configCount: kept(policies.total, latest.configCount),
          policies: {
            ...latest.policies,
            compliance: kept(policies.compliancePolicies, latest.policies?.compliance),
            configuration: policies.deviceConfigurations !== null && policies.configurationPolicies !== null
              ? policies.deviceConfigurations + policies.configurationPolicies
              : latest.policies?.configuration,
            apps: kept(policies.appProtectionPolicies, latest.policies?.apps),
            deviceConfigurations: kept(policies.deviceConfigurations, latest.policies?.deviceConfigurations),
            configurationPolicies: kept(policies.configurationPolicies, latest.policies?.configurationPolicies),
            appProtectionPolicies: kept(policies.appProtectionPolicies, latest.policies?.appProtectionPolicies),
          },
          lastSync: new Date().toISOString(),
          syncStatus: "success",
          isLoading: false
        })
      } else {
        throw new Error(ui("tenants.failedToFetchTenantDetails"))
      }
    } catch (error) {
      console.error("Error refreshing tenant data:", error)
      // Update tenant to show error state
      updateTenant(tenant.id, {
        isLoading: false,
        syncStatus: "error"
      })
    }
  }

  const getRelativeTime = (dateString: string) => {
    const date = new Date(dateString)
    if (!dateString || !Number.isFinite(date.getTime())) return ui("common.never")
    const now = new Date()
    const diffInHours = Math.floor((now.getTime() - date.getTime()) / (1000 * 60 * 60))

    if (diffInHours < 1) return ui("common.justNow")
    if (diffInHours < 24) return ui("common.hoursHAgo", { hours: diffInHours })
    if (diffInHours < 48) return ui("tenants.yesterday")
    return ui("common.daysDAgo", { days: Math.floor(diffInHours / 24) })
  }

  const getTagColor = (tag: string): any => {
    const tagColorMap: Record<string, string> = {
      Production: "green",
      Development: "yellow",
      Testing: "orange",
      Staging: "blue",
      Critical: "destructive",
      Priority: "purple",
      Pilot: "pink",
      Legacy: "gray",
      Migration: "blue",
      Compliance: "purple",
      GDPR: "purple",
      HIPAA: "purple",
      SOC2: "purple",
      ISO27001: "purple",
    }
    return (tagColorMap[tag] || "gray") as any
  }

  const getTagBadgeColor = (tag: string) => {
    const colorMap: Record<string, string> = {
      Production: "bg-green-100 text-green-700 border-green-200",
      Development: "bg-yellow-100 text-yellow-700 border-yellow-200",
      Testing: "bg-orange-100 text-orange-700 border-orange-200",
      Staging: "bg-blue-100 text-blue-700 border-blue-200",
      Critical: "bg-red-100 text-red-700 border-red-200",
      Priority: "bg-purple-100 text-purple-700 border-purple-200",
      Pilot: "bg-pink-100 text-pink-700 border-pink-200",
      Legacy: "bg-gray-100 text-gray-700 border-gray-200",
      Migration: "bg-blue-100 text-blue-700 border-blue-200",
      Compliance: "bg-purple-100 text-purple-700 border-purple-200",
      GDPR: "bg-purple-100 text-purple-700 border-purple-200",
      HIPAA: "bg-purple-100 text-purple-700 border-purple-200",
      SOC2: "bg-purple-100 text-purple-700 border-purple-200",
      ISO27001: "bg-purple-100 text-purple-700 border-purple-200",
    }
    return colorMap[tag] || "bg-gray-100 text-gray-700 border-gray-200"
  }

  const getInitials = (name: string) => {
    return name
      .split(' ')
      .map(word => word[0])
      .join('')
      .toUpperCase()
      .slice(0, 2)
  }


  const formatAzureRegion = (region: string) => {
    // Format Azure region names to be more readable
    const regionMap: Record<string, string> = {
      "westeurope": "EU West", "northeurope": "EU North", "eastus": "US East", "eastus2": "US East 2", "westus": "US West", // i18n-ignore: stored region name, shown through uiKnown
      "westus2": "US West 2", "centralus": "US Central", "uksouth": "UK South", "ukwest": "UK West", "australiaeast": "Australia East", // i18n-ignore: stored region name, shown through uiKnown
      "southeastasia": "Southeast Asia", "eastasia": "East Asia", "japaneast": "Japan East", "japanwest": "Japan West", "canadacentral": "Canada Central", // i18n-ignore: stored region name, shown through uiKnown
      "canadaeast": "Canada East", "germanywestcentral": "Germany West", "francecentral": "France Central", "norwayeast": "Norway East", "switzerlandnorth": "Switzerland North", // i18n-ignore: stored region name, shown through uiKnown
      "brazilsouth": "Brazil South", "southafricanorth": "South Africa North", "uaenorth": "UAE North", "centralindia": "India Central", "koreacentral": "Korea Central", // i18n-ignore: stored region name, shown through uiKnown
    }
    return regionMap[region.toLowerCase()] || region
  }

  return (
    <div className="p-8 space-y-8">
      {confirmDialog}
      {/* Header */}
      <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h1 className="text-4xl font-medium tracking-tight text-gray-900">{ui("tenants.tenantManagement")}</h1>
          <p className="mt-2 text-base text-gray-500">{ui("tenants.manageAndMonitorYourMicrosoft")}</p>
        </div>
        <div className="flex gap-3">
          <Button
            size="lg"
            className="bg-coral-600 text-white hover:bg-coral-700"
            onClick={() => setShowAddTenantModal(true)}
          >
            <Plus className="h-4 w-4" />
            {ui("common.connectTenant")}
          </Button>
        </div>
      </div>

      {/* Search Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center gap-3">
        <div className="flex-1 relative">
          <Search className="absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400" />
          <input
            ref={searchInputRef}
            type="text"
            aria-label={ui("tenants.searchTenants")} placeholder={ui("tenants.searchByNameOrDomain")}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="h-11 w-full rounded-full border border-gray-200 bg-white pl-11 pr-4 text-sm placeholder:text-gray-400 focus:outline-none focus:border-blue-500 transition-colors"
          />
        </div>
        <div className="flex items-center gap-1 self-start rounded-full bg-white p-1">
          <Button
            variant="ghost"
            size="icon"
            aria-label={ui("tenants.gridView")} aria-pressed={viewMode === "grid"}
            onClick={() => setViewMode("grid")}
            className={cn(
              "size-9",
              viewMode === "grid" ? "bg-primary text-primary-foreground hover:bg-primary hover:text-primary-foreground" : "text-gray-500"
            )}
          >
            <Grid3X3 className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label={ui("tenants.listView")} aria-pressed={viewMode === "list"}
            onClick={() => setViewMode("list")}
            className={cn(
              "size-9",
              viewMode === "list" ? "bg-primary text-primary-foreground hover:bg-primary hover:text-primary-foreground" : "text-gray-500"
            )}
          >
            <List className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* Selection bar: always present at one height, so selecting the first
          tenant never pushes the results down. The blue utilities below are
          the theme tokens: desktop.css renders them coral and carries their
          dark overrides, which the literal coral classes do not have. */}
      {tenants.length > 0 && (
        <div
          data-selection-bar
          className={cn(
            // Below xl the actions wrap under the count, so the reserved
            // height covers two rows there and one row from xl up.
            "flex min-h-[104px] flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-3xl px-4 py-2 transition-colors duration-150 motion-reduce:transition-none xl:min-h-[60px]",
            selectedTenants.length > 0 ? "bg-blue-50" : "bg-white"
          )}
        >
          <div
            className="flex min-h-9 cursor-pointer items-center gap-2.5"
            onClick={(e) => {
              if ((e.target as HTMLElement).closest("button")) return
              if (filteredTenants.length > 0) toggleVisibleSelection()
            }}
          >
            <Checkbox
              ref={selectAllRef}
              aria-label={ui("tenants.selectAllMatchingTenants")}
              checked={visibleSelection === "all" ? true : visibleSelection === "some" ? "indeterminate" : false}
              indeterminate={visibleSelection === "some"}
              onCheckedChange={toggleVisibleSelection}
              disabled={filteredTenants.length === 0}
              className="h-5 w-5 rounded-md data-[state=indeterminate]:border-coral-600 data-[state=indeterminate]:bg-coral-600 data-[state=indeterminate]:text-white"
            />
            <span aria-live="polite" className="text-sm">
              {selectedTenants.length > 0 ? (
                <>
                  <span className="font-medium text-blue-800">
                    {ui("tenants.countTenantsSelected", { count: selectedTenants.length })}
                  </span>
                  {hiddenSelected > 0 && (
                    <span className="font-normal text-blue-800">
                      {" "}{ui("tenants.hiddenSelectedNotShownBy", { hiddenSelected })}
                    </span>
                  )}
                </>
              ) : (
                <span className="text-gray-500">
                  {ui("tenants.selectTenantsToBackUp")}
                  {portfolioPlan !== null && !allows(portfolioPlan, "bulkActions") && (
                    <span className="ml-2 inline-flex items-center gap-1.5 text-xs">{ui("tenants.backingUpSeveralAtOnce")}<PlanBadge feature="bulkActions" /></span>
                  )}
                </span>
              )}
            </span>
          </div>
          {selectedTenants.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={clearSelectionFromBar}
                title={ui("tenants.clearSelectionEsc")}
                className="text-blue-800 hover:bg-gray-100"
              >
                <X className="h-4 w-4 mr-1" />
                {ui("common.clear")}
              </Button>
              <GatedButton
                feature="bulkActions"
                plan={portfolioPlan}
                size="sm"
                className="bg-coral-600 text-white hover:bg-coral-700"
                onClick={handleBulkBackup}
                title={bulkDenied} disabled={!!bulkDenied || isBulkBackup}
              >
                <Download className="h-4 w-4 mr-1" />
                {ui("tenants.backupSelected")}
              </GatedButton>
              <Button
                size="sm"
                onClick={handleBulkTagUpdate}
              >
                <Tag className="h-4 w-4 mr-1" />
                {ui("tenants.tagSelected")}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Tenant Grid/List View */}
      {filteredTenants.length === 0 ? (
        <div className="flex flex-col items-center rounded-3xl bg-white px-6 py-16 text-center">
          <div className="mb-5 flex h-16 w-16 items-center justify-center rounded-full bg-gray-100">
            <Database className="h-7 w-7 text-gray-500" />
          </div>
          <h3 className="text-xl font-medium tracking-tight text-gray-900 mb-2">{tenants.length ? ui("tenants.noMatchingTenants") : ui("tenants.noTenantsConfigured")}</h3>
          <p className="text-gray-500">{tenants.length ? ui("tenants.tryADifferentNameOr") : ui("tenants.getStartedByConnectingYour")}</p>
          {tenants.length > 0 && <Button className="mt-6" onClick={() => setSearchQuery("")}>{ui("common.clearSearch")}</Button>}
        </div>
      ) : viewMode === "grid" ? (
      <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-6">
        {filteredTenants.map((tenant) => (
          <div
            key={tenant.id}
            data-tenant-card={tenant.id}
            data-selected={selectedTenants.includes(tenant.id) || undefined}
            onClick={(e) => toggleFromSurface(e, tenant)}
            className={cn(
              "group relative bg-white rounded-3xl border overflow-hidden cursor-pointer transition-[background-color,border-color,box-shadow] duration-150 motion-reduce:transition-none",
              selectedTenants.includes(tenant.id)
                ? "border-blue-200 bg-blue-50/50 ring-2 ring-blue-500/70"
                : "border-transparent hover:border-gray-200"
            )}
          >
            <div
              className="flex min-h-10 items-center gap-2.5 px-6 pt-4 text-[13px]"
              onClick={(e) => {
                e.stopPropagation()
                if (editingTenantId === tenant.id) return
                if ((e.target as HTMLElement).closest("button")) return
                toggleTenantSelection(tenant.id)
              }}
            >
              <Checkbox
                aria-label={ui("tenants.selectTenantName", { tenantName: tenant.name })}
                checked={selectedTenants.includes(tenant.id)}
                onCheckedChange={() => toggleTenantSelection(tenant.id)}
                disabled={editingTenantId === tenant.id}
                className="h-5 w-5 rounded-md"
              />
              <span className={selectedTenants.includes(tenant.id) ? "font-medium text-blue-700" : "text-gray-500"}>
                {selectedTenants.includes(tenant.id) ? ui("common.selected") : ui("common.selectTenant")}
              </span>
            </div>
            {/* Status dot */}
            <div title={uiKnown(statusLabels[tenant.status] ?? tenant.status)} className={cn(
              "absolute top-6 right-6 h-2 w-2 rounded-full",
              tenant.status === "healthy" && "bg-green-500",
              tenant.status === "warning" && "bg-amber-500",
              tenant.status === "critical" && "bg-red-500"
            )} />

            <div className="px-6 pb-6 pt-4">
              {/* Header */}
              <div className="flex items-start justify-between mb-4">
                <div className="flex items-start gap-4">
                  <div className="h-12 w-12 shrink-0 rounded-full flex items-center justify-center font-medium text-base bg-primary text-primary-foreground">
                    {getInitials(tenant.name)}
                  </div>
                  <div className="flex-1">
                    {editingTenantId === tenant.id ? (
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          value={editingTenantName}
                          onChange={(e) => setEditingTenantName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') saveTenantName()
                            if (e.key === 'Escape') cancelEditingTenant()
                          }}
                          className="flex-1 px-3 py-1 text-lg font-medium border border-gray-300 rounded-full focus:outline-none focus:border-blue-500"
                          autoFocus
                          onClick={(e) => e.stopPropagation()}
                        />
                        <Button aria-label={ui("tenants.saveTenantName")} title={ui("common.save")}
                          variant="ghost"
                          size="sm"
                          onClick={(e) => {
                            e.stopPropagation()
                            saveTenantName()
                          }}
                          className="h-7 w-7 p-0"
                        >
                          <Check className="h-4 w-4 text-green-600" />
                        </Button>
                        <Button aria-label={ui("tenants.cancelEditingTenantNameTenant", { tenantName: tenant.name })} title={ui("common.cancel")}
                          variant="ghost"
                          size="sm"
                          onClick={(e) => {
                            e.stopPropagation()
                            cancelEditingTenant()
                          }}
                          className="h-7 w-7 p-0"
                        >
                          <X className="h-4 w-4 text-red-600" />
                        </Button>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2">
                        <h3 className="font-medium tracking-tight text-gray-900 text-lg">
                          {tenant.isLoading ? (
                            <span className="flex items-center gap-2">
                              <Loader2 className="h-4 w-4 animate-spin" />
                              {ui("common.loading2")}
                            </span>
                          ) : (
                            <span className="flex items-center gap-2">
                              {tenant.name}
                              {savedTenants.has(tenant.id) && (
                                <span role="status" aria-live="polite" className="inline-flex items-center gap-1 text-xs font-normal text-green-700">
                                  <Check aria-hidden="true" className="h-3 w-3" />
                                  {ui("tenants.saved")}
                                </span>
                              )}
                            </span>
                          )}
                        </h3>
                        <Button aria-label={ui("tenants.renameTenantTenantName", { tenantName: tenant.name })}
                          variant="ghost"
                          size="sm"
                          onClick={(e) => {
                            e.stopPropagation()
                            startEditingTenant(tenant)
                          }}
                          className="h-6 w-6 p-0 opacity-100 transition-opacity"
                        >
                          <Pencil className="h-3 w-3" />
                        </Button>
                      </div>
                    )}
                    <div className="flex items-center gap-2 mt-1 text-sm text-gray-500">
                      <Globe className="h-3 w-3" />
                      <span>{tenant.isLoading ? ui("tenants.loading") : tenant.domain}</span>
                    </div>
                    {tenant.region && (
                      <div className="flex items-center gap-2 mt-2">
                        <span className="px-2.5 py-0.5 text-xs font-medium rounded-full border bg-white text-gray-700 border-gray-200">
                          {uiKnown(formatAzureRegion(tenant.region))}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button aria-label={ui("tenants.tenantActionsTenantName", { tenantName: tenant.name })}
                      variant="outline"
                      size="icon"
                      className="size-9 text-gray-500 hover:text-gray-700"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <MoreVertical className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
                    <DropdownMenuItem
                      onClick={(e) => {
                        e.stopPropagation()
                        startEditingTenant(tenant)
                      }}
                    >
                      <Pencil className="mr-2 h-4 w-4" />
                      {ui("tenants.editName")}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={(e) => {
                        e.stopPropagation()
                        openTagManagement(tenant)
                      }}
                    >
                      <Tag className="mr-2 h-4 w-4" />
                      {ui("tenants.manageTags")}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={(e) => {
                        e.stopPropagation()
                        deleteTenant(tenant.id)
                      }}
                      className="text-red-600 focus:text-red-600"
                    >
                      <X className="mr-2 h-4 w-4" />
                      {ui("tenants.deleteTenant")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>

              {/* Tags */}
              {tenant.tags && tenant.tags.length > 0 && (
                <div className="flex flex-wrap gap-1 mb-3">
                  {tenant.tags.slice(0, 3).map(tag => (
                    <Badge
                      key={tag}
                      variant={getTagColor(tag)}
                      className="text-xs"
                    >
                      {tag}
                    </Badge>
                  ))}
                  {tenant.tags.length > 3 && (
                    <Badge variant="outline" className="text-xs">
                      +{tenant.tags.length - 3}
                    </Badge>
                  )}
                </div>
              )}

              <div className="mb-4"><TenantBackupLinks tenant={tenant} /></div>
              <p className="mb-2 text-xs font-medium text-gray-500">{ui("tenants.liveIntuneCounts")}</p>
              <div className="grid grid-cols-2 gap-3 mb-4">
                <div className="flex flex-col justify-between gap-1 rounded-2xl bg-gray-50 p-4">
                  <span className="block text-xs text-gray-500">{ui("tenants.compliancePolicies")}</span>
                  <span className="mt-1 block text-2xl font-medium tracking-tight text-gray-900"><GraphCount value={tenant.policies.compliance} /></span>
                </div>
                <div className="flex flex-col justify-between gap-1 rounded-2xl bg-gray-50 p-4">
                  <span className="block text-xs text-gray-500">{ui("tenants.configurationProfiles")}</span>
                  <span className="mt-1 block text-2xl font-medium tracking-tight text-gray-900"><GraphCount value={tenant.policies.configuration} /></span>
                </div>
              </div>

              {/* Azure Resources (if available) */}
              {tenant.resources && (
                <div className="pt-1 mb-4">
                  <p className="text-xs font-medium text-gray-500 mb-2">{ui("common.backupStorage")}</p>
                  <div className="space-y-1 text-xs">
                    <div className="flex items-center gap-1">
                      <Database className="h-3 w-3 text-gray-400" />
                      <span className="text-gray-600 truncate">{storageLabel(tenant.resources.storageAccountName)}</span>
                    </div>
                    {tenant.resources.automationAccountName && (
                      <div className="flex items-center gap-1">
                        <Cloud className="h-3 w-3 text-gray-400" />
                        <span className="text-gray-600 truncate">{tenant.resources.automationAccountName}</span>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Sync Status */}
              <div className="flex items-center justify-between rounded-2xl bg-gray-50 px-4 py-3 mb-4">
                <div className="flex items-center gap-2">
                  <RefreshCw className={cn(
                    "h-4 w-4",
                    tenant.isLoading ? "animate-spin text-blue-600" :
                    tenant.syncStatus === "success" ? "text-green-600" :
                    tenant.syncStatus === "error" ? "text-red-600" : "text-gray-600"
                  )} />
                  <div>
                    <p className="text-sm font-medium text-gray-900">
                      {tenant.isLoading ? ui("tenants.syncing") : ui("tenants.lastSyncLastSync", { lastSync: getRelativeTime(tenant.lastSync) })}
                    </p>
                    <p className="text-xs text-gray-500">
                      {tenant.isLoading ? ui("tenants.fetchingLatestData") : schedulesError ? ui("tenants.automaticBackupsCouldNotBe") : (() => { const schedule = schedules.find(s => s.tenantId === tenant.credentials?.tenantId.toLowerCase()); return schedule?.enabled ? ui("tenants.nextBackupNextRunAt", { nextRunAt: formatWhen(schedule.nextRunAt, schedule.fallbackWeekday === undefined ? schedule.timeZone : undefined) }) : ui("tenants.automaticBackupsOff") })()}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {tenant.credentials && !tenant.isLoading && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={(e) => {
                        e.stopPropagation()
                        refreshTenantData(tenant)
                      }}
                      className="h-8 w-8 p-0 rounded-full"
                      title={ui("tenants.refreshData2")}
                    >
                      <RefreshCw className="h-3 w-3" />
                    </Button>
                  )}
                  <div className={cn(
                    "h-2 w-2 rounded-full",
                    tenant.isLoading ? "bg-blue-500 animate-pulse" :
                    tenant.syncStatus === "success" ? "bg-green-500" :
                    tenant.syncStatus === "error" ? "bg-red-500" : "bg-gray-400"
                  )} />
                </div>
              </div>


              {/* Actions */}
              <div className="flex gap-2" data-no-select>
                <Button
                  className="w-full bg-coral-600 text-white hover:bg-coral-700" title={backupDenied(tenant)}
                  onClick={(e) => {
                    e.stopPropagation()
                    chooseBackup(tenant)
                  }}
                  disabled={!!backupDenied(tenant) || backupPending(tenant) || tenant.isLoading}
                >
                  {backupPending(tenant) ? (
                    <>
                      <Loader2 className="h-4 w-4 mr-1 animate-spin" />
                      {backupButtonLabel(backupJobFor(tenant))}
                    </>
                  ) : (
                    <>
                      <Download className="h-4 w-4 mr-1" />
                      {ui("tenants.backupNow")}
                    </>
                  )}
                </Button>
              </div>
              {tenant.credentials && <div className="mt-3"><ServiceBackupNotice key={tenant.credentials.appId} tenantId={tenant.credentials.tenantId} showCoverage /><AppMetadataRemovalNotice tenantId={tenant.credentials.tenantId} /></div>}
            </div>
          </div>
        ))}
      </div>
      ) : (
        /* List View */
        <div className="rounded-3xl bg-white overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead className="border-b border-gray-100">
                <tr>
                  <th className="px-6 py-4 text-left text-xs font-medium text-gray-500">
                    <Checkbox
                      aria-label={ui("tenants.selectAllMatchingTenantsIn")}
                      checked={visibleSelection === "all" ? true : visibleSelection === "some" ? "indeterminate" : false}
                      indeterminate={visibleSelection === "some"}
                      onCheckedChange={toggleVisibleSelection}
                      disabled={filteredTenants.length === 0}
                      className="h-5 w-5 rounded-md data-[state=indeterminate]:border-coral-600 data-[state=indeterminate]:bg-coral-600 data-[state=indeterminate]:text-white"
                    />
                  </th>
                  <th className="px-6 py-4 text-left text-xs font-medium text-gray-500">
                    {ui("common.tenant")}
                  </th>
                  <th className="px-6 py-4 text-left text-xs font-medium text-gray-500">
                    {ui("common.status")}
                  </th>
                  <th className="px-6 py-4 text-left text-xs font-medium text-gray-500">
                    {ui("common.region")}
                  </th>
                  <th className="px-6 py-4 text-left text-xs font-medium text-gray-500">
                    {ui("common.policies")}
                  </th>
                  <th className="px-6 py-4 text-left text-xs font-medium text-gray-500">
                    {ui("tenants.tags")}
                  </th>
                  <th className="px-6 py-4 text-left text-xs font-medium text-gray-500">
                    {ui("tenants.lastBackup")}
                  </th>
                  <th className="px-6 py-4 text-left text-xs font-medium text-gray-500">
                    {ui("tenants.plan")}
                  </th>
                  <th className="px-6 py-4 text-left text-xs font-medium text-gray-500">
                    <span className="flex items-center gap-2">
                      {ui("common.drift")}
                      <GatedButton
                        feature="bulkActions"
                        plan={portfolioPlan}
                        size="sm"
                        variant="outline"
                        className="h-7 px-2 text-xs"
                        onClick={() => void checkAllDrift()}
                        disabled={checkingDrift}
                        title={ui("tenants.compareEachTenantsTwoLatest")}
                      >
                        {checkingDrift ? <Loader2 className="h-3 w-3 animate-spin" /> : ui("tenants.checkAll")}
                      </GatedButton>
                    </span>
                  </th>
                  <th className="px-6 py-4 text-left text-xs font-medium text-gray-500">
                    {ui("common.actions")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {filteredTenants.map((tenant) => (
                  <tr
                    key={tenant.id}
                    data-tenant-row={tenant.id}
                    data-selected={selectedTenants.includes(tenant.id) || undefined}
                    onClick={(e) => toggleFromSurface(e, tenant)}
                    className={cn(
                      "cursor-pointer transition-colors duration-150 hover:bg-gray-50 motion-reduce:transition-none",
                      selectedTenants.includes(tenant.id) && "bg-blue-50 hover:bg-blue-50/50"
                    )}
                  >
                    <td className="px-6 py-4 whitespace-nowrap">
                      <Checkbox
                        aria-label={ui("tenants.selectTenantName", { tenantName: tenant.name })}
                        checked={selectedTenants.includes(tenant.id)}
                        onCheckedChange={() => toggleTenantSelection(tenant.id)}
                        disabled={editingTenantId === tenant.id}
                        className="h-5 w-5 rounded-md"
                      />
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      <div className="flex items-center">
                        <div className="h-10 w-10 shrink-0 rounded-full flex items-center justify-center font-medium text-sm bg-primary text-primary-foreground">
                          {getInitials(tenant.name)}
                        </div>
                        <div className="ml-4">
                          <div className="flex items-center gap-2">
                            {editingTenantId === tenant.id ? (
                              <div className="flex items-center gap-2">
                                <input
                                  type="text"
                                  value={editingTenantName}
                                  onChange={(e) => setEditingTenantName(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') saveTenantName()
                                    if (e.key === 'Escape') cancelEditingTenant()
                                  }}
                                  className="px-3 py-1 text-sm font-medium border border-gray-300 rounded-full focus:outline-none focus:border-blue-500"
                                  autoFocus
                                />
                                <Button aria-label={ui("tenants.saveTenantName")} title={ui("common.save")}
                                  variant="ghost"
                                  size="sm"
                                  onClick={saveTenantName}
                                  className="h-6 w-6 p-0"
                                >
                                  <Check className="h-3 w-3 text-green-600" />
                                </Button>
                                <Button aria-label={ui("tenants.cancelEditingTenantNameTenant", { tenantName: tenant.name })} title={ui("common.cancel")}
                                  variant="ghost"
                                  size="sm"
                                  onClick={cancelEditingTenant}
                                  className="h-6 w-6 p-0"
                                >
                                  <X className="h-3 w-3 text-red-600" />
                                </Button>
                              </div>
                            ) : (
                              <div className="flex items-center gap-2">
                                <div className="text-sm font-medium text-gray-900">
                                  {tenant.isLoading ? (
                                    <span className="flex items-center gap-2">
                                      <Loader2 className="h-3 w-3 animate-spin" />
                                      {ui("common.loading2")}
                                    </span>
                                  ) : (
                                    <span className="flex items-center gap-2">
                                      {tenant.name}
                                      {savedTenants.has(tenant.id) && (
                                        <span role="status" aria-live="polite" className="inline-flex items-center gap-1 text-xs font-normal text-green-700">
                                          <Check aria-hidden="true" className="h-3 w-3" />
                                          {ui("tenants.saved")}
                                        </span>
                                      )}
                                    </span>
                                  )}
                                </div>
                                <Button aria-label={ui("tenants.renameTenantTenantName", { tenantName: tenant.name })}
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => startEditingTenant(tenant)}
                                  className="h-6 w-6 p-0 opacity-100"
                                >
                                  <Pencil className="h-3 w-3" />
                                </Button>
                              </div>
                            )}
                          </div>
                          <div className="text-sm text-gray-500">{tenant.domain}</div>
                        </div>
                      </div>
                      {tenant.credentials && <div className="mt-3 w-64 space-y-2 whitespace-normal"><TenantBackupLinks tenant={tenant} /><ServiceBackupNotice key={tenant.credentials.appId} tenantId={tenant.credentials.tenantId} showCoverage /><AppMetadataRemovalNotice tenantId={tenant.credentials.tenantId} /></div>}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      <span className={cn(
                        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium capitalize",
                        tenant.status === "healthy" && "bg-green-50 text-green-700",
                        tenant.status === "warning" && "bg-amber-50 text-amber-800",
                        tenant.status === "critical" && "bg-red-50 text-red-700"
                      )}>
                        <span className={cn(
                          "h-1.5 w-1.5 rounded-full",
                          tenant.status === "healthy" && "bg-green-500",
                          tenant.status === "warning" && "bg-amber-500",
                          tenant.status === "critical" && "bg-red-500"
                        )} />
                        {uiKnown(statusLabels[tenant.status] ?? tenant.status)}
                      </span>
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      {tenant.region && (
                        <span className="px-2.5 py-0.5 text-xs font-medium rounded-full border bg-white text-gray-700 border-gray-200">
                          {uiKnown(formatAzureRegion(tenant.region))}
                        </span>
                      )}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-900">
                      <div className="flex items-center gap-4">
                        <span title={ui("tenants.compliancePolicies")}><GraphCount value={tenant.policies.compliance} /></span>
                        <span title={ui("tenants.configurationProfiles")}><GraphCount value={tenant.policies.configuration} /></span>
                        <span title={ui("tenants.appProtection")}><GraphCount value={tenant.policies.apps} /></span>
                      </div>
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      <div className="flex flex-wrap gap-1 max-w-[200px]">
                        {tenant.tags?.slice(0, 2).map(tag => (
                          <span
                            key={tag}
                            className={cn(
                              "px-2 py-0.5 text-xs font-medium rounded-full border",
                              getTagBadgeColor(tag)
                            )}
                          >
                            {tag}
                          </span>
                        ))}
                        {tenant.tags && tenant.tags.length > 2 && (
                          <span className="px-2 py-0.5 text-xs font-medium rounded-full border bg-gray-100 text-gray-700 border-gray-200">
                            +{tenant.tags.length - 2}
                          </span>
                        )}
                        {(!tenant.tags || tenant.tags.length === 0) && (
                          <span className="text-xs text-gray-400">{ui("tenants.noTags")}</span>
                        )}
                      </div>
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                      <div className="flex items-center gap-1">
                        <RefreshCw className="h-4 w-4 text-gray-400" />
                        {getRelativeTime(tenant.lastBackup)}
                      </div>
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-700">
                      {(() => {
                        const license = tenantLicense(licenseStatus, tenant.credentials?.tenantId)
                        const plan = tenantPlan(license)
                        return plan && license ? tenantPlanName(license) : <span className="text-gray-400">{ui("common.notLicensed")}</span>
                      })()}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-sm">
                      {(() => {
                        const drift = driftByTenant[tenant.credentials?.tenantId?.toLowerCase() ?? ""]
                        if (!drift) return <span className="text-gray-400">{ui("common.notChecked")}</span>
                        if ("error" in drift) return <span className="text-amber-700" title={uiKnown(drift.error)}>{ui("common.notAvailable")}</span>
                        const unknown = drift.unknownTypes?.length ?? 0
                        if (drift.total === 0 && !unknown && !drift.legacyReadFailure) return <span className="text-green-700">{ui("tenants.noDrift")}</span>
                        return <div className="space-y-1">
                          <p className={drift.critical > 0 ? "text-red-700" : drift.total > 0 ? "text-amber-800" : "text-gray-700"}>
                            {ui("common.countChanges", { count: drift.total })}{drift.critical > 0 ? `, ${ui("tenants.countCritical", { count: drift.critical })}` : ""}
                          </p>
                          {unknown > 0 && <p className="text-xs text-amber-700" title={drift.unknownTypes?.map(folder => comparisonTypeText(folder)).join(", ")}>
                            {ui("common.countTypesNotCompared", { count: unknown })}
                          </p>}
                          {drift.legacyReadFailure && <p className="max-w-40 whitespace-normal text-xs text-amber-700" title={uiKnown(LEGACY_COMPARISON_NOTICE)}>
                            {ui("tenants.olderBackupHasAnUnassigned")}
                          </p>}
                        </div>
                      })()}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-medium">
                      <div className="flex items-center gap-2" data-no-select>
                        <Button
                          size="icon"
                          variant="outline"
                          className="size-9"
                          aria-label={backupPending(tenant) ? `${tenant.name}: ${backupButtonLabel(backupJobFor(tenant))}` : ui("tenants.backUpTenantName", { tenantName: tenant.name })} title={backupPending(tenant) ? backupButtonLabel(backupJobFor(tenant)) : backupDenied(tenant)} onClick={() => chooseBackup(tenant)}
                          disabled={!!backupDenied(tenant) || backupPending(tenant) || tenant.isLoading}
                        >
                          {backupPending(tenant) ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : (
                            <Download className="h-4 w-4" />
                          )}
                        </Button>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button aria-label={ui("tenants.tenantActionsTenantName", { tenantName: tenant.name })} variant="ghost" size="icon" className="size-9">
                              <MoreVertical className="h-4 w-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem onClick={() => startEditingTenant(tenant)}>
                              <Pencil className="mr-2 h-4 w-4" />
                              {ui("tenants.editName")}
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => openTagManagement(tenant)}>
                              <Tag className="mr-2 h-4 w-4" />
                              {ui("tenants.manageTags")}
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onClick={() => refreshTenantData(tenant)}
                              disabled={!tenant.credentials || tenant.isLoading}
                            >
                              <RefreshCw className="mr-2 h-4 w-4" />
                              {ui("tenants.refreshData")}
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onClick={() => deleteTenant(tenant.id)}
                              className="text-red-600 focus:text-red-600"
                            >
                              <X className="mr-2 h-4 w-4" />
                              {ui("tenants.deleteTenant")}
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Connect tenant Modal */}
      <AddTenantModal
        open={showAddTenantModal}
        onOpenChange={setShowAddTenantModal}
        onTenantAdded={handleTenantAdded}
      />

      {/* Tag Management Modal */}
      {tagModalTenant && (
        <TagManagementModal
          key={tagModalTenant.id}
          open={showTagModal}
          onOpenChange={(open) => {
            setShowTagModal(open)
            if (!open) setTagModalTenant(null)
          }}
          tenantName={tagModalTenant.name}
          currentTags={tagModalTenant.id === -1 ? [] : tagModalTenant.tags || []}
          availableTags={allTenantTags}
          onTagsUpdate={handleBulkTagsSave}
        />
      )}

      {/* Backup Progress Modal */}
      <RunBackupDialog
        open={scopeTenant !== null}
        onOpenChange={(next) => !next && setScopeTenant(null)}
        tenant={scopeTenant?.credentials && scopeTenant.resources?.storageAccountName ? { name: scopeTenant.name, credentials: scopeTenant.credentials, storageAccountName: scopeTenant.resources.storageAccountName } : null}
        onStarted={(jobId, status) => scopeTenant && backupStarted(scopeTenant, jobId, status)}
      />
      {backupTenant && (
        <BackupProgressModal
          open={showProgressModal}
          onOpenChange={setShowProgressModal}
          tenantName={backupTenant.name}
          jobId={backupJobId}
          credentials={backupTenant.credentials ? {
            tenantId: backupTenant.credentials.tenantId,
            appId: backupTenant.credentials.appId,
            clientSecret: backupTenant.credentials.clientSecret,
          } : null}
          resources={backupTenant.resources ? {
            subscriptionId: backupTenant.resources.subscriptionId,
            resourceGroupName: backupTenant.resources.resourceGroupName,
            automationAccountName: backupTenant.resources.automationAccountName,
            storageAccountName: backupTenant.resources.storageAccountName,
          } : null}
        />
      )}
    </div>
  )
}

// Main component wrapped in Suspense
export default function TenantsPage() {
  return (
    <Suspense fallback={
      <div className="flex items-center justify-center min-h-screen">
        <Loader2 className="h-8 w-8 animate-spin text-purple-600" />
      </div>
    }>
      <TenantsPageContent />
    </Suspense>
  )
}
