# Shared administration and backup destinations

P1, P2 secondary S3 and P3 target 0.7.0. Release readiness depends on the gates below. The trial feedback establishes a need for two named administrators on one machine and automated off-machine storage. Windows, unattended execution, Amazon S3 specifically, and the need for S3 as the primary store are assumptions to validate.

## Backend milestone for 0.7.0

The [managed runner](../../src/main/managed-backup/runner.ts) takes a host-provided identity, tenant policy authority, storage and destination resolver. It runs one scheduled tick using Backup Reader, stages complete ordinary local backups before retention, and retries encrypted copies on idle ticks. [Policy history and claims](../../src/main/managed-backup/policy.ts) use service-owned SQLite. The host must authenticate every caller, bind each destination ID permanently to one approved location and provide the recovery key independently of the database. The prototype uses Pro and MSP for shared execution pending an entitlement decision.

The [copy queue](../../src/main/managed-backup/copies.ts) currently accepts complete ordinary ZIPs with explicit coverage up to the existing 128 MiB limit. It seals each with AES-256-GCM and a fresh HKDF salt. Keep a separate recovery key and the expected tenant and backup ID. The [targets](../../src/main/managed-backup/targets.ts) implement create-only folder and single-PUT S3 delivery with read-back. The worker does not delete remote objects.

This code is opt-in through dependency injection and has no production host yet. Before enabling it, implement the Windows service and authenticated IPC, installer and settings UI, destination enrollment and recovery UX, stale claim and commit-gap reconciliation, queue capacity and delivery monitoring, and key rotation. Verify Windows filesystem durability, interrupted network share copies and real AWS identity, encryption and retention settings. Azure primary staging, mixed and large runs, multipart and cloud runbook copies remain outside this milestone.

Run `npm run test:e2e -- test/managed-backup.e2e.test.ts` for the [handoff and recovery drill](../../test/managed-backup.e2e.test.ts). It runs the engine over synthetic Graph responses or replays an optional private JSON file from `TENUVAULT_MANAGED_LOKKA` with a tenantId and an items array of projected Intune device configuration records. Assignments are simulated as empty. The S3 drill uses synthetic data and a loopback HTTP endpoint with the AWS SDK. Neither drill changes a tenant or requires an AWS account.

## Recommended sequence

1. **P1 shared administration.** Prove that John can change the active configuration while Jeff is signed out. Make execution ownership visible. Add a Windows worker if the machine must run schedules with nobody signed in.
2. **P3 secondary copies and P2 S3 delivery together.** Build a small copy interface and exercise it with a folder destination, then ship Amazon S3 as its first cloud destination. A native S3 upload and recovery flow could satisfy the storage request.
3. **P2 primary storage as a separate decision.** Proceed if customers need inventory, comparison and restore directly from S3 without a local or Azure primary. Do not promise this as part of secondary copies.

P1 and the copy prototype can proceed independently once they agree on tenant, policy revision, runner and run identifiers. A personal installation should be able to use secondary copies without installing a shared service. CyberArk integration is outside these three priorities.

## Existing behavior and implications

| Evidence | Implication |
| --- | --- |
| [MSI deployment](../../docs-site/src/content/docs/deploy.mdx), [main process](../../src/main/index.ts), [backup keys](../../src/main/backup/keys.ts) | The MSI shares the executable. App state, token cache, workspace and keyring live under the signed-in user's protection. Moving those files into a common directory would expose unrelated data and break key access. |
| [Multi-admin setup](../../docs-site/src/content/docs/getting-started/multiple-admins.md) and [settings transfer](../../src/main/settings-transfer/) | A setup file seeds a second profile. Azure shares history and audit, while independent retention settings can delete the same backups. Import is a useful migration path, with no ongoing synchronization. |
| [Scheduler](../../src/main/backup/scheduler.ts), [background launch](../../src/main/backup/background-launch.ts), [cloud runner](../../docs-site/src/content/docs/backups/cloud.md) | Desktop scheduling depends on a user session. Backup Reader changes Graph identity. Azure Automation already runs independently for supported workloads, writes to Azure, and leaves cleanup to delegated desktop runs. |
| [Engine](../../src/main/backup/engine.ts), [storage paths](../../src/shared/backup-storage.ts), [ownership](../../src/shared/backup-ownership.ts) | One logical run can span two containers and a separate final run record. An early manifest or successful ordinary portion alone cannot prove a complete copy. |
| [Blob writer](../../src/main/backup/blob-writer.ts), [retention leases](../../src/main/backup/retention-lease.ts), [local store](../../src/main/storage/local-blob-store.ts) | Existing paths rely on Azure conditional operations, leases and local filesystem protections. A generic upload method cannot safely replace primary storage. |

