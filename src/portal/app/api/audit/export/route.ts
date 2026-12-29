import { cloudAuditReader } from "../../../../../main/api/audit-cloud"
import { auditCoverage } from "../../../../../main/api/audit-coverage"
import { LOCAL_STORAGE_PREFIX } from "../../../../../shared/constants"
import { isGuid } from "../../../../../shared/security"
import { known, say, sayLocale } from "../../../../../shared/localize"
import { mainAuditSink } from "../../../../../main/api/audit-sink"
import { type NextRequest, NextResponse } from "next/server"
import { AuditStorageService, AuditRangeError } from "~/lib/audit/storage"
import { AuditLogFilter, AuditEventType, AuditSeverity, AuditResult, type AuditLogEntry } from "~/lib/audit/types"
import { actorLabel, auditExportCSV, auditExportJSON, outcomeLabel, OWN_OPERATION_NOTICE, redactAuditEntry } from "~/lib/audit/export"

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

const escape = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)

function severityText(severity: string): string {
  switch (severity) {
    case 'INFO': return say("INFO")
    case 'WARNING': return say("WARNING")
    case 'ERROR': return say("ERROR")
    case 'CRITICAL': return say("CRITICAL")
    default: return severity
  }
}

function outcomeText(result: unknown): string {
  switch (outcomeLabel(result)) {
    case 'Succeeded': return say("Succeeded")
    case 'Failed': return say("Failed")
    case 'Partial': return say("Partial")
    case 'Unknown': return say("Unknown")
  }
}

function actorText(log: AuditLogEntry): string {
  const actor = actorLabel(log)
  if (log.windowsSid && log.desktopReceivedAt) return actor + " · " + say("Desktop submission from Windows account {{sid}}, received {{time}}", { sid: log.windowsSid, time: log.desktopReceivedAt })
  return actor === 'Not recorded' ? say("Not recorded") : actor
}

function generatePDFContent(logs: AuditLogEntry[], coverage: string): string {
  // For now, return a simple HTML that can be converted to PDF client-side
  // In production, you might want to use a proper PDF generation library
  const html = `
    <!DOCTYPE html>
    <html lang="${escape(sayLocale("en"))}">
    <head>
      <title>${escape(say("Audit Log Export"))}</title>
      <style>
        body { font-family: Arial, sans-serif; font-size: 12px; }
        h1 { color: #333; }
        table { width: 100%; border-collapse: collapse; margin-top: 20px; }
        th, td { border: 1px solid #ddd; padding: 8px; text-align: left; }
        th { background-color: #f2f2f2; font-weight: bold; }
        tr:nth-child(even) { background-color: #f9f9f9; }
        .metadata { margin-bottom: 20px; color: #666; }
        .severity-ERROR { color: #dc2626; }
        .severity-WARNING { color: #f59e0b; }
        .severity-INFO { color: #3b82f6; }
        .severity-CRITICAL { color: #7c3aed; }
        .result-SUCCESS { color: #10b981; }
        .result-FAILURE { color: #ef4444; }
      </style>
    </head>
    <body>
      <h1>${escape(say("TenuVault Audit Log Export"))}</h1>
      <div class="metadata">
        <p>${escape(say("Generated: {{time}}", { time: new Date().toISOString() }))}</p>
        <p>${escape(say("Total Records: {{count}}", { count: logs.length }))}</p>
        <p>${escape(known(OWN_OPERATION_NOTICE))}</p>
        <h2>Coverage</h2><pre style="white-space:pre-wrap;overflow-wrap:anywhere">${escape(coverage)}</pre>
      </div>
      <table>
        <thead>
          <tr>
            <th>${escape(say("Timestamp"))}</th>
            <th>${escape(say("Event Type"))}</th>
            <th>${escape(say("Severity"))}</th>
            <th>${escape(say("User"))}</th>
            <th>${escape(say("Action"))}</th>
            <th>${escape(say("Resource"))}</th>
            <th>${escape(say("Result"))}</th>
            <th>${escape(say("Duration"))}</th>
          </tr>
        </thead>
        <tbody>
          ${logs.map(log => `
            <tr>
              <td>${escape(new Date(log.timestamp).toLocaleString(sayLocale("") || undefined))}</td>
              <td>${escape(log.eventType)}</td>
              <td class="severity-${escape(log.severity)}">${escape(severityText(log.severity))}</td>
              <td>${escape(actorText(log))}</td>
              <td>${escape(known(log.action))}${log.details?.permissionLabel ? " · " + escape(log.details.permissionLabel) : ""}</td>
              <td>${escape(log.resource.type)}: ${escape(log.resource.name)}</td>
              <td class="result-${escape(log.result)}">${escape(outcomeText(log.result))}</td>
              <td>${log.duration ? `${log.duration}ms` : '-'}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </body>
    </html>
  `
  return html
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const { 
      tenantId: requestedTenant,
      appId, 
      clientSecret, 
      storageAccountName,
      exportOptions
    } = body

    const tenantId = typeof requestedTenant === "string" ? requestedTenant.toLowerCase() : ""
    const local = typeof storageAccountName === "string" && storageAccountName.startsWith(LOCAL_STORAGE_PREFIX)
    if (!tenantId || (!local && (!appId || !clientSecret)) || !storageAccountName || !exportOptions) {
      return NextResponse.json(
        { error: "Missing required parameters" },
        { status: 400 }
      )
    }
    if (!isGuid(tenantId)) {
      return NextResponse.json({ error: "Invalid tenant ID" }, { status: 400 })
    }

    // Get access token for Azure Storage
    const accessToken = await getAccessToken(tenantId, appId ?? "", clientSecret ?? "")

    // Create storage service
    const storageService = new AuditStorageService({
      storageAccountName,
      accessToken,
    })

    // Parse filter from export options
    const filter = exportOptions.filter || {}
    const auditFilter: AuditLogFilter = {
      tenantId,
      requireTenantStamp: !local,
      startDate: filter.startDate ? new Date(filter.startDate) : undefined,
      endDate: filter.endDate ? new Date(filter.endDate) : undefined,
      eventTypes: filter.eventTypes as AuditEventType[],
      severities: filter.severities as AuditSeverity[],
      userIds: filter.userIds,
      userEmails: filter.userEmails,
      resourceTypes: filter.resourceTypes,
      resourceIds: filter.resourceIds,
      needsReview: filter?.needsReview === true,
      results: filter.results as AuditResult[],
      searchQuery: filter.searchQuery,
      ipAddress: filter.ipAddress,
      tags: filter.tags,
      sortBy: filter.sortBy || 'timestamp',
      sortOrder: filter.sortOrder || 'desc',
    }

    // Every matching entry of this tenant only, independent of UI pagination.
    const excluded = new Set<string>()
    storageService.reportReadGaps = true
    const logs = await storageService.queryAllLogs(auditFilter, excluded)
    const coverage = await mainAuditSink()?.coverage(tenantId, storageAccountName, cloudAuditReader(tenantId, storageAccountName, accessToken))
    const meta = { tenantId, exportedAt: new Date().toISOString(), filter: auditFilter, unassignedCount: excluded.size,
      ...storageService.auditRead, ...(coverage ?? { pendingCount: storageService.pendingCount(tenantId) }) }

    // Generate export based on format
    let content: string
    let contentType: string
    let filename: string

    switch (exportOptions.format) {
      case 'csv':
        content = `\uFEFF${auditExportCSV(logs, meta)}`
        contentType = 'text/csv; charset=utf-8'
        filename = `tenuvault-operation-history-${new Date().toISOString().split('T')[0]}.csv`
        break

      case 'json':
        content = auditExportJSON(exportOptions.includeDetails === false ? logs.map(({ details: _details, ...log }) => log) : logs, meta)
        contentType = 'application/json'
        filename = `tenuvault-operation-history-${new Date().toISOString().split('T')[0]}.json`
        break

      case 'pdf':
        content = generatePDFContent(logs.map(redactAuditEntry), JSON.stringify(auditCoverage(logs, meta), null, 2))
        contentType = 'text/html' // Return HTML for client-side PDF generation
        filename = `audit-logs-${new Date().toISOString().split('T')[0]}.html`
        break

      default:
        return NextResponse.json(
          { error: "Invalid export format" },
          { status: 400 }
        )
    }

    // Return the file content with appropriate headers
    return new NextResponse(content, {
      status: 200,
      headers: {
        'x-audit-count': String(logs.length),
        'Content-Type': contentType,
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-cache',
      },
    })

  } catch (error) {
    if (error instanceof AuditRangeError) return NextResponse.json({ error: error.message }, { status: 400 })
    console.error("Export audit logs error:", error)
    return NextResponse.json(
      { error: "Internal server error while exporting audit logs" },
      { status: 500 }
    )
  }
}
