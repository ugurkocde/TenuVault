import { uiKnown, useUiText } from "@desktop/lib/i18n"
import { HostedSettingsEvents } from "./components/HostedSettingsEvents"
import { IntunePageGuard } from "./components/IntunePageGuard"
import { CommunityTenantPicker } from "./components/CommunityTenantPicker"
import "./lib/appearance"
import { lazy, Suspense, useState, type ReactNode } from "react"
import { QueryClientProvider } from "@tanstack/react-query"
import { HashRouter, Navigate, Outlet, Route, Routes, useLocation } from "react-router-dom"
import { BackupProgressProvider } from "~/contexts/BackupProgressContext"
import { TenantProvider } from "~/contexts/TenantContext"
import { queryClient } from "~/lib/query-client"
import { useTenants, useTenantsLoaded } from "~/contexts/TenantContext"
import { Button } from "~/components/ui/button"
import { DesktopLayout } from "./components/DesktopLayout"
import { ErrorBoundary, ErrorPanel } from "./components/ErrorBoundary"
import { ActivationScreen } from "./components/ActivationScreen"
import { PlanDialogs } from "./components/PlanDialogs"
import { DisclaimerHost } from "./components/DisclaimerHost"
import { McpActionHost } from "./components/McpActionHost"
import { ProxySignInHost } from "./components/ProxySignInHost"
import { isUnlicensed, LicenseProvider, useLicense } from "./lib/license"
import { WhatsNewProvider } from "./lib/whats-new"
import LicensePage from "./pages/LicensePage"
import { hasOnboardingDraft } from "./lib/onboarding-draft"
import { isAppBackupPath } from "./lib/app-backup-route"
import { OIB_LEGACY_REDIRECTS } from "./components/oib/routes"

const AppBackupPage = lazy(() => import("./pages/AppBackupPage"))

// Desktop pages.
const OnboardingPage = lazy(() => import("./pages/OnboardingPage"))
const McpPage = lazy(() => import("./pages/McpPage"))
const SettingsPage = lazy(() => import("./pages/SettingsPage"))
const OverviewPage = lazy(() => import("./pages/OverviewPage"))
const FrameworksPage = lazy(() => import("./pages/FrameworksPage"))
const HubPage = lazy(() => import("./pages/HubPage"))
const BaselinesPage = lazy(() => import("./pages/BaselinesPage"))
const SettingsExplorerPage = lazy(() => import("./pages/SettingsExplorerPage"))
const OibPage = lazy(() => import("./pages/OibPage"))
const SyncPage = lazy(() => import("./pages/SyncPage"))

// Portal pages (src/portal/app/portal).
const DashboardPage = lazy(() => import("~/app/portal/dashboard/page"))
const TenantsPage = lazy(() => import("~/app/portal/tenants/page"))
const BackupPage = lazy(() => import("~/app/portal/backup/page"))
const DriftPage = lazy(() => import("~/app/portal/drift/page"))
const AuditPage = lazy(() => import("~/app/portal/audit/page"))

function Spinner() {
  return (
    <div className="flex min-h-[60vh] items-center justify-center">
      <div className="h-10 w-10 animate-spin rounded-full border-b-2 border-blue-600" />
    </div>
  )
}

/** Start page: the guided setup until a tenant is connected, then the all-tenants overview or the dashboard. */
export function Home() {
  const tenants = useTenants()
  const loaded = useTenantsLoaded()
  if (!loaded) return <Spinner />
  if (tenants.length === 0) return <Navigate to="/portal/onboarding" replace />
  return <Navigate to={tenants.length > 1 ? "/portal/overview" : "/portal/dashboard"} replace />
}

/**
 * The welcome screen on first run. Licensing itself is per tenant and enforced in the main
 * process (sign-in, token requests, local backups, scheduled backups), so the plan is shown in
 * the guided setup once the tenant is known. A setup already in progress skips the welcome.
 */
export function LicenseGate({ children }: { children: ReactNode }) {
  const ui = useUiText()
  const { pathname } = useLocation()
  const { status, error, refresh } = useLicense()
  const tenants = useTenants()
  const [signingIn, setSigningIn] = useState(hasOnboardingDraft)
  if (isAppBackupPath(pathname)) return children
  if (!status) {
    if (error !== null) {
      return (
        <ErrorPanel title={ui("shell.couldNotLoadLicenseStatus")} message={uiKnown(error)}>
          <Button type="button" onClick={() => void refresh().catch(() => {})}>{ui("common.retry")}</Button>
        </ErrorPanel>
      )
    }
    return <Spinner />
  }
  if (isUnlicensed(status) && tenants.length === 0 && !signingIn) {
    return (
      <ActivationScreen
        onSignIn={() => {
          location.hash = "#/portal/onboarding"
          setSigningIn(true)
        }}
      />
    )
  }
  return children
}

function BillingDialogs() {
  const { pathname } = useLocation()
  return isAppBackupPath(pathname) ? null : <><PlanDialogs /><CommunityTenantPicker /></>
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      {typeof __TV_LAB_BUILD__ !== "undefined" && __TV_LAB_BUILD__ &&
        // i18n-ignore: lab builds only
        <div className="pointer-events-none fixed bottom-3 right-3 z-[100] rounded-md border bg-card px-3 py-1 text-xs font-medium text-foreground shadow-sm">Lab build</div>}
      <ProxySignInHost />
      <HostedSettingsEvents />
      <LicenseProvider>
        <WhatsNewProvider>
        <TenantProvider>
          <BackupProgressProvider>
            <DisclaimerHost />
            <McpActionHost />
            <ErrorBoundary>
            <HashRouter>
            <LicenseGate>
              <Suspense fallback={<Spinner />}>
                <Routes>
                  <Route element={<DesktopLayout />}>
                    <Route path="/license" element={<LicensePage />} />
                    <Route path="/portal" element={<Outlet />}>
                      <Route index element={<Home />} />
                      <Route path="dashboard" element={<DashboardPage />} />
                      <Route path="tenants" element={<TenantsPage />} />
                      <Route path="backup" element={<BackupPage />} />
                      <Route path="app-backup/:tabId?" element={<IntunePageGuard><AppBackupPage /></IntunePageGuard>} />
                      <Route path="drift" element={<DriftPage />} />
                      <Route path="sync" element={<IntunePageGuard><SyncPage /></IntunePageGuard>} />
                      <Route path="audit" element={<AuditPage />} />
                      <Route path="onboarding" element={<OnboardingPage />} />
                      <Route path="mcp" element={<McpPage />} />
                      <Route path="settings" element={<SettingsPage />} />
                      <Route path="overview" element={<OverviewPage />} />
                      <Route path="frameworks" element={<IntunePageGuard><FrameworksPage /></IntunePageGuard>} />
                      <Route path="frameworks/oib" element={<Navigate to="/portal/oib" replace />} />
                      <Route path="frameworks/:frameworkId" element={<IntunePageGuard><FrameworksPage /></IntunePageGuard>} />
                      <Route path="baselines" element={<IntunePageGuard><BaselinesPage /></IntunePageGuard>} />
                      <Route path="baselines/:baselineId" element={<IntunePageGuard><BaselinesPage /></IntunePageGuard>} />
                      {["governance", "changes", "operations", "reports"].map((hub) => (
                        <Route key={hub} path={`${hub}/:tabId?`} element={<HubPage hubId={hub} />} />
                      ))}
                      <Route path="alerts/:tabId?" element={<HubPage hubId="alerts" />} />
                      <Route path="settings-explorer" element={<SettingsExplorerPage />} />
                      <Route path="oib" element={<IntunePageGuard><OibPage /></IntunePageGuard>} />
                      {Object.entries(OIB_LEGACY_REDIRECTS).map(([old, target]) => (
                        <Route key={old} path={`oib/${old}`} element={<Navigate to={target} replace />} />
                      ))}
                      <Route path="oib/:flow" element={<IntunePageGuard><OibPage /></IntunePageGuard>} />
                      <Route path="oib/:flow/:tab" element={<IntunePageGuard><OibPage /></IntunePageGuard>} />
                    </Route>
                  </Route>
                  <Route path="*" element={<Home />} />
                </Routes>
              </Suspense>
              <BillingDialogs />
            </LicenseGate>
            </HashRouter>
            </ErrorBoundary>
          </BackupProgressProvider>
        </TenantProvider>
        </WhatsNewProvider>
      </LicenseProvider>
    </QueryClientProvider>
  )
}
