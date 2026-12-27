import { cloudAuditReader } from "../../../../../main/api/audit-cloud"
import { operationAudit } from "../../../../../main/api/operation-audit"
import { executionMetadata } from "../../../../../main/api/execution-metadata"
import { LOCAL_STORAGE_PREFIX } from "../../../../../shared/constants"
import { isGuid } from "../../../../../shared/security"
import { mainAuditSink } from "../../../../../main/api/audit-sink"
import { auditCompleteness } from "../../../../../main/api/audit-completeness"
import { pendingEvents, auditOutboxIsDurable } from "~/lib/audit/outbox"
import { type NextRequest, NextResponse } from "next/server"
import { AuditStorageService, AuditRangeError } from "~/lib/audit/storage"
import { redactAuditEntry } from "~/lib/audit/export"
import { AuditLogFilter, AuditEventType, AuditSeverity, AuditResult } from "~/lib/audit/types"

async function getAccessToken(tenantId: string, appId: string, clientSecret: string): Promise<string> {
  const tokenResponse = await fetch(
    `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: appId,
        client_secret: clientSecret,
        scope: "https://storage.azure.com/.default",
        grant_type: "client_credentials",
      }),
    }
  )

  if (!tokenResponse.ok) {
    throw new Error("Failed to authenticate")
  }

  const tokenData = await tokenResponse.json()
  return tokenData.access_token
}

export async function POST(request: NextRequest) {
  let account = ""
  let tenant = ""
  try {
    const body = await request.json()
    const { 
      tenantId: requestedTenant,
      appId, 
      clientSecret, 
      storageAccountName,
      filter
    } = body
    const tenantId = typeof requestedTenant === "string" ? requestedTenant.toLowerCase() : ""

    const local = typeof storageAccountName === "string" && storageAccountName.startsWith(LOCAL_STORAGE_PREFIX)
    if (!tenantId || (!local && (!appId || !clientSecret)) || !storageAccountName) {
      return NextResponse.json(
        { error: "Missing required parameters" },
        { status: 400 }
      )
    }
    if (!isGuid(tenantId)) {
      return NextResponse.json({ error: "Invalid tenant ID" }, { status: 400 })
    }

    account = storageAccountName
    tenant = tenantId.toLowerCase()
    const mcp = executionMetadata.getStore()?.trigger === "mcp"
    if (body.retireService || body.acknowledgeFailure) {
      const sink = mainAuditSink()
      if (mcp || !sink) return NextResponse.json({ error: "Unavailable" }, { status: 403 })
      if (body.retireService === true) {
        const record = operationAudit(tenant, "Accept retired service gap")
        record("started")
        try { sink.retireService(tenant); record("succeeded", { count: 1 }) }
        catch { record("refused"); return NextResponse.json({ error: "Unavailable" }, { status: 409 }) }
      } else sink.acknowledgeFailure(tenant, body.acknowledgeFailure)
      return NextResponse.json({ success: true })
    }
    // Get access token for Azure Storage
    const accessToken = await getAccessToken(tenantId, appId ?? "", clientSecret ?? "")

    // Create storage service
    const storageService = new AuditStorageService({
      storageAccountName,
      accessToken,
    })

    // Parse filter parameters
    if (body.unassigned === true) {
      if (local || mcp) return NextResponse.json({ error: "Unavailable" }, { status: 403 })
      const { rows, total, unreadable } = await storageService.unassignedHistory(filter?.offset ?? 0, filter?.limit ?? 100)
      return NextResponse.json({ data: rows.map(redactAuditEntry), total, unreadable })
    }
    const auditFilter: AuditLogFilter = {
      tenantId,
      startDate: filter?.startDate ? new Date(filter.startDate) : undefined,
      endDate: filter?.endDate ? new Date(filter.endDate) : undefined,
      requireTenantStamp: !local,
      action: mcp && typeof filter?.action === "string" ? filter.action : undefined,
      eventTypes: filter?.eventTypes as AuditEventType[],
      severities: filter?.severities as AuditSeverity[],
      userIds: filter?.userIds,
      userEmails: filter?.userEmails,
      resourceTypes: filter?.resourceTypes,
      resourceIds: filter?.resourceIds,
      operationId: !mcp && typeof filter?.operationId === "string" ? filter.operationId : undefined,
      needsReview: filter?.needsReview === true,
      results: filter?.results as AuditResult[],
      searchQuery: filter?.searchQuery,
      ipAddress: filter?.ipAddress,
      tags: filter?.tags,
      limit: filter?.limit ?? 100,
      offset: filter?.offset ?? 0,
      sortBy: filter?.sortBy,
      sortOrder: filter?.sortOrder,
    }

    // Query logs
    const queued = mcp ? null : await storageService.retryPending(tenantId)
    const excluded = new Set<string>()
    storageService.reportReadGaps = true
    const logs = await storageService.queryLogs(auditFilter, excluded)
    const coverage = await mainAuditSink()?.coverage(tenant, auditFilter, local, cloudAuditReader(tenant, storageAccountName, accessToken)) ?? { pendingCount: queued }
    const summary = auditCompleteness(logs, { tenantId: tenant, exportedAt: new Date().toISOString(), filter: auditFilter,
      unassignedCount: excluded.size, ...storageService.auditRead, ...coverage }, mcp ? "mcp" : "page")

    return NextResponse.json({
      success: true,
      data: logs.map(redactAuditEntry),
      count: logs.length,
      canReadUnassigned: !mcp && !local,
      pendingCount: coverage.pendingCount, ...summary,
      ...("failures" in coverage ? { failures: coverage.failures, serviceCopiedAt: coverage.serviceCopiedAt } : {}),
      moreEntries: !mcp && Number.isSafeInteger(body.pageSize) && body.pageSize > 0
        ? logs.length > body.pageSize : summary.moreEntries,
      pendingDurable: auditOutboxIsDurable(),
      filter: auditFilter,
    })

  } catch (error) {
    if (error instanceof AuditRangeError) return NextResponse.json({ error: error.message }, { status: 400 })
    console.error("Audit history could not be read")
    let pendingCount: number | null = null
    try {
      if (account) pendingCount = mainAuditSink()?.pendingForStorage(account, tenant) ??
        pendingEvents(account).filter(entry => (account.startsWith(LOCAL_STORAGE_PREFIX) && !entry.user.tenantId) || entry.user.tenantId?.toLowerCase() === tenant).length
    } catch { /* Preserve unknown pending state. */ }
    return NextResponse.json(
      { error: "Internal server error while querying audit logs", pendingCount, pendingDurable: auditOutboxIsDurable() },
      { status: 500 }
    )
  }
}