## P1 · Shared administration on one Windows host

**First pilot.** Two Windows profiles, one MSI, one tenant, one existing Azure storage account, individual Microsoft sign-ins. Azure is the shortest path to shared history. If the customer prohibits Azure, move the local storage milestone ahead of the pilot. Do not require Azure for the eventual local deployment.

### P1.1 · Configuration and handoff

- Define a versioned per-tenant policy containing tenant and app IDs, scope, destination references, retention, schedule, time zone, runner, enabled state and revision. Share last run, next run, pending changes and copy health. Keep UI preferences, tokens, personal review data, delegated restore state and consent local.
- Prototype a Windows service with a restricted service identity, service-owned transactional state and local named-pipe API. Install it only for opt-in shared mode through the MSI. Authenticate the OS caller, check configured group membership per tenant and operation, and restrict enrollment to an authorized administrator. Do not accept caller-supplied actor names. Microsoft authorization still governs tenant reads and writes.
- Start with one authorized operator group. Reject other users. Separate destination enrollment and changes to trusted locations from routine scheduling. Record caller SID, verified Microsoft identity where available, tenant, time, revision and redacted changes. Never let a settings editor redirect backups to an arbitrary path or bucket.
- Add **Join this computer's setup**. Discover only authorized tenants, sign in personally, verify access and load the policy. Save with an expected revision. Show conflicts and require review. All managed clients consume the same retention and scope at run start. If policy cannot be verified, block managed changes and cleanup. Keep restore interactive under the acting admin and preserve existing confirmation, preview and journal requirements.
- Import an allowlist from the current profile with a review screen. Never copy a profile, token cache or personal certificate. Inventory existing desktop and cloud schedules with the operators. Pause participating personal schedules before cutover, explicitly flag inaccessible profiles and older clients, and show any external schedules the service cannot control. A host lock cannot coordinate unrelated computers or cloud jobs.

**Pilot gate.** Jeff enrolls, signs out and John signs in without reinstalling or receiving Jeff's credentials. John changes scope and retention, sees the shared history and can perform permitted manual operations. Jeff sees the revision on return. A stale editor cannot overwrite it. An unauthorized profile cannot enumerate tenants. Test two simultaneous RDP sessions, loss of service, upgrade and rollback.

### P1.2 · Execution and local storage

- First prove the scheduler, backup engine, networking, licensing and certificate access can run outside the interactive Electron session. Extract a runner with injected storage, clock, authorization and notification dependencies. Test on a clean Windows VM after reboot. If Azure Automation already meets the requirement, surface its ownership and link to its management path. Do not imply that changing a desktop schedule edits a runbook.
- For unattended Windows runs, provision an independent read-only Backup Reader identity with service-accessible certificate and scoped storage rights. Verify workload coverage and expiry. Pause unsupported jobs with a reason. No delegated fallback, shared human login or automated restore. Preserve the existing restriction on Azure cleanup by Backup Reader.
- Persist a unique claim per tenant, schedule and occurrence, a per-tenant execution lock, heartbeat and recovery state. Route managed manual starts through the same coordinator while retaining the caller's delegated execution. Reconcile ambiguous commits before retry. Test crash after commit, duplicate ticks, DST, expired credentials and license transitions.
- For local mode, give the service its own protected keyring and encrypted store. Authorize tenant-scoped reads through the broker, never distribute master keys to every client. Require tested recovery export before migration. Import existing data through verified reads into a separate location, preserve originals, and compare inventory and hashes before switching. Test recovery on a replacement host. Validate network share access under the actual runner identity.
- Roll back by draining jobs, disabling shared scheduling and enabling one chosen personal schedule after verifying its settings. Keep prior backups and recovery material. Never silently revert to a stale personal policy.

**Release gate.** With both users logged out, a scheduled backup completes once after reboot, or the UI explicitly identifies a separately managed cloud runner. Record who changed the schedule and which identity ran it. Verify the next authorized cleanup uses the shared retention policy.

## P3 · Automatic secondary copies

**Scope.** One optional secondary per tenant for new, complete desktop or service runs. Start with a separate folder or network share for testing. Add S3 through P2. Cloud runbook output needs a separate discovery worker or runbook integration and must be labeled uncovered until implemented. Historical backfill is explicit.

