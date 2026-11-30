# Pro restore into the other tenant of its license: contract

Decided by Ugur on 2026-11-30, after a customer call: "Add Pro restore into the license's other tenant to 0.6 and rework #405 around it." This replaces the 2026-11-29 "one replacement tenant for the life of the key" design.

Use cases: a Pro license covers two tenants, production and a dev or test tenant. Restore a production backup into dev for a representative test environment, or rebuild a lost tenant in a replacement tenant licensed by the same key.

## Rule

A Pro tenant may restore items from its own backups into the other tenant of the same license:

- both tenants are entitled Pro tenants licensed by the same key (this computer's key, an organization license of that key, or one of each), compared by `licenseGroup`, an opaque hash of the token's `sub` (the Polar license key id, never the key or the id itself); or
- both tenants run a Pro trial on this computer (source `trial`).

Refused, and left to MSP: a third tenant, a tenant of another key, a Pro tenant with a trial tenant, Community, MSP-to-Pro, missing or unreadable license data.

Scope, as MSP copies today: Create copies only, unassigned, Default scope tag, one target per run, dependencies restored first and referenced. Bulk runs (`bulk`, two or more targets), Replace in place and Restore assignments stay MSP.

MSP keeps restoring into any number of connected MSP tenants.

## Where it is enforced

- `src/shared/other-tenant-restore.ts`: `otherTenantOfLicense(tenants, source, target)`, the rule on license status.
- `src/main/api/plan-gates.ts`: `planGuard(planOf, otherTenantOf)`. For `/api/restore-backup` with exactly one target, copy mode, no assignments, no `bulk` and no approval step, both plans are resolved first (refreshing expired tokens), then the rule is read. A match swaps `bulkActions` for `otherTenantRestore` (Pro); every other feature the restore uses is still checked on both tenants. No match, no hook, or a hook that throws keeps `bulkActions` (MSP) and answers 402 with `OTHER_TENANT_RESTORE_NOTE`.
- `src/main/index.ts`: wires the hook to `license.status([]).tenants`.
- The restore wizard and the License page read the same rule for what they show; they enforce nothing.

## Licensing service and tokens

No change. No new claim, endpoint or table; no token version or shape change (RELEASING.md licensing invariants). `licenseGroup` is computed in the app from the existing `sub` and appears only in the in-app license status.

The licensing service half of the earlier design, ugurkocde/TenuVault-Website#187, is no longer needed. It stays open for Ugur to close.

## Relation to Copy to Tenants

Copy to Tenants (`src/main/license/same-license.ts`, `proPair`) accepts, since #399, any two entitled tenants with Pro, a Pro trial or MSP, each with its own license. This restore rule is the stricter same-license rule the 2026-11-30 decision names, so the two differ for tenants of different keys and for a Pro tenant paired with a trial tenant. See the PR body.
