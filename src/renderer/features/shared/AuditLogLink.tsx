import type { ReactNode } from "react"
import { Link } from "react-router-dom"
import { tenantLicense, tenantPlan, useLicense } from "../../lib/license"
import { allowsAuditLog } from "../../../shared/plans"

interface AuditLogLinkProps {
  tenantId: string | undefined
  decisionId?: string
  className: string
  children?: ReactNode
}

export function AuditLogLink({ tenantId, decisionId, className, children }: AuditLogLinkProps) {
  const license = tenantLicense(useLicense().status, tenantId)
  if (!allowsAuditLog(tenantPlan(license), license?.auditLog)) {
    // Keep inline references in explanatory text, but omit standalone decision links.
    return decisionId === undefined ? children : null
  }
  const query = decisionId === undefined ? "" : `?q=${encodeURIComponent(decisionId)}`
  return <Link to={`/portal/audit${query}`} className={className}>{children}</Link>
}
