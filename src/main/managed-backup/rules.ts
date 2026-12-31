import type { ACCESS_RULES } from "../../shared/managed-access"

export type Rule = typeof ACCESS_RULES[number]
export const requiresRestore = (rule: Rule | undefined) => rule === "restore" || rule === "restore+config.edit"
export const rules = new Map<string, Rule>()
function add(rule: Rule, names: string, prefix = "") {
  for (const name of names.trim().split(/\s+/)) rules.set(prefix + name, rule)
}

// The host, reviewed file, bound report ticket or approved MCP dispatch supplies the actual tenant.
add("delegated", `api backups:importArchive settings:apply documentation:save documentation:searchSettings documentation:exportLive documentation:savedFile
  mcp:resolveAction mcp:refreshActionGates`)
add("config.edit", `backupReader:deliverAudit backupReader:prepare backupReader:verify backupReader:cancelRenewal
  backupReader:exportCertificate backupReader:exportScript backupReader:remove services:setEnabled
  services:setArea services:setAccess services:confirmAddition settings:azure backups:setScope backups:chooseFolder
  auth:appMetadataRemoval`)
add("status", `settings:azureStatus backupReader:status health:report health:check health:acknowledge backups:inventoryProblem backups:scope
  backups:retention services:status settings:joinManaged backups:managed schedules:refusals
  backups:failedAttempts backups:liveRuns appSources:deviceStatus appSources:deviceSignInStatus
  appSources:restoreProgress appSources:captureProgress documentation:schedule`)
add("backup.run", `schedules:set backups:cancel backupReader:test appSources:capture`)
add("history.read", `appSources:restoreReview appSources:loadRestoreSettings appSources:list appSources:assignments
  appSources:details appSources:printDetails appSources:apps documentation:collect documentation:preview
  documentation:configure documentation:retry`)
add("raw.export", `backups:exportDamagedFiles backups:openFolder appSources:export appSources:openFolder
  appSources:downloadScript`)
add("recovery.key", `backups:exportRecoveryKey backups:importRecoveryKey`)
add("restore", `appSources:restore auth:savedDirectoryRestores`)
add("audit.read", `documentation:evidence documentation:evidenceBatch`)
// The copy action selects status, configuration or raw recovery.
add("delegated", `backups:copies`)
// Profile sign-in, onboarding, licensing, preferences, cancellation, app chrome and saving renderer-provided bytes do not grant tenant access.
add("personal", `proxy:pending proxy:answer proxy:saved proxy:forget diagnostics:status diagnostics:consent
  diagnostics:decline diagnostics:reminderShown diagnostics:record backgroundLaunch:status
  backgroundLaunch:retry schedules:list schedules:remove preferences:get preferences:set
  backupReader:windowsCertificates pdfBranding:get pdfBranding:set pdfBranding:clear windowChrome:setTheme
  settings:export settings:import settings:preview updates:status updates:check updates:install
  updates:whatsNew updates:markWhatsNewSeen disclaimer:accept setup:createRegistration setup:checkPermissions
  setup:saveServices setup:cancelCreateRegistration setup:cancelSignIn auth:signIn auth:reauthenticate
  auth:signOut auth:accounts auth:appSignIn auth:setAppSignIn auth:endAdministratorSignIn auth:connection
  auth:tenuvaultAppAvailable auth:wizardStage auth:wizardFinish auth:wizardDiscard auth:wizardPackConsent
  setup:enrollOwnApp auth:azureStoragePackConsent backups:discoverAzureStorage auth:packConsentPlan
  auth:packConsent auth:restorePackConsent auth:refreshRestoreAccess auth:switchConnection auth:cancelSignIn
  auth:copySignInLink auth:reopenSignIn setup:clipboardIds setup:saveScript license:chooseCommunity
  license:startTenantTrial license:tenantTrialAction license:trialWorkflowsConfigured license:trialUsage
  license:retryTrialHealth license:status license:refresh license:setKey license:replaceKey license:retry
  license:setShared license:deactivate license:checkNewTenant license:releaseTenant license:open
  license:startTrial license:clipboardKey storage:set storage:remove backups:settings
  backups:disconnectManaged services:previewAddition services:recheckAddition services:cancelAddition
  backups:useLabFolder backups:verifyAzureStorage appSources:deviceSignIn appSources:cancelDeviceSignIn
  appSources:chooseStore appSources:cancel appSources:signIn app:info app:openExternal feedback:capture
  feedback:discardCapture feedback:send documentation:cancel reports:savePdf reports:saveFile
  mcp:pendingAction mcp:getScreenState mcp:setSettings mcp:installClient mcp:uninstallClient mcp:repairClients
  mcp:selfTest mcp:copyAdvancedHttpToken mcp:rotateAdvancedHttpToken mcp:status mcp:exportMcpb`)