1. Add a committed-run descriptor to the engine after final manifests, run record and time markers are resolved, before cleanup. Include tenant, source, run ID, immutable file identities, ordinary and large companions, and destination revision. Check full run coverage independently of retention eligibility. Show incomplete, failed and ambiguous runs as skipped or needing review. Never advertise partial protection.
2. Journal the copy intent durably. Reconcile committed runs against the journal after crashes, including the gap between commit and enqueue. Pin pending sources against participating cleanup or stage an encrypted snapshot before allowing deletion. For independently managed Azure writers, require durable staging or verified version availability before claiming protection. Report missing sources, queue age and disk pressure. Bound staging space, alert on exhaustion and require an explicit audited decision to abandon outstanding work.
3. Stream a versioned encrypted recovery package using a reviewed authenticated encryption library and a separately recoverable key. Reuse [ordinary archive validation](../../src/main/backup/archive.ts) and [large and mixed archive handling](../../src/main/backup/large-archive.ts). Verify format coverage before reuse. Preserve ownership, final records, companion links and optional group snapshots. Accept v1 without a group file and verify v2 hashes when declared. Preserve current size limits and refuse unsupported content visibly. Never stage plaintext exports.
4. Use a stable tenant, source run and destination identity for deduplication. Persist the original package digest and key version across retries. Publish a completion record last, after verifying the stored bytes. Reconcile timeouts against that record. Reject mismatches. Do not follow destination edits for queued data without approval. Use bounded retries, a manual retry action and restart recovery.
5. Show primary outcome and secondary state separately, including last verified copy, lag and actionable errors. A failed transfer must not rerun Graph collection. Keep secondary retention independent, with no propagated deletes. Explain destination lifecycle costs and how to recover if the primary disappears.
6. Provide **Recover from secondary** on a clean installation. Select a verified package, unlock with separately held recovery material, validate tenant and integrity, then review and import through existing flows. Never write directly to the live tenant from the transfer worker.

**Gate.** Simulate offline storage, access loss, key rotation, tampering, disk full, process termination during upload and retention overlap. Restore an ordinary v1, a v2 with groups, a large-only and a mixed run on a clean installation without the original profile. Compare content and restore previews. Reject missing companions and cross-tenant packages.

## P2 · Amazon S3

### P2.1 · Native secondary destination

- Implement test access, upload or resume, verify, list completed packages and retrieve. Start with customer-owned general-purpose AWS buckets, explicit region, expected owner and tenant prefix. Use the AWS SDK in the worker or main process. Exclude arbitrary S3-compatible endpoints initially.
- Validate a refreshable AWS identity in the actual execution context. Evaluate IAM Roles Anywhere for Windows outside AWS and instance roles for EC2. Interactive SSO alone is insufficient for signed-out jobs. Keep secret material out of profiles exported by settings transfer, renderer messages and logs. Document prefix-scoped upload, verification and multipart permissions, separate recovery access, and any required KMS permissions. No general delete grant.
- Stream multipart uploads with bounded concurrency, persisted part state and checksums. Do not treat multipart ETags as content hashes. Use conditional publication, verify the expected object version and checksum, and read back if necessary. Test customer-required SSE-KMS, versioning, Object Lock, interrupted completion and denied operations in an isolated AWS account. Document incomplete upload cleanup.
- Run a disaster recovery exercise using only the bucket, authorized recovery identity and separately stored recovery material. Include transfer cost and elapsed time for a representative large run.

### P2.2 · Optional primary provider

Inventory every Azure-specific consumer before estimating delivery. Cover setup, request routing, inventory, backup, comparison, drift, restore, audit, journals, retention, licensing, migration and scheduled identities. Define capability contracts and run the local and Azure regression suites before introducing S3. Keep Azure Automation explicitly Azure-only unless separately extended.

Prototype tenant isolation, conditional creation, consistent pagination, object version checks, writer coordination and replacement protection under concurrent cleanup. S3 versioning and Object Lock do not implement Azure leases. Start with read-only browsing and restore preview, then creation. Keep automated deletion disabled until a proven coordination mechanism prevents removing the last valid recovery point during concurrent changes. Require migration verification and a reversible switch with the old store retained.

## Decisions for the trial call

| Ask | Decision affected |
| --- | --- |
| What must John change while Jeff is away, and must backups run with everyone signed out? | Configuration handoff versus an unattended Windows service |
| Which OS, installer, storage location and scheduled workloads are in use? Is Azure allowed? | Azure pilot versus local encrypted broker first |
| Is AWS a second protected copy or the only permitted live store? | Stop at P2.1 or fund P2.2 |
| What are the largest run, acceptable copy delay, recovery time, required retention and AWS identity controls? | Staging capacity, retry policy, recovery tests and AWS integration |

## First engineering work

- Build a two-session Windows proof of concept for authorized policy edits, revision conflicts and one scheduled claim. Measure service packaging, upgrade and identity feasibility before estimating P1.
- Build fixture-driven committed-run discovery and recovery tests before the upload UI. Verify behavior for immutable mixed manifests, missing files and a crash before enqueue.
- Prove AWS identity renewal, multipart verification and clean-host recovery in a test bucket. Use those results to size the S3 work. Decide entitlement and support scope before release.
