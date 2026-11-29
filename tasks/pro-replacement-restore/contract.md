# Pro replacement-tenant restore: contract between the desktop app and the licensing service

Decided by Ugur on 2026-11-29:

1. Enforcement lives in the licensing service: one record per license key, carried in the entitlement token.
2. One tenant pair (source, replacement) for the life of the key. Unlimited restore runs within the pair. Only support can reset it (delete the row).
3. The source tenant must still be connected and signed in (restoring without a source sign-in is a follow-up).
4. Same restore scope as MSP copies: Create copies only, never assigned, Default scope tag, no Replace in place, no Restore assignments.

MSP behaviour does not change. Tenant trials (reverse trial, source "trial", no key) cannot claim. No-card trial keys are keys and may claim; the record binds that trial key id only.

## Data (licensing service, Supabase)

Table `desktop_replacement_tenants`, RLS enabled, no policies (service role only):

| column | type | notes |
| --- | --- | --- |
| license_key_id | text primary key | Polar license key id (never the key string) |
| source_tenant_id | uuid not null | lowercase |
| target_tenant_id | uuid not null | lowercase, check source_tenant_id <> target_tenant_id |
| claimed_at | timestamptz not null default now() | |
| claimed_by_install_id | text not null | the installation that made the claim |

Insert is "insert if absent" (on conflict do nothing, then read back), so two racing claims settle on one row. Support reset is a manual `delete` of the row (runbook line in the PR).

## Token claim

Entitlement payload, version 2 only, new optional field:

```ts
replacement?: { source: string; target: string; at: number } // lowercase tenant GUIDs, at = claimed_at in Unix seconds
```

- Issued on every entitlement the service signs for a **Pro** key (benefit = Pro benefit) whose key id has a row: activate, refresh, the key path and the organization path alike, for every tenant of that key.
- A token that carries `replacement` is version 2 whenever the app accepts version 2 (`acceptsVersion2`), even for renewing keys without `keyExp`. Apps that do not accept version 2 get version 1 without the claim.
- Never issued for MSP keys.
- Desktop 0.5.x already ignores unknown version 2 fields, so old apps are unaffected.

## Claim endpoint

`POST /api/desktop-license/replacement`, same handler style, limits and error shape as `refresh`.

Request:

```json
{
  "key": "<license key>",
  "installId": "<installation id>",
  "appVersion": "0.6.0",
  "source": { "tenantId": "<guid>", "activationId": "<polar activation id>" },
  "target": { "tenantId": "<guid>", "activationId": "<polar activation id>" }
}
```

Errors use the service's usual shape `{ error: <message>, reason: <code> }`; the codes below are the `reason`.

Checks, in order:

1. The key validates (`checkKey`): granted, not expired, Pro or MSP benefit.
2. MSP key: `400 { reason: "not_needed" }` (MSP copies to other tenants without a claim).
3. source.tenantId <> target.tenantId, both GUIDs: else `400 invalid_request`.
4. Both activations exist on this key, are bound to their tenant and to this installId (same checks refresh uses). Else `403 { reason: "activation_mismatch" }` (or `tenant_limit` for a tenant outside the allowance).
5. Storage not configured or unreachable: `503 { reason: "storage_unavailable" }`.
6. Insert if absent, read back. Row equals the requested pair: `200`. Row names another pair: `409 { reason: "replacement_used", replacement: { source, target, at } }`.

200 response:

```json
{
  "replacement": { "source": "<guid>", "target": "<guid>", "at": 1764000000 },
  "entitlements": {
    "<source guid>": { "token": "...", "activationId": "..." },
    "<target guid>": { "token": "...", "activationId": "..." }
  }
}
```

Both tokens are freshly issued exactly like refresh issues them, with the claim. The service never logs the key.

## Desktop rules

- The replacement path applies to `/api/restore-backup` with `targetTenants` of length 1, `mode` "copy", `assignments` false, when the source and the target are both entitled **Pro** from the **same key** (`sub` equal, source "key" or "tenant") and neither is MSP.
- Allowed when both tenants' tokens carry the same `replacement` claim whose `source` is the restore's source tenant and whose `target` is the single target. A copy in the other direction (target back to source) is not covered.
- No claim yet: the gate answers 402 with `upgrade: "replacementRestore"` and `replacementClaim: "required"`; the wizard then shows a one-time confirmation and calls the claim IPC (source "key" only; with an organization license the message says the license key holder must set it). After a successful claim the wizard retries the run.
- A claim for another pair: 402 with `replacementClaim: "used"` and the recorded pair, which the wizard and the License page show with "Email support@tenuvault.com to change it."
- Everything else across tenants stays MSP (`bulkActions`).