add("personal", "backups:effectiveAccess") // Must work even when access was removed.
add("access.manage", "backups:access backups:saveAccess backups:resolvePrincipal")
add("audit.read", "backups:activity")
add("backup.run", "backups:runManaged")
add("config.edit", "backups:saveChannels")
add("status", "read", "managed/")
add("config.edit", "cancelRenewal recoverAudit retryCopies certificate index acknowledge discard verify notifications", "managed/")
add("schedule.edit", "save", "managed/") // Service compares the full policy for config.edit.
add("recovery.key", "recovery saved", "managed/")
add("raw.export", "history", "managed/")
add("backup.run", "run", "managed/")
add("audit.read", "activity", "managed/")
add("access.manage", "access saveAccess", "managed/")
add("delegated", "audit broker", "managed/") // Main only, never accepted from IPC.
add("status", "status", "copies/")
add("config.edit", "abandon disable retry folder s3 inspect", "copies/")
add("raw.export", "index history openIndex file recover", "copies/")

add("status", "cloud-backup-status fetch-tenant-details list-azure-resources tenant-metadata/check tenant-metadata/load audit/log backup/status", "/api/")
add("config.edit", "tenant-metadata/delete tenant-metadata/save audit/cleanup", "/api/")
add("backup.run", "backup/start", "/api/")
add("history.list", "list-backups", "/api/")
add("history.read", "history-snapshots list-backup-contents backup-changes detect-drifts large-backup-page revert-metadata settings-catalog-check", "/api/")
add("raw.export", "download-backup", "/api/")
add("restore", "restore-backup restore-backup/progress restore-preview restore-validate identity-recovery", "/api/")
add("audit.read", "audit/logs audit/stats audit/export", "/api/")
add("restore", "list detect submit complete dismiss withdraw", "/api/restore-backup/")
add("restore", "preview restore", "/api/restore-configuration/")
add("restore", "preview restore cancel resume discard reconcile confirm-device", "/api/restore-directory/")
add("restore", "list new-operation not-applied applied", "/api/restore-journal/")
add("restore", "list save-recovery reconcile", "/api/restore-safety/")
add("restore", "restore revert", "/api/revert-policy/")
add("history.read", "start cancel result jobs", "/api/drift-scan/")
add("audit.read", "lookup settings", "/api/drift-attribution/")
add("history.read", "snapshot search diff previous live", "/api/mcp/read-backup/")
add("restore", "preview approval_status", "/api/mcp/action-tools/")
add("history.read", `assess assess-start assess-status assess-jobs cis-catalog cis-fetch-pack cis-setting-names
  workspace-cis-work workspace-load workspace-open workspace-waiting-checks workspace-json workspace-csv
  workspace-pdf workspace-cis-pdf native-jobs native-info native-start native-assess native-history native-pdf native-csv native-json`, "/api/frameworks/")
add("config.edit", `workspace-cis-exception-add workspace-cis-exception-add-batch workspace-cis-exception-remove
  workspace-delete workspace-delete-assessment workspace-prune-history workspace-save native-delete native-cancel`, "/api/frameworks/")
add("restore", "create", "/api/frameworks/")

add("personal", "cis-sample-pdf load-ncsc", "/api/frameworks/")
add("personal", "oib-versions oib-downloads settings-explorer-categories settings-explorer-get", "/api/oib/")
add("history.read", `oib-source oib-load oib-compare oib-comparisons oib-conflict-scan
  oib-conflict-scan-saved settings-explorer-search
  settings-explorer-usage oib-assignment-snapshot oib-assignment-snapshots oib-policy-settings
  oib-policy-changes oib-review-update oib-assignments-read oib-groups oib-group-counts oib-group-lookup
  oib-filters oib-backup-options oib-runs oib-progress oib-accept oib-unaccept oib-validate oib-validations
  oib-validation-delete`, "/api/oib/")
add("restore", `oib-deploy oib-fix oib-undo oib-assign`, "/api/oib/")
add("history.read", `list get sources record-install releases compare resolve create-change-set discard change-preview`, "/api/baseline-upgrades/")
add("restore", `change-approve change-reject change-apply change-rollback-preview change-rollback-create`, "/api/baseline-upgrades/")
add("history.read", `list get discard retain check-again plan preview`, "/api/cis-remediation/")
add("restore", `assignment-scope assignment-plan assignment-continue fix approve reject apply retry rollback-preview
  rollback-create rollback-review rollback-approve rollback-reject rollback-apply`, "/api/cis-remediation/")
add("history.read", `list get customize snapshots from-snapshot save-version delete archive releases
  rebase-compare rebase-resolve rebase-discard compare-tenant compare-framework change-preview`, "/api/custom-baselines/")
add("restore", `rebase-apply deploy change-approve change-reject change-apply
  change-rollback-preview change-rollback-create`, "/api/custom-baselines/")
add("status", `get-status`, "/api/recovery-drill/")
add("history.read", `get-drill get-pdf`, "/api/recovery-drill/")
add("restore", `run delete-copies`, "/api/recovery-drill/")
add("status", `get-status portfolio-status`, "/api/health-review/")
add("config.edit", `list-findings list-runs run-review update-schedule acknowledge-finding set-finding-owner add-endpoint
  update-endpoint revoke-endpoint test-endpoint preview-payload`, "/api/health-review/")
add("history.read", `list get scan acknowledge mark-false-positive reopen portfolio-summary`, "/api/hygiene/")
add("status", `get-status add-channel update-channel revoke-disable-channel revoke-channel test-channel preview-event
  add-rule update-rule test-rule list-alert-suggestions preview-rule get-delivery retry-delivery
  revoke-rule update-audit-watch revoke-audit-watch run-watcher-check run-audit-watch list-audit-categories
  get-card-layout save-card-layout revoke-card-layout list-groups`, "/api/notifications/")
add("config.edit", `push-watcher-alerts revoke-pause-watcher watcher-preflight get-watcher-deploy
  export-watcher-alerts portfolio-copy-rules`, "/api/notifications/")
add("restore+config.edit", "watcher-deploy-start watcher-deploy-resume watcher-deploy-confirm", "/api/notifications/")
add("restore", "revoke-watcher-deploy", "/api/notifications/")
add("history.read", `list get policies target-objects target-groups target-group-counts plan preview`, "/api/promotion/")
add("restore", `approve reject apply retry rollback-preview rollback-create rollback-review rollback-approve rollback-reject
  rollback-apply`, "/api/promotion/")
add("history.read", `get-status get-report get-export generate`, "/api/reports/")
add("config.edit", `send save-settings remove-report`, "/api/reports/")
add("history.read", `summary detail portfolio-summary`, "/api/scores/")
add("history.read", `list-customizations get-customization list-standards get-standard list-adoptions get-adoption
  create-customization revise-customization retire-customization standard-create standard-publish-version
  get-standard-diff standard-adopt standard-configure standard-preview standard-plan standard-assess
  portfolio-adoptions standard-change-preview`, "/api/standards/")
add("restore", `standard-change-approve standard-change-reject standard-change-apply standard-change-rollback-preview
  standard-change-rollback-create`, "/api/standards/")
add("history.read", `list-runs get-run get-target discard-run policies targets target-objects target-groups target-group-counts
  plan status preview`, "/api/sync/")
add("restore", `approve reject apply retry rollback-preview rollback-create rollback-review rollback-approve rollback-reject
  rollback-apply`, "/api/sync/")

add("status", "list_tenants get_backup_health get_backup_schedule get_storage_health get_connection_health get_action_status", "mcp/")
add("history.list", "list_backups", "mcp/")
add("history.read", `get_backup_coverage get_backup_details get_policy_snapshot search_policies diff_backups
  what_changed_since_previous compare_backup_with_live`, "mcp/")
add("audit.read", "get_audit_log", "mcp/")
add("restore", "preview_restore request_restore", "mcp/")
add("backup.run", "start_backup", "mcp/")
