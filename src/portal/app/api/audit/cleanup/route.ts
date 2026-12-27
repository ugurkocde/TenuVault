import { isGuid } from "../../../../../shared/security"
import { type NextRequest, NextResponse } from "next/server"
import { AuditStorageService } from "~/lib/audit/storage"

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
  const progress = { unreadable: 0, count: 0, files: 0, cutoff: "" }
  const headers = () => {
    const values = new Headers({ "x-audit-count": String(progress.count) })
    if (progress.cutoff) values.set("x-audit-cutoff", progress.cutoff)
    if (progress.files || progress.unreadable) values.set("x-audit-partial", "1")
    return values
  }
  try {
    const body = await request.json()
    const { 
      tenantId: requestedTenant,
      appId, 
      clientSecret, 
      storageAccountName,
      retentionDays
    } = body
    const tenantId = typeof requestedTenant === "string" ? requestedTenant.toLowerCase() : ""

    if (!tenantId || !appId || !clientSecret || !storageAccountName) {
      return NextResponse.json(
        { error: "Missing required parameters" },
        { status: 400 }
      )
    }
    if (!isGuid(tenantId)) {
      return NextResponse.json({ error: "Invalid tenant ID" }, { status: 400 })
    }
    const days = retentionDays ?? 90
    if (!Number.isInteger(days) || days < 30 || days > 3650) {
      return NextResponse.json({ error: "Retention must be between 30 and 3650 days" }, { status: 400 })
    }

    if (typeof body.cutoff === "string" && Number.isFinite(Date.parse(body.cutoff))) progress.cutoff = body.cutoff
    // Get access token for Azure Storage
    const accessToken = await getAccessToken(tenantId, appId, clientSecret)

    // Create storage service
    const storageService = new AuditStorageService({
      storageAccountName,
      accessToken,
    })

    const { deleted, kept } = await storageService.cleanupOldLogs(tenantId, days, progress, body.preview === true)
    if (body.preview === true) return NextResponse.json({ ...progress, kept })

    return NextResponse.json({
      success: true, count: progress.count, unreadable: progress.unreadable,
      deleted,
      kept,
      message: `Removed ${deleted} audit file${deleted === 1 ? "" : "s"} older than ${days} days${kept ? `; kept ${kept} that also hold entries of another tenant or of no tenant` : ""}.`,
    }, { status: progress.unreadable ? 206 : 200, headers: headers() })

  } catch (error) {
    console.error("Audit cleanup error:", error)
    return NextResponse.json(
      { count: progress.count, partial: progress.files > 0, error: error instanceof Error ? `Audit cleanup failed: ${error.message}` : "Audit cleanup failed" },
      { status: 500, headers: headers() }
    )
  }
}