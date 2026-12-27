import { type UiKey, uiSource } from "@desktop/lib/i18n"
import { lazy, type ComponentType, type LazyExoticComponent } from "react"
import type { Feature } from "../../shared/plans"
import type { FeatureRoutePath } from "../../shared/feature-routes"
import type { FeatureTabProps } from "./types"

export interface HubTab {
  id: string
  label: UiKey
  feature: Feature | "community"
  path?: FeatureRoutePath
  /** What the screen does, for the locked preview. */
  summary: UiKey
  points: UiKey[]
  Component: LazyExoticComponent<ComponentType<FeatureTabProps>>
}

export interface Hub {
  id: string
  title: UiKey
  description: UiKey
  tabs: HubTab[]
}

/** The roadmap workflows and alerts, grouped into hubs so the sidebar stays short. */
export const HUBS: Hub[] = [
  {
    id: "documentation",
    title: uiSource("documentation.hub"),
    description: uiSource("documentation.description"),
    tabs: [
      {
        id: "export",
        label: uiSource("common.export"),
        feature: "community",
        summary: uiSource("documentation.privacy"),
        points: [],
        Component: lazy(() => import("./documentation/DocumentationTab")),
      },
      {
        id: "compare",
        label: uiSource("common.compare"),
        feature: "documentationComparison",
        summary: uiSource("documentation.compareSummary"),
        points: [uiSource("documentation.twoPoints"), uiSource("documentation.privacy")],
        Component: lazy(() => import("./documentation/DocumentationTab").then(module => ({ default: module.CompareTab }))),
      },
      {
        id: "schedule",
        label: uiSource("common.schedule"),
        feature: "scheduledDocumentation",
        summary: uiSource("documentation.scheduleSummary"),
        points: [uiSource("documentation.retention"), uiSource("documentation.privacy")],
        Component: lazy(() => import("./documentation/SchedulePanel")),
      },
      {
        id: "evidence",
        label: uiSource("documentation.evidence"),
        feature: "periodEvidence",
        summary: uiSource("documentation.package"),
        points: [uiSource("documentation.dates"), uiSource("documentation.separate")],
        Component: lazy(() => import("./documentation/EvidenceTab")),
      },
    ],
  },
  {
    id: "reports",
    title: uiSource("common.reports"),
    description: uiSource("hubs.whatChangedBetweenTwoBackups"),
    tabs: [
      {
        id: "changes",
        label: uiSource("hubs.changeReports"),
        feature: "changeReports",
        path: "/api/reports",
        summary: uiSource("hubs.aReportOfEveryAdded"),
        points: [uiSource("hubs.pdfWithYourBrandingMarkdown"), uiSource("hubs.sentByEmailToAny"), uiSource("hubs.readsOnlyYourBackupsAnd")],
        Component: lazy(() => import("./reports/ChangeReportsTab")),
      },
    ],
  },
  {
    id: "governance",
    title: uiSource("common.governance"),
    description: uiSource("hubs.areWeCompliantWhereDo"),
    tabs: [
      {
        id: "overview",
        label: uiSource("common.overview"),
        feature: "baselineScores",
        path: "/api/scores",
        summary: uiSource("hubs.postureAtAGlanceThe"),
        points: [uiSource("hubs.builtOnlyFromWhatThe"), uiSource("hubs.everyFigureNamesItsEvidence"), uiSource("hubs.decisionsMadeInGovernanceAre")],
        Component: lazy(() => import("./governance/OverviewTab")),
      },
      {
        id: "scores",
        label: uiSource("hubs.baselineScores"),
        feature: "baselineScores",
        path: "/api/scores",
        summary: uiSource("hubs.scoresPerFrameworkFromSaved"),
        points: [uiSource("hubs.scoreMatchingCapabilitiesDividedBy"), uiSource("hubs.trendsOnlyConnectAssessmentsOf"), uiSource("hubs.mspPerTenantScoresAnd")],
        Component: lazy(() => import("./scores/ScoresTab")),
      },
      {
        id: "hygiene",
        label: uiSource("hubs.conflictsAndHygiene"),
        feature: "hygieneExplorer",
        path: "/api/hygiene",
        summary: uiSource("hubs.findsCandidateConflictingSettingsDuplicate"),
        points: [uiSource("hubs.separatesDefiniteConfigurationProblemsFrom"), uiSource("hubs.deprecatedSettingsAreCheckedAgainst"), uiSource("hubs.acknowledgeFindingsOrMarkFalse")],
        Component: lazy(() => import("./hygiene/HygieneTab")),
      },
      {
        id: "deviations",
        label: uiSource("common.acceptedDeviations"),
        feature: "customizations",
        path: "/api/standards",
        summary: uiSource("hubs.oneRegisterOfWhatThis"),
        points: [uiSource("hubs.expiredDeviationsSortFirstSo"), uiSource("hubs.readOnlyByDesignChanging"), uiSource("hubs.decisionsBehindTheRegisterAre")],
        Component: lazy(() => import("./governance/DeviationsTab")),
      },
      {
        id: "customizations",
        label: uiSource("common.customizations"),
        feature: "customizations",
        path: "/api/standards",
        summary: uiSource("hubs.recordsWhereYourOrganizationDeliberately"),
        points: [uiSource("hubs.versionedRecordsRetiringOneKeeps"), uiSource("hubs.baselineUpgradesMarkSettingsDocumented"), uiSource("hubs.nothingHereChangesTheTenant")],
        Component: lazy(() => import("./standards/CustomizationsTab")),
      },
      {
        id: "standards",
        label: uiSource("common.goldenStandards"),
        feature: "goldenStandards",
        path: "/api/standards",
        summary: uiSource("hubs.reusableVersionedGoldenStandardsFor"),
        points: [uiSource("hubs.immutableStandardVersionsWithProvenance"), uiSource("hubs.customerOverlaysParametersAndExceptions"), uiSource("hubs.aNewBaseVersionNever")],
        Component: lazy(() => import("./standards/GoldenStandardsTab")),
      },
    ],
  },
  {
    id: "changes",
    title: uiSource("common.changes"),
    description: uiSource("hubs.whatWillWeChangeAnd"),
    tabs: [
      {
        id: "promotion",
        label: uiSource("hubs.devToProd"),
        feature: "promotion",
        path: "/api/promotion",
        summary: uiSource("hubs.promotesSelectedSettingsCatalogPolicies"),
        points: [uiSource("hubs.bothTenantsNeedProA"), uiSource("hubs.productionIsBackedUpAnd"), uiSource("hubs.assignmentsAreExcludedUntilReviewed")],
        Component: lazy(() => import("./promotion/PromotionTab")),
      },
      {
        id: "baseline-upgrades",
        label: uiSource("hubs.baselineUpgrades"),
        feature: "baselineUpgrades",
        path: "/api/baseline-upgrades",
        summary: uiSource("hubs.comparesTheInstalledBaselineVersion"),
        points: [uiSource("hubs.keepsUnchangedLocalOverridesAnd"), uiSource("hubs.withoutRecordedProvenanceItOffers"), uiSource("hubs.appliesOnlyThroughAConfirmed")],
        Component: lazy(() => import("./baseline-upgrades/BaselineUpgradesTab")),
      },
    ],
  },
  {
    id: "operations",
    title: uiSource("common.operations"),
    description: uiSource("hubs.scheduledHealthReviewOfBackups"),
    tabs: [
      {
        id: "health-review",
        label: uiSource("common.healthReview"),
        feature: "healthReview",
        path: "/api/health-review",
        summary: uiSource("hubs.aScheduledReviewOfStale"),
        points: [uiSource("hubs.notificationsGoOnlyToAn"), uiSource("hubs.noTokensCredentialsOrPolicy"), uiSource("hubs.runsOnlyWhileTenuvaultRuns")],
        Component: lazy(() => import("./health-review/HealthReviewTab")),
      },
    ],
  },
  {
    id: "alerts",
    title: uiSource("common.alerts"),
    description: uiSource("hubs.backupRestoreDriftAndPolicy"),
    tabs: [
      {
        id: "alerts",
        label: uiSource("common.alerts"),
        feature: "notifications",
        path: "/api/notifications",
        summary: uiSource("hubs.alertsThatSendBackupRestore"),
        points: [uiSource("hubs.setUpAlertsCreatesThe"), uiSource("hubs.namesTheSettingsAnUpdate"), uiSource("hubs.theGuidedAzureStepHands")],
        Component: lazy(() => import("./notifications/NotificationsPanel").then((module) => ({ default: module.AlertsTab }))),
      },
      {
        id: "channels",
        label: uiSource("common.channels"),
        feature: "notifications",
        path: "/api/notifications",
        summary: uiSource("hubs.whereAlertsGoATeams"),
        points: [uiSource("hubs.urlsAndSecretsAreStored"), uiSource("hubs.webhooksReceiveASignedJson"), uiSource("hubs.sendTestAndPreviewEvent")],
        Component: lazy(() => import("./notifications/NotificationsPanel").then((module) => ({ default: module.ChannelsTab }))),
      },
      {
        id: "watching",
        label: uiSource("common.changeWatching"),
        feature: "notifications",
        path: "/api/notifications",
        summary: uiSource("hubs.readsTheIntuneAndConditional"),
        points: [uiSource("hubs.onlyNamesChangeTypesTimes"), uiSource("hubs.changesMadeThroughTenuvaultItself"), uiSource("hubs.anAzureWatcherCanTake")],
        Component: lazy(() => import("./notifications/NotificationsPanel").then((module) => ({ default: module.WatchingTab }))),
      },
      {
        id: "deliveries",
        label: uiSource("hubs.deliveries"),
        feature: "notifications",
        path: "/api/notifications",
        summary: uiSource("hubs.everyAlertSentToEvery"),
        points: [uiSource("hubs.undeliveredAlertsStayQueuedAnd"), uiSource("hubs.eachEventHasAStable")],
        Component: lazy(() => import("./notifications/NotificationsPanel").then((module) => ({ default: module.DeliveriesTab }))),
      },
    ],
  },
]
