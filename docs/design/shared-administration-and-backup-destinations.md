# Shared administration and backup destinations in 0.7.0

The target covers P1 shared Windows administration, P2 Amazon S3 as a secondary destination and P3 automatic encrypted copies. Local storage and Azure remain the primary stores. S3 as a primary would require discovery, restore, locking, audit and retention support. Historical export and Azure Automation backfill are outside this release.

## P1 · Windows administration

[Operator setup](../../docs-site/src/content/docs/getting-started/multiple-admins.md) describes the machine-wide install, reader enrollment, license renewal and update procedure. Each tenant has its own virtual Windows service identity, data directory and operator group. The [native host](../../native/managed-backup/Service.cs) authenticates local pipe calls and supplies the caller SID. [The worker](../../src/main/managed-backup/worker.ts) owns the certificate, recovery key and policy database. Only the public registration and setup details pass through the onboarding flow. Operator membership includes permission to export the service recovery key.

The host starts a private copy of the installed `TenuVault.exe --managed-worker <tenant>` under Program Files. The packaged helper checks the inherited token's user SID against the tenant's virtual account. The worker uses a separate profile under ProgramData and the desktop build's verification keys. The service reports readiness only after its own named pipe completes a version handshake with the worker.

The NSIS installer has custom hooks, but the per-machine MSI configuration has no matching stop and restart hooks for dynamically named tenant services. A private copy keeps desktop file replacement independent of service activity. Run `-Update` per tenant after desktop upgrades to replace the host, application and keys together. The previous installation remains available until the new service passes the pipe check.

[Policy history](../../src/main/managed-backup/policy.ts) records revisions and rejects stale writes. The service claims one scheduled occurrence at a time, skips occurrences before enrollment, respects blackout windows and retries eligible failures. A lost final response leaves a durable record for the next retry. The worker checks the original manifest and any separate final record before replaying the occurrence. A restart retires an interrupted occurrence because its final write may have succeeded. Later occurrences continue. The desktop and the service have separate schedulers. Other profiles and Azure Automation require explicit coordination.

The service writes encrypted local history, readable by authorized operators with the recovery key, or uses the deployment's Azure account. The service cannot delete Azure blobs. Site administrators must coordinate delegated retention on every desktop with write access. Pro and MSP are the assumed entitlements for service scheduling and new secondary copies.

## P2 and P3 · Delivery and recovery

[Storage settings](../../docs-site/src/content/docs/settings.md#secondary-copies) describe folder and S3 setup. The SDK binds requests to the configured owner, region and prefix. Enrollment tests write and read back a small marker. Publication uses conditional writes, SHA-256 checksums, multipart upload above 8 MiB and read-back verification. A failed transfer never rolls back the primary. Destinations own their retention and incomplete multipart cleanup.

Before the final manifest write, the [backup engine](../../src/main/backup/engine.ts) records an encrypted copy intent for eligible runs. A separate [queue](../../src/main/managed-backup/copies.ts) checks the committed manifest or immutable split-run record before reading payloads. Storage authorization is requested for each read. Pending source reads defer subsequent pruning by that runner. A missing or ambiguous source remains pending for retry or confirmed discard. The queue retains encrypted payloads until verified and can retry without another Graph backup.

Ordinary archives use the existing ZIP limits. Mixed and large runs stream up to 32 GiB through 16 MiB encrypted segments. Each object uses AES-256-GCM and HKDF with a random salt and authenticated key fingerprint. The encrypted catalog is published last. Keep the catalog, all its parts and the original recovery key. Recovery validates the tenant, backup identity, inventory and optional group snapshots. A second read during large imports verifies the content digest before publishing the local result. No recovery action writes to Microsoft.

## Reproducible checks

* Run `npm test`, `npm run typecheck`, `npm run lint`, `npm run build` and `npm run smoke` for the desktop and queue. The large storage isolation tests exercise local and emulated Azure commits.
* Run `npm run test:e2e -- test/managed-backup.e2e.test.ts test/managed-s3.e2e.test.ts`. Set `TENUVAULT_S3_EMULATOR` to a disposable loopback HTTP endpoint for multipart tests. The optional `TENUVAULT_MANAGED_LOKKA` file contains a tenantId and an items array of projected Intune device configuration records. Assignments are simulated as empty.
* From an elevated Windows terminal, build the native helpers with `node scripts/build-mcp-bridge.mjs --all-arches` and run `node scripts/test-managed-service.mjs`. Windows CI packages a disposable build with a throwaway verification key. The smoke test checks Session 0 startup, operator requests, local copy delivery, rollback, update and removal. The normal installer build runs separately.
* Before release verify two independent operator profiles and a denied profile, an actual signed installer upgrade, a scheduled run while signed out using an enrolled Microsoft reader, and a real AWS bucket with owner enforcement, KMS and lifecycle policies. A loopback service cannot establish those cloud guarantees.
