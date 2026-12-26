import { createElement, Fragment } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { MemoryRouter } from "react-router-dom"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { expect, it, vi } from "vitest"
import { ChangeSetFlow } from "../../src/renderer/features/shared/ChangeSetFlow"
import { FindingDetail } from "../../src/renderer/features/hygiene/FindingDetail"
import OverviewTab from "../../src/renderer/features/governance/OverviewTab"
import DeviationsTab from "../../src/renderer/features/governance/DeviationsTab"
import type { ChangeSet } from "../../src/renderer/features/shared/change-set"
import type { Tenant } from "../../src/portal/contexts/TenantContext"

const license = vi.hoisted(() => ({ status: null as unknown }))
vi.mock("../../src/renderer/lib/license", async original => ({
  ...await original<typeof import("../../src/renderer/lib/license")>(),
  useLicense: () => license,
}))
vi.mock("@desktop/lib/bridge", () => ({ bridge: {} }))

it.each([
  ["community", undefined, false],
  ["pro", false, false],
  ["pro", undefined, true],
  ["msp", false, true],
] as const)("keeps decisions visible and checks audit links for %s with claim %s", (plan, auditLog, allowed) => {
  const tenantId = "reviewed"
  const tenant = { name: "Reviewed", credentials: { tenantId } } as Tenant
  license.status = { tenants: [
    { tenantId: "other", plan: "msp", entitled: true },
    { tenantId, plan, auditLog, entitled: plan !== "community" },
  ] }
  const at = "2026-11-09T10:00:00Z"
  const changeSet = {
    tenantId, id: "change/1", status: "rejected", kind: "change", title: "Test change", createdAt: at,
    operations: [], results: {}, history: [], review: { decision: "rejected", decidedAt: at, note: "Keep current policy" },
  } as unknown as ChangeSet
  const client = new QueryClient()
  client.setQueryData(["hygiene-finding", tenantId, "finding/1"], {
    finding: {
      id: "finding/1", status: "acknowledged", classification: "definite", explanation: "Check",
      policies: [], settings: [], details: {}, evidenceSha256: "abc", collectedAt: at, firstSeenAt: at,
      review: { action: "acknowledge", at, note: "Reviewed exception" },
    },
    rule: { id: "rule", description: "Test rule", limits: "None" },
  })
  const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(MemoryRouter, null,
    createElement(Fragment, null,
      createElement(ChangeSetFlow, { changeSet, actions: null, tenantName: tenant.name, onChanged: () => {} }),
      createElement(FindingDetail, { tenant, findingId: "finding/1", readOnly: true, onChanged: () => {} }),
      createElement(OverviewTab, { tenant, plan, allowed: true }),
      createElement(DeviationsTab, { tenant, plan, allowed: true }),
    ),
  )))
  client.clear()
  expect(html).toContain("Keep current policy")
  expect(html).toContain("Reviewed exception")
  expect(html).toContain("Decisions are recorded in the")
  expect(html.includes('href="/portal/audit?q=change%2F1"')).toBe(allowed)
  expect(html.includes('href="/portal/audit?q=finding%2F1"')).toBe(allowed)
  expect(html.match(/href="\/portal\/audit"/g) ?? []).toHaveLength(allowed ? 3 : 0)
})
