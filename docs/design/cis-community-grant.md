# Community Level 1 assessment grant

This is a proposed delivery contract. Until the service returns a usable grant and catalog, the desktop shows the existing Community preview. No grant is bundled with the app.

## Discover availability

The existing unauthenticated HTTPS `GET /api/desktop-license/health` response can include the optional top-level field `"cisCommunityAssessment": true`. Only the JSON boolean true enables grant requests. Missing, false, malformed or unreachable health responses leave the preview in place. The desktop shares this check with organization licensing, refuses redirects and caches the result in memory for two minutes. It requests no sign-in proof for Community assessment and sends nothing to the grant endpoint until a positive answer. This capability flag does not authorize downloads.

## Issue a grant

The desktop sends `POST /cis/v1/assessment-grant` to the built-in licensing origin over HTTPS, with JSON and an eight-second timeout. It refuses redirects. The desktop checks the selected Community tenant and signed-in account before requesting proof and again before using the response.

The body contains `level` (the number 1), `installId`, `appVersion`, `os`, optionally `tenantIdHash` when organization licensing advertises hash support, and exactly one of `idToken` for the organization's registered client or `publicClientProof` for the public client. Reuse the organization licensing issuer, audience, tenant, time and client validation rules. Derive the tenant from validated proof. Check eligibility, the single Community tenant per installation and service rollout before issuing. Never accept a tenant ID, hash or installation ID alone as proof. Never log proof or grant bodies.

Return HTTP 200 with JSON `{"grant":"cis1.<payload>.<signature>"}` and `Cache-Control: no-store`. Use unpadded base64url for the UTF-8 JSON payload and signature. Sign the ASCII bytes of `cis1.<payload>` with the active Ed25519 licensing signing key. The prefix is signed and makes the format distinct from a two-part paid entitlement. Limit the grant to 4096 characters.

| Required claim | Value |
| --- | --- |
| v | 1 |
| aud | cis-assessment |
| level | 1 |
| tenantId | Lowercase tenant GUID from verified proof |
| installId | Request installation ID |
| iat, exp | Integer Unix seconds, iat <= now < exp, lifetime at most 300 seconds |

The desktop tolerates up to 60 seconds of clock skew at issuance and expiry. The signed lifetime must remain positive and at most 300 seconds. No other claims are accepted. Return JSON with an error code for refusals. Use 400 for invalid_request or unsupported_level, 401 for missing_proof or invalid_proof, 403 for tenant_mismatch, community_limit or not_eligible, 404 for rollout_disabled, 429 with Retry-After for rate_limited, and 503 for temporarily_unavailable. Old services may return a plain 404. Limit issuance by installation and tenant. A failed discovery shows the preview without a licensing error.

## Use and limits

The main process requests a fresh grant for catalog discovery, pack loading and assessment admission, including checks of locally saved packs. It keeps grants in memory only. Only the grant travels as a bearer to the existing catalog, pack and recommendation list endpoints. The service must verify the signature, audience, time, installation eligibility and tenant on every download. Allow only these GET paths under `/cis/v1/`:

- `catalog` with Level 1 entries only, at most 50 benchmarks and 1 MB
- `packs/{benchmark}/{version}/1` with at most 64 policies and 8 MB
- `lists/{benchmark}/{version}/1` with at most 8 MB, optional with 404 when absent

Keep existing content schemas and identity checks. Reject other Levels and scopes, anonymous requests and invalid or expired grants. The desktop admits only a matching reference and a subset of a saved Level 1 delivery for the selected tenant. A running read-only assessment can finish after admission. The grant conveys no rights to reports, exceptions, tracking, remediation, assignment or portfolio. No tenant policies, findings or membership data are included in grant requests.
