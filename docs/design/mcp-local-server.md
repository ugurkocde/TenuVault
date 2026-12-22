# Local MCP Server for TenuVault Desktop (v0.7 Design)

- **Status** — Implemented on the 0.7 integration branch. See the [setup guide](../../docs-site/src/content/docs/mcp/index.md) and [release verification](../../RELEASING.md#verify-the-local-mcp-server).
- **Target version** — `0.7.0`
- **Author:** Design-first pass (independently reviewed by Muse Code + Ugur's decisions recorded)
- **Scope:** Local Model Context Protocol (MCP) server inside TenuVault Desktop, bundled signed `stdio` bridge, guarded write/restore confirmation flow, and new `Local MCP` sidebar screen with one-click client setup.

---

## Implementation notes

The sections below preserve the design history. The 0.7 implementation uses **Local MCP** in the sidebar. **Configured** indicates a matching client entry. **Test local server** checks the bundled bridge. A call in **Recent activity** verifies a particular client. Clients using cloud models send tool results outside the Microsoft tenant to their AI provider, even in read-only mode.

Setup uses a separate catalog of signed-in, eligible tenants. Activation requires an explicit selection. The server intersects the saved IDs with current connections and rechecks entitlements on each call, including both sides of a cross-tenant copy. A new customer or a preview configuration with no selection never grants implicit access. All clients share the same selection. Turning off Local MCP clears it. The managed `DisableLocalMcp` policy disables setup and the server at startup.

The GitHub Copilot entry writes Copilot Global for the CLI and current Copilot sessions in VS Code. A separate VS Code entry supports editor-managed profiles. Local Codex sessions in ChatGPT desktop, IDE extensions and Codex CLI use the same local configuration. Claude Desktop and Claude Code have separate entries. Current Devin Local and older Windsurf clients use separate files. The [client guide](../../docs-site/src/content/docs/mcp/clients.md) lists the supported installation paths and limitations.

Read-only mode always hides both action tools. Turning the server off revokes direct HTTP access and resets guarded actions and background launch. MCP can check existing assignment groups. Remapping, recreating groups and directory recovery require the desktop wizard. A supported Entra configuration uses its own single-item guarded review. The release registry and lab-only scope remain separate.

The approval queue uses the destination tenant for consent, entitlement and the write lock. Policy restores, backup jobs and configuration restores use their existing desktop audit paths. The MCP action ID is the correlation ID. Rechecking an Intune approval only reads the approval state. Submission and completion remain in TenuVault.

The server sends instructions at initialization to start with `get_backup_health`, report missing evidence and stop. A client's independent desktop, shell and file permissions are outside the server's control. The desktop discloses this at setup and in the client guide. The Go bridge can retry the five new reads after a restart.

Manual approvals are verified in main by a one-shot `tenuvault-verify` helper before the queue can execute. A fresh macOS LocalAuthentication context or Windows Hello request is bound to the operation, request number and tenant. The queue checks the preview hash, gates and expiry again afterwards. The same prompt guard covers enabling guarded actions, unattended starts, direct HTTP and token copy. Earlier preview privileges reset once. The extension includes only the stdio bridge.

## 0. Goal, Privacy Boundary & Repository Constraints

TenuVault 0.7 adds a **local MCP server** so Intune and Entra administrators can chat with their TenuVault backups from local AI clients—asking what changed, comparing two snapshots or checking a policy against the live tenant, searching policies, and triggering guarded actions like restores or backups—with **zero TenuVault cloud relay** and **zero Microsoft Graph credentials exported to AI clients**.

> **Important AI-provider data boundary:** While the MCP server itself runs 100% locally on the admin's device, any tool response returned to a cloud-backed AI client (e.g., Claude Desktop, Cursor, Codex, VS Code Copilot) is transmitted by that client to its configured AI model provider. The `Local MCP` screen will display this clearly, and MCP read tools redact high-risk secret/script payloads by default (§3.1).

Five concrete facts from the current TenuVault codebase (`0.6.5`) shape this design:

1. **Local backups are encrypted at rest.** `LocalBlobStore` (`src/main/storage/local-blob-store.ts:14`) stores local backups under `<root>/tvlocal-<tenantId>/{intune-backups,intune-backups-large}/*.tvb` (default `<root>` is `Documents/TenuVault Backups/`, configurable via `backup.localFolder`; Lab builds use `Documents/TenuVault Lab Backups/`). Files use keyed-HMAC filenames and AES-256-GCM encryption (writing `TVB2`, reading both `TVB1` and `TVB2`, with HKDF-derived keys managed by `BackupKeys` in `src/main/backup/keys.ts`). An external script cannot read local backups directly from disk.
2. **Auth, keys, and licenses are bound to Electron `safeStorage`.** MSAL delegated tokens (`userData/token-cache.bin`), tenant connections (`userData/app-state.bin`), `BackupKeys`, and Ed25519-signed license entitlements all decrypt inside Electron's main process (`src/main/auth/stores.ts`, `src/main/license/service.ts`).
3. **All core engines already live in Electron main.** `ApiHost` (`src/main/api/host.ts`), `BackupEngine` (`src/main/backup/engine.ts`), `DriftJobs` (`src/main/drift/jobs.ts`), `Restorer` (`src/portal/lib/policies/graph-restore.ts`), `IdentityRestoreService` (`src/main/restore/service.ts`), `DirectoryRestoreService` (`src/main/restore/directory-service.ts`), `planGuard` (`src/main/api/plan-gates.ts`), `disclaimerGuard` (`src/main/disclaimer.ts`), and `AuditSink` (`src/main/api/audit-sink.ts:79`, backed by `AuditStorageService` in `src/portal/lib/audit/storage.ts:70`) already run in main.
4. **Electron's `RunAsNode` fuse is intentionally disabled.** `electron-builder.config.cjs` and `scripts/check-fuses.cjs` enforce ASAR integrity, `onlyLoadAppFromAsar`, and disable `RunAsNode`, `EnableNodeOptionsEnvironmentVariable`, and `EnableNodeCliInspectArguments`. We **cannot** invoke the TenuVault binary with `ELECTRON_RUN_AS_NODE=1` to run a Node `stdio` MCP script, and we will not weaken those security fuses.
5. **Intune admins cannot be assumed to have Node.js or `npx`.** Many Windows Intune workstations lack Node.js or block ad-hoc npm downloads. One-click setup must work with zero external runtime prerequisites.

---

## 1. Transport & Process Architecture

### 1.1 Recommended Architecture: In-Process Local Server + Bundled Signed `stdio` Bridge

```mermaid
flowchart LR
  subgraph Client["Local AI Client (Claude Desktop, Claude Code, Codex, VS Code, Cursor, Windsurf)"]
    C["MCP Client"]
  end

  subgraph Bridge["Bundled Signed Binary (extraResources)"]
    B["tenuvault-mcp / tenuvault-mcp.exe\n--channel stable|lab\n(stdio <-> local authenticated HTTP)"]
  end

  subgraph App["TenuVault Electron Main Process"]
    H["Local MCP HTTP Server\n127.0.0.1:47621/mcp\n(Origin + Host + Bearer + Session checks)"]
    A["McpRouteAdapter\n(resolves tenant GUID + apiBody)"]
    Q["Pending Action Queue\n& Guardrails"]
    E["ApiHost.dispatch & Main Engines\n(LocalBlobStore, DriftJobs, Restorer,\nBackupEngine, AuthManager, planGuard,\ndisclaimerGuard, AuditSink)"]
    UI["Renderer Window\n(MCP Sidebar + Confirm Modal)"]
  end

  C <-->|"stdio (JSON-RPC 2.0)"| B
  B <-->|"127.0.0.1 Streamable HTTP\n(reads 0600 mcp-runtime.json)"| H
  C -.->|"Optional direct Streamable HTTP\n(Advanced mode)"| H
  H --> A
  H --> Q
  Q <-->|"handleTrusted IPC\n(returnToApp + modal)"| UI
  A --> E
  Q --> A
```

#### Component A: In-Process MCP Server (`src/main/mcp/`)
- Built with the official `@modelcontextprotocol/sdk` using **Streamable HTTP** (`POST /mcp`, `GET /mcp`, `DELETE /mcp`) on Node's built-in `http.Server`.
- **Loopback-only binding:** Binds strictly to `127.0.0.1` (never `0.0.0.0`). Default port `47621` for Stable (`47622` for `build:lab`), with automatic fallback to an OS-assigned loopback port if occupied.
- **DNS rebinding & origin protection:**
  - Reject any request carrying a non-empty `Origin` header with `403 Forbidden`. *(This is intentionally stricter than the MCP Streamable HTTP spec's origin-allowlist baseline because no browser-hosted client is supported locally.)*
  - Validate the `Host` header strictly against `127.0.0.1:<port>` or `localhost:<port>`; reject anything else with `403 Forbidden`.
  - Enforce `Content-Type: application/json` on `POST /mcp` and rate-limit failed authentication attempts (e.g., 10 failures/minute → 60-second cooldown).
- **Session lifecycle:**
  - Every `Mcp-Session-Id` is bound to the authenticating token class (ephemeral bridge vs. Advanced persistent HTTP), expires after 30 minutes of inactivity, and has all open `GET /mcp` SSE streams cleanly closed when the MCP server stops or TenuVault exits.
  - When the user toggles Read-Only ↔ Guarded Actions mode, the server sends `notifications/tools/list_changed` to active sessions (and rejects disallowed write calls at the handler level even if a client caches an older tool list).
- **Local authentication & threat boundary:**
  - Every request requires `Authorization: Bearer <token>` verified with `crypto.timingSafeEqual`.
  - **Two token modes:**
    1. **Ephemeral session token (for the bundled `stdio` bridge):** Generated fresh (`32` random bytes, base64url) alongside a random `instanceId` on every MCP server start and written atomically to `<userData>/mcp-runtime.json` (`{ version, protocolVersion, instanceId, pid, port, endpoint, token, startedAt, channel }`). Deleted cleanly on shutdown/stop, and overwritten atomically on startup if a stale crash file remains.
    2. **Optional persistent HTTP token (Advanced mode):** If the user explicitly enables direct local HTTP access, a separate rotatable token is stored encrypted via `safeStorage` in `app-state.bin` and accepted only while Advanced HTTP mode is enabled.
  - **Owner-only ACLs & shared-host threat model:** On macOS/Linux, `mcp-runtime.json` is created atomically with mode `0600`. On Windows, TenuVault writes to a temp file and applies a restrictive current-user SID + `SYSTEM` DACL (stripping inherited ACEs via Win32 `SetNamedSecurityInfo` / `icacls` before writing token bytes) so other local accounts on shared admin jumpboxes/AVD hosts cannot read the token even though `127.0.0.1` is host-local. *(We chose loopback HTTP + DACL-protected runtime file over Windows Named Pipes / Unix sockets so the bridge and optional Advanced HTTP mode share `@modelcontextprotocol/sdk`'s standard `StreamableHTTPServerTransport` without custom pipe shims.)* Any process running as the **same OS user** can read `mcp-runtime.json` and connect—and self-report any client name—which is why **in-app confirmation inside TenuVault** (§4), not local transport identity, is the authorization boundary for every write.
- **`McpRouteAdapter` & `ApiHost.dispatch` integration (`src/main/api/host.ts`, `src/main/features/deps.ts:103`):**
  - Portal routes expect desktop-injected credentials and explicit tenant/storage fields (`tenantId`, `appId`, `clientSecret: DELEGATED_CLIENT_SECRET`, `storageAccountName`, `subscriptionId: "local"`, `resourceGroupName: "local"`). Raw MCP tool arguments cannot be forwarded directly to `ApiHost.dispatch`.
  - `McpRouteAdapter` resolves the target tenant **before** dispatch: if `tenantId` is omitted and exactly one tenant is shared and connected, it binds that GUID; if multiple tenants are shared and connected and `tenantId` is omitted, it requires an explicit `tenantId` (avoiding ambient-tenant races, since `host.ts:82` binds connections only when a GUID `tenantId` is present). It then loads the tenant's `TenantProfile` and builds the payload via `apiBody(tenantId, profile, routeBody)` (`src/main/features/deps.ts:103`).
  - `ApiHost.dispatch` is extended to accept optional `initialMetadata` (carrying `trigger: "mcp"` and `correlationId: actionId` on `ExecutionMetadata`) so `ApiHost`'s existing `bindConnections`, `withRouteTenant`, `planGuard`, `disclaimerGuard`, and `onHandled` audit recorder (`src/main/index.ts:1030`) run through **one canonical path** with zero duplicate audit entries.

#### Component B: Bundled Signed Native `stdio` Bridge (`native/mcp-bridge/`)
- A zero-dependency static binary (`tenuvault-mcp` on macOS/Linux, `tenuvault-mcp.exe` on Windows) written in **Go** (cross-compiled for macOS `arm64`/`x64`, Windows `arm64`/`x64`, and Linux `x64`/`arm64`).
- **Scope:** Full MCP `stdio` ↔ Streamable HTTP bridge (~600–900 LOC + unit/integration tests) handling `POST /mcp` JSON and SSE streaming responses, optional `GET /mcp` server-to-client notification streams, progress/cancellation forwarding, `instanceId` health verification (preventing stale PID/port-reuse misrouting), and transparent reconnect/handshake replay when TenuVault restarts.
- **Channel & `userData` discovery:** Lab builds use a separate `TenuVault Lab` `userData` folder (`src/main/index.ts:198`). Client configs invoke the bridge with `--channel stable` (default) or `--channel lab` (plus optional `--runtime-file <path>` for tests), so one binary cleanly locates `<OS userData>/TenuVault[ Lab]/mcp-runtime.json` without needing environment variables or tokens in client configs.
- **Packaging & signing:** Bundled via `extraResources` (`resources/mcp/tenuvault-mcp[.exe]`) in both `electron-builder.config.cjs` and `electron-builder.lab.config.cjs`. Windows signing extends `scripts/sign-capture-helper.cjs` (which currently signs only Windows `app-backup/TenuVault.Capture.exe`) to sign `mcp/tenuvault-mcp.exe` with Azure Trusted Signing; macOS signing explicitly signs and verifies `Contents/Resources/mcp/tenuvault-mcp` with Developer ID + hardened runtime (`codesign --verify --strict --options=runtime`) as part of notarized DMG/ZIP builds.
- **Why a tiny native bridge instead of alternatives:**
  | Approach | Pros | Cons / Verdict |
  |---|---|---|
  | **In-process HTTP + signed Go `stdio` bridge (Recommended)** | Works with `stdio`-only clients (Claude Desktop) and all editors/CLIs; zero Node.js/`npx` dependency; zero tokens in client configs; preserves `RunAsNode` disabled fuse; fast (<10 ms) startup. | Adds Go build & macOS/Windows helper signing steps in CI/release. |
  | Direct Streamable HTTP only (`127.0.0.1`) | No bridge binary needed. | **Fails on Claude Desktop `claude_desktop_config.json`** (which only supports `stdio`); naive setup puts static bearer tokens in client configs (or requires per-client env-var/input-prompt setup like Codex/VS Code) and breaks if port changes. |
  | `npx tenuvault-mcp` Node bridge | No native binary signing. | Breaks on Windows Intune admin machines without Node.js or behind corporate npm proxies. |
  | Re-enable Electron `RunAsNode` fuse | Reuses Electron's bundled Node. | Security regression; violates `scripts/check-fuses.cjs` hardening. |
  | Standalone MCP server reading disk directly | Works when app is closed. | Cannot decrypt `LocalBlobStore` (`safeStorage` keys), cannot reuse MSAL tokens, cannot run in-app confirmation dialogs. |

### 1.2 Behavior When TenuVault Is Minimized, Closed, or Restarted
- **Minimized to system tray / menu bar (`AppTray`):** Works transparently. Main and the MCP server stay active; any write confirmation calls `returnToApp()` (`src/main/index.ts:2891`) to unhide/focus the window.
- **Completely closed (spec-compliant handshake—no fabricated sessions):**
  - The bridge **never** fabricates a fake `initialize` / `tools/list` response (which would desynchronize MCP sessions and cause clients to cache an empty/stale tool list).
  - **Default (auto-launch OFF):** When `mcp-runtime.json` is absent or fails authenticated `instanceId` verification, the bridge returns a clear JSON-RPC error during `initialize`: *"TenuVault is not running. Open TenuVault (or enable 'Auto-launch in background' in TenuVault → MCP) and reconnect."*
  - **Opt-in toggle ("Auto-launch TenuVault in background when an AI client connects"):** Stored in a non-secret flag file `<userData>/mcp-bridge-prefs.json`. When enabled, the bridge **buffers** the client's `initialize` request, spawns TenuVault with `--hidden` (via existing single-instance/tray startup), waits up to 10 seconds for `mcp-runtime.json` to pass `instanceId` health verification, and forwards the real `initialize` handshake cleanly.
- **TenuVault restarted while an AI client stays open:** If the bridge hits `ECONNREFUSED` or HTTP `404` (unknown `Mcp-Session-Id`), it re-reads `mcp-runtime.json`, establishes a fresh session by replaying the cached `initialize` + `notifications/initialized` handshake against the new `instanceId`, and retries only safe read requests (never silently retrying a mutating write call).

---

## 2. Per-Client Connection Support (Verified Against Current Docs)

Every client Ugur mentioned is evaluated honestly below—splitting **Truly Local** vs. **Cloud-Only / Conditional** without hand-waving.

| Client | Truly Local Today? | Transport Used | Config Path / Install Mechanism | Honest Caveats |
|---|---|---|---|---|
| **Claude Desktop** | **Yes** | `stdio` (via `tenuvault-mcp --channel ...`) | **JSON:** `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS), `%APPDATA%\Claude\claude_desktop_config.json` (Windows, plus MSIX Store virtualized `%LOCALAPPDATA%\Packages\Claude_<pfn>\LocalCache\Roaming\Claude\`, resolved dynamically from the installed Claude package family).<br>**Bundle:** Platform-specific `.mcpb` Desktop Extension (`manifest_version: "0.3"`, `server.type: "binary"`). | `claude_desktop_config.json` **only supports `stdio`** (rejects raw `"url"` entries) and requires a full quit & restart after edits. An exported `.mcpb` embeds a frozen copy of the bridge binary for the current OS/arch (survives TenuVault moving on disk via `mcp-runtime.json`, but needs re-export if a future version bumps bridge protocol). Public Anthropic directory listing is post-0.7. |
| **Claude Code** | **Yes** | `stdio` (or local `http`) | CLI: `claude mcp add --scope user tenuvault -- "<bridge-path>" --channel stable`<br>File: `~/.claude.json` (`mcpServers`). | Supports both `stdio` and `http`/`streamable-http` natively. Using `stdio` avoids storing bearer tokens in `~/.claude.json`. |
| **Codex CLI** *(+ Codex IDE & ChatGPT Codex/Work mode)* | **Yes** | `stdio` (or local `http` with env-var bearer token) | CLI: `codex mcp add tenuvault -- "<bridge-path>" --channel stable`<br>File: `~/.codex/config.toml` / `%USERPROFILE%\.codex\config.toml` under `[mcp_servers.tenuvault]`. | Shared config powers Codex CLI, Codex IDE extensions, and local Codex/Work mode in the ChatGPT desktop app. |
| **VS Code** *(GitHub Copilot Agent Mode)* | **Yes** | `stdio` (or local `http` with prompt inputs) | Deeplink: `vscode:mcp/install?<encoded-json>` (and `vscode-insiders:`)<br>User file: `~/Library/Application Support/Code/User/mcp.json` (macOS), `%APPDATA%\Code\User\mcp.json` (Windows). | Uses top-level `"servers"` key (not `"mcpServers"`) and allows JSONC comments. Copilot Global and GitHub Copilot CLI share `~/.copilot/mcp-config.json`. Deeplink opens VS Code's native install review UI. |
| **Cursor** | **Yes** | `stdio` (or local `http`) | Deeplink: `cursor://anysphere.cursor-deeplink/mcp/install?name=tenuvault&config=<base64-json>`<br>User file: `~/.cursor/mcp.json` / `%USERPROFILE%\.cursor\mcp.json` (`mcpServers`). | Deeplink gives native one-click confirmation; direct JSON merge available as fallback. |
| **Windsurf** | **Yes** | `stdio` (or local `http` via `serverUrl`) | User file: `~/.codeium/windsurf/mcp_config.json` / `%USERPROFILE%\.codeium\windsurf\mcp_config.json` (`mcpServers`). | No standard deeplink; TenuVault merges the JSON file atomically and prompts the user to refresh MCP in Windsurf. *(Note: remote HTTP entries in Windsurf use `serverUrl`, not `url`.)* |
| **ChatGPT App (Standard Chat & Web)** | **No (Cloud-only)** | Remote HTTPS only | Settings → Connectors (Developer Mode) requires a **public `https://` URL**. | **Standard ChatGPT chat rejects `http://localhost` / `127.0.0.1` as unsafe and does not spawn `stdio` servers.** Only the desktop app's **Codex / Work** mode reads `~/.codex/config.toml` locally. Connecting regular ChatGPT chat would require a public tunnel (ngrok/Cloudflare) + OAuth, which breaks TenuVault's local-only security model. **Not supported in 0.7.** |
| **Microsoft 365 Copilot & Copilot Studio** | **No (Cloud-only)** | Remote HTTPS Streamable HTTP only (SSE deprecated) | Declarative agent (`agentConnectors`) or Copilot Studio custom connector pointing to a **public HTTPS (TLS 1.2+) endpoint** (or enterprise Azure API Management). | Runs in Microsoft's cloud; has no supported 100% local `localhost`/`stdio` path. **Not supported in 0.7.** *(GitHub Copilot in VS Code can connect locally via `mcp.json`. Cloud models receive the results.)* |
| **Windows 11 On-Device Agent Registry (ODR / `odr.exe`)** | **Preview / Experimental** | Local Windows ODR registration (`odr.exe` + manifest) | `odr.exe mcp add <manifest-path>` / `odr.exe mcp remove <name>` (requires Windows 11 preview AI components). | Preview-gated on Windows 11 and uses its own Windows registration model (auto-registration favors MSIX while TenuVault ships NSIS/MSI). **Supported in 0.7.0 as an opt-in button clearly labeled `Experimental` on Windows** (when `odr.exe` is present). |

---

## 3. Tool Catalog

All tools declare MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) and return bounded, structured JSON + concise text summaries so large tenants never overflow LLM context windows.

**Tenant & item resolution rules:**
- `tenantId`: Required when multiple tenants are shared and connected (defaults automatically only when exactly 1 tenant is shared and connected). Always resolved to a lowercase GUID by `McpRouteAdapter` before dispatching to `ApiHost`.
- `itemId` → backup payload path: Resolved strictly through the backup manifest (`BackupItems` keyed by `<folder>/<Intune ID>` for ordinary backups, or `LargeIndex` shards in `_index/<folder>/` for large backups)—never by trusting raw caller-supplied filesystem/blob paths.

### 3.1 Read-Only Tools (Default Enabled)

| Tool | Annotations | Inputs | Outputs | Backing TenuVault Service |
|---|---|---|---|---|
| `list_tenants` | `readOnly: true` | `{}` | Connected tenants: `tenantId`, `displayName`, `defaultDomain`, `isActive`, `plan`, `storageType` (`local` \| `azure`), `lastBackupAt`, `authState`, `hasWriteScopes`, `disclaimerAccepted`. | `TenantConnections`, `LicenseService`, `DisclaimerAcknowledgements`, `BackupEngine` |
| `get_backup_health` | `readOnly: true` | `tenantId?` | Latest capture, last recorded complete coverage of the current selection, seven-day totals, storage warnings and schedule | History and device observations |
| `get_backup_coverage` | `readOnly: true` | `tenantId?`, `backupId?`, `folder?` | Per-folder selection, read outcome, count, cause and last read | History and type registry |
| `get_backup_schedule` | `readOnly: true` | `tenantId?` | Effective recurrence, retention and configured folders on this device, up to ten failed attempts | Stored schedules, scope and failed attempts |
| `get_storage_health` | `readOnly: true` | `tenantId?` | Inventory warnings, local unreadable counts and export record | History and recovery export flag |
| `get_connection_health` | `readOnly: true` | `tenantId?` | Cached Graph, storage, Backup Reader and service checks, without changing acknowledgement state | `ConnectionHealth.snapshot` |
| `list_backups` | `readOnly: true` | `tenantId?`, `limit?` (default 20, max 100), `cursor?`, `status?` (`completed` \| `partial` \| `failed` \| `all`), `includeLarge?` | Paginated backups: `backupId`, `createdAt`, `status`, `layout` (`ordinary` \| `large`), `totalItems`, `folderCounts`, `scopeSummary`, `companionBackupId`, `storageSource`. | `McpRouteAdapter` → `/api/list-backups`, `MetadataCache` |
| `get_backup_details` | `readOnly: true` | `backupId`, `tenantId?`, `folder?`, `limit?` (default 50, max 200), `cursor?` | Backup manifest summary, coverage/omissions, folder counts, and paginated items (`itemId`, `folder`, `displayName`, `workloadType`, `restoreCapability`, `fingerprint`). | `McpRouteAdapter` → `/api/list-backup-contents`, `largeContents` (`src/main/backup/large-page.ts`) |
| `get_policy_snapshot` | `readOnly: true` | `backupId`, `folder`, `itemId`, `tenantId?`, `includeAssignments?` (default `true`), `includeRawJson?` (default `false`) | Human-readable setting summary (resolved via bundled settings catalog), assignments summary, metadata, restore capability, and optional size-capped raw JSON (≤ 64 KB). **MCP payload redaction:** Always excludes/replaces high-risk field classes (script bodies/base64 script content, OMA-URI encrypted/secret values, certificate/private-key blobs, Wi-Fi/VPN pre-shared keys/passwords) with `[redacted by MCP policy]` before returning to the AI client. | `readOwnedBackup`, `LocalBlobStore` / Azure reader, settings catalog, MCP redactor |
| `search_policies` | `readOnly: true` | `query`, `tenantId?`, `backupId?` (defaults to latest completed), `folder?`, `searchSettingValues?` (default `false`), `limit?` (default 25, max 100) | Matching items (`backupId`, `folder`, `itemId`, `displayName`, `matchSource`, `snippet`) + `truncated` flag. Runs same redaction filter on snippets. | **New `PolicySearchService`** in `src/main/mcp/` (fast manifest/index scan by name & ID; optional bounded payload scan capped at 200 blobs per call). |
| `diff_backups` | `readOnly: true` | `baseBackupId`, `targetBackupId`, `tenantId?`, `folder?`, `changeType?` (`added` \| `removed` \| `modified` \| `all`), `includeFieldDiffs?` (default `true`), `limit?` (default 50), `cursor?` | Summary counts (`added`, `removed`, `modified`, `unchanged`), coverage warnings, and paginated `ItemChange[]`. Manifest-level diff runs via `compareBackups`; when `includeFieldDiffs: true`, bounded snapshot reads (capped at 50 modified items per page) produce friendly setting diffs via `compareObjects` (redacted). Optional actor attribution included only when tenant has the Pro `changeReports` entitlement and `AuditLog.Read.All`. | `compareBackups` (`src/shared/intune/backup-changes.ts`), `/api/detect-drifts` (`compareObjects`), `DriftJobs` |
| `what_changed_since_previous` | `readOnly: true` | `tenantId?`, `backupId?` (defaults to latest completed), `folder?`, `limit?` (default 50) | Resolves the prior baseline backup per folder (`backupChangeSearch`) and returns bounded diffs + change-report actor attribution (subject to Pro `changeReports` + `AuditLog.Read.All`). | `McpRouteAdapter` → `/api/backup-changes`, `reports` attribution |
| `compare_backup_with_live` | `readOnly: true`, `openWorld: true` | `tenantId?`, `backupId?` (defaults to latest completed), `items?` (`[{ folder, itemId }]`, max 25) OR `folder` (capped at 25 items) | Live-tenant comparison per item: `status` (`matches` \| `modified` \| `missing_in_live` \| `unsupported`), redacted field-level diffs, assignment diffs, and permission warnings. For full-tenant live drift, instructs the user/client to run `start_backup` + `diff_backups` to avoid Graph throttling. | `Restorer.readLive` / `locateLive` (`/api/restore-preview`) |
| `get_audit_log` | `readOnly: true` | `tenantId?`, `since?` (ISO), `action?`, `limit?` (default 25, max 100) | Recent TenuVault audit entries from `AuditStorageService` plus the local MCP Activity Feed. (The MCP feature itself is Pro-only, so covered tenants already hold the `auditLog` entitlement.) | `McpRouteAdapter` → `/api/audit/logs` + local MCP activity ring buffer |
| `preview_restore` | `readOnly: true`, `openWorld: true` | `backupId`, `items` (`[{ folder, itemId }]`, max 10), `mode` (`copy` \| `replace`, default `copy`), `includeAssignments?` (default `false`), `tenantId?`, `targetTenantId?` | Validation + live preview: server-issued single-use `previewId` (10-min TTL) + `planHash`, per-item predicted outcome (`create_copy` for copy mode—never `skip_unchanged`; `update_in_place` \| `recreate` \| `skip_unchanged` \| `blocked` for replace mode), redacted field-level diff vs live tenant, assignment & CA report-only notes, `disclaimerRequired` flag, missing Graph scopes (if any), and plan-gate verdict. **Validation rules:** Cross-tenant (`targetTenantId && targetTenantId !== tenantId`) rejects `mode: "replace"` and `includeAssignments: true` (copy-only, keeps original name). Because MCP is Pro-only (`mcpServer: "pro"`), covered tenants hold `fullRestore` and run both `/api/restore-validate` and `/api/restore-preview`. Entra configuration items use `IdentityRestoreService.prepare`/`review` and store the resulting `guardedRunId` + review fingerprint. *(Paged Entra directory restore via `DirectoryRestoreService` remains UI-only in 0.7.)* | `McpRouteAdapter` → `/api/restore-validate`, `/api/restore-preview`, `IdentityRestoreService.prepare`/`review`, `planGuard`, `DisclaimerAcknowledgements` |

### 3.2 Guarded Action Tools (Require Opt-In Write Mode + In-App Confirmation)

| Tool | Annotations | Inputs | Outputs | Backing TenuVault Service |
|---|---|---|---|---|
| `request_restore` | `readOnly: false`, `destructive: true`, `openWorld: true` | `previewId`, `reason` (short plain-text note ≤ 240 chars shown to the user in TenuVault) | **Never executes blindly.** Validates `previewId` (single-use; duplicate calls return the existing `actionId`), checks write-mode enabled, `planGuard`, scopes, and `DisclaimerAcknowledgements`. Enqueues a pending action, surfaces TenuVault (`returnToApp()`), and opens the in-app confirmation modal. Waits up to **45s** (below common 60s MCP client timeouts; emits MCP progress notifications only when the client provided `_meta.progressToken`). Returns `{ status: "completed" \| "partial" \| "awaiting_intune_approval" \| "executing" \| "pending_approval" \| "denied" \| "expired" \| "cancelled" \| "failed", actionId, approvalId?, results?, correlationId }`. Note: multi-item restores are partial-apply by nature, and Intune Multi-Admin Approval (MAA) pauses execution as `awaiting_intune_approval`. | `PendingActionQueue` → `McpRouteAdapter` → `/api/restore-backup` (`Restorer` with per-item `verifyCurrent`) or `IdentityRestoreService.confirm`/`restore` |
| `start_backup` | `readOnly: false`, `destructive: false`, `openWorld: true` | `tenantId?`, `excludedFolders?` (optional `BackupScope` override; defaults to tenant's saved scope in `BackupScopes`), `retryOf?` (optional prior backup ID for failed-item retry), `reason?` | Resolves `tenantId`, `storageAccountName`, and `BackupScope` into a real `BackupRequest` (`src/main/api/desktop-routes.ts:25`). Enqueues an in-app confirmation (unless the user verified unattended starts and the request uses the saved scope without a retry), then dispatches `POST /api/backup/start` (`BackupEngine.start`). Returns `{ status, actionId, jobId }`. | `PendingActionQueue` → `McpRouteAdapter` → `/api/backup/start` (`BackupEngine.start`) |
| `get_action_status` | `readOnly: true` | `actionId?` OR `jobId?` | Live state of an MCP action (`pending_approval` \| `executing` \| `completed` \| `partial` \| `awaiting_intune_approval` \| `denied` \| `expired` \| `cancelled` \| `failed`) or a running backup/restore/MAA job (progress counters, per-item outcomes, `correlationId`). | `PendingActionQueue`, `BackupEngine.get`, `Restorer` approval refresh, `IdentityRestoreService` |

*Intentionally excluded in 0.7:* No delete/purge tools, no retention/settings mutation tools, no raw Graph passthrough tool, no paged `DirectoryRestoreService` tool, and no bulk >10-item MCP restore (users are directed to the TenuVault Restore Wizard for full-tenant disaster recovery).

---

## 4. Safety Model for Write Actions

Intune and Entra writes carry real blast radius (an unintended Conditional Access or Endpoint Security change can lock out devices or admins), and AI clients are vulnerable to indirect prompt injection from untrusted policy descriptions. Every write action therefore enforces **defense in depth inside TenuVault**, never relying solely on the AI client's own tool-approval prompt.

```mermaid
sequenceDiagram
  participant AI as AI Client
  participant MCP as TenuVault Main (MCP Server)
  participant UI as TenuVault Renderer (Modal)
  participant Graph as Microsoft Graph

  AI->>MCP: 1. preview_restore(backupId, items, mode)
  MCP->>Graph: Read live policies (via McpRouteAdapter + delegated read scopes)
  MCP-->>AI: previewId + planHash + diffs + disclaimerRequired (TTL 10 min)

  AI->>MCP: 2. request_restore(previewId, reason)
  MCP->>MCP: Verify writes enabled, planGuard, scopes, planHash, single-use
  MCP->>UI: returnToApp() + IPC mcp:pendingAction
  Note over UI: Modal shows unverified client label, tenant,<br/>disclaimer gate (if needed), mode, diff,<br/>5-min countdown. Default focus: Deny.

  alt User clicks Approve & Execute
    UI->>MCP: handleTrusted IPC mcp:resolveAction(approve, planHash)
    MCP->>MCP: Atomic state -> executing (holds per-tenant MCP write lock)
    MCP->>Graph: Execute via Restorer (per-item verifyCurrent) / IdentityRestoreService
    MCP->>MCP: Single audit entry via ApiHost onHandled (correlationId=actionId)
    MCP-->>AI: { status: "completed"|"partial"|"awaiting_intune_approval"|"executing", results, correlationId }
  else User clicks Deny, Client cancels, or 5-min timer expires
    UI->>MCP: deny / cancel / timeout
    MCP->>MCP: Record in local MCP Activity Feed
    MCP-->>AI: { status: "denied"|"cancelled"|"expired" }
  end
```

### Concrete Safeguards
1. **Read-Only Mode by Default:** Enabling MCP turns on Read-Only Mode by default. In Read-Only Mode, `request_restore` and `start_backup` are **omitted from `tools/list`** and hard-rejected at the handler level. `preview_restore` remains available so admins can safely ask *"what would happen if I restored this policy?"*
2. **Complete `planHash` & Per-Item TOCTOU Protection:**
   - `request_restore` only accepts a single-use server-issued `previewId` whose SHA-256 `planHash` binds `{ tenantId, targetTenantId, storageAccountName, backupId, ownerVerified, items (manifestPath, itemId, fingerprint, resolvedDependencyMappings), mode, includeAssignments, expiresAt, liveStateHashes, guardedRunId? }`.
   - For `replace` restores, rather than relying only on a coarse pre-batch check (which leaves a race window), PR 3 wires the expected `liveStateHashes` into `Restorer.restore`'s existing per-item `verifyCurrent` hook (`src/portal/lib/policies/graph-restore.ts:354`). If a live policy drifted since preview, that item is skipped (`skipped_drifted`) with a prompt to re-preview. Multi-item restores are explicitly reported as partial-apply with per-item outcomes.
3. **Tenant Write Disclaimer Handling (`src/main/disclaimer.ts:55`):**
   - `disclaimerGuard` refuses tenant writes with HTTP `428` (`ACKNOWLEDGEMENT_REQUIRED`) until the admin accepts the current tenant write disclaimer.
   - `preview_restore` checks `DisclaimerAcknowledgements.required(targets)` and reports `disclaimerRequired: true` if unaccepted. Inside the MCP confirmation modal, **Approve & Execute** stays disabled while a disclaimer is required, and a prominent **"Review & Accept Tenant Disclaimer"** button opens TenuVault's existing legal disclaimer flow first—preventing silent `428` dead-ends.
4. **In-App Confirmation Modal & Prompt-Injection Hardening:**
   - **Window surfacing:** Main calls `returnToApp()` (`src/main/index.ts:2891`) to restore from tray/minimized, focus on macOS, or flash the taskbar on Windows.
   - **Untrusted string sanitization:** Every untrusted string rendered in the confirmation modal and MCP Activity Feed—including policy display names, tenant display names, self-reported `clientName`, `reason`, and diff values—is rendered strictly as **plain text** (no Markdown/HTML), length-capped, and stripped of ANSI/Unicode bidirectional override control characters. The client name is labeled `"Self-reported client (unverified)"`, and `reason` is labeled `"AI-provided note (unverified)"` so prompt-injected text cannot impersonate system warnings.
   - **Anti-fat-finger rules:** Default keyboard focus is on **Deny** (`Esc` denies); **Approve & Execute** cannot be triggered accidentally by pressing `Enter`. `replace` mode additionally requires checking an explicit confirmation checkbox (*"I understand this overwrites live policy settings in `<Tenant>`"*).
5. **Queue Discipline, Idempotency & Cancellation:**
   - Pending actions live strictly in memory (never persisted as auto-executable across restarts), capped at **max 5 concurrent pending actions** (and **max 10 items** per restore request).
   - State transitions (`pending_approval` → `executing` | `denied` | `expired` | `cancelled`) are atomic in main and guarded by `handleTrusted` IPC (`src/main/index.ts:2911`) with `planHash` re-verification.
   - Calling `request_restore` twice with the same `previewId` returns the existing `actionId` instead of queuing a duplicate.
   - If the MCP client sends `notifications/cancelled` while an action is still `pending_approval`, main transitions it to `cancelled` and dismisses the modal. Once `executing`, Graph writes run to completion and cannot be mid-flight rolled back.
   - A per-tenant MCP write mutex prevents two approved MCP actions from running concurrently against the same tenant.
6. **Existing Safety Nets Preserved:**
   - Newly restored Conditional Access policies always start in **report-only** mode (`Restorer`).
   - Intune Multi-Admin Approval (MAA) workflows return `awaiting_intune_approval` with `approvalId` (never falsely reporting `completed`).
   - Entra configuration writes run through `IdentityRestoreService`'s `GuardedRun` fingerprint and `RESTORE_MATRIX`.
   - `readOwnedBackup` ownership checks and `planGuard` entitlement checks run on every MCP call.
7. **Single-Path Auditability (`src/main/api/audit-sink.ts:79`, `src/portal/lib/audit/projection.ts:140`):**
   - Executed MCP restores and backups are audited **once** through `ApiHost`'s existing `onHandled` recorder (`src/main/index.ts:1030`), setting `user` = signed-in desktop user and `context.correlationId = actionId`. `projectEntry` (`src/portal/lib/audit/projection.ts:140`) is extended strictly with an enum `userAgent` value (`"TenuVault Desktop (MCP)"`)—no free-text `reason` or unverified `clientName` is injected into the whitelisted Azure/local audit schema, and no synchronous `auditEventId` is promised (returns `correlationId` instead).
   - Denied/expired/cancelled MCP approvals, read tool calls, unverified `clientName`, and `reason` live in the local rolling **MCP Activity Feed** (last 100 entries, visible on the `Local MCP` screen, explicitly marking `clientName` as self-reported).

---

## 5. One-Click Install & the New `MCP` Sidebar Screen

### 5.1 Sidebar Entry
- Add a new **MCP** navigation entry in `DesktopLayout.tsx` (`src/renderer/components/DesktopLayout.tsx`) placed **right above `Settings` in the sidebar footer**, routing to `/portal/mcp` in `src/renderer/App.tsx`.
- Carries the standard `NavPlanBadge` (`mcpServer: "pro"`): stays navigable on Community to show a Pro upgrade preview, and stays permanently visible even when sidebar groups are folded.
- Shows a compact status indicator (mirroring Drift Detection's running indicator):
  - **Gray dot:** Server off
  - **Green dot:** Running locally
  - **Amber pulsing badge:** Pending in-app approval waiting for user action

### 5.2 Screen Structure (`/portal/mcp`)
1. **Top Status & Controls Card:**
   - Master toggle: **Enable Local MCP Server** (off by default on fresh install; clicking **Install** on any client card prompts to enable the server at the same time if it is currently off).
   - Safety mode switch: **Read-Only (Recommended default)** vs. **Allow Guarded Actions (Confirm in TenuVault)**.
   - Checkbox: **Auto-launch TenuVault in background when an AI client connects** (default off).
   - Compact privacy note explaining that tool responses are sent to the AI provider configured in the connected client, with secrets/scripts redacted by default.
   - **Test local server** button: runs `execFile(bridgePath, ["--channel", channel, "--self-test"])` to verify end-to-end `stdio` → `127.0.0.1` → `initialize` → `list_tenants` handshake and displays latency/result.
2. **Client Cards (One-Click Install, Detection & Uninstall):**
   Each card shows detected status (`Not detected`, `Detected`, `Connected`, `Needs repair`, or `Cloud-only`), a primary **Install** (or **Uninstall**) button, and a secondary **Copy config / command** action.

   | Client Card | Local Detection (No Elevation) | One-Click Install Action | Uninstall Action |
   |---|---|---|---|
   | **Claude Desktop** | Check `/Applications/Claude.app` or `~/Library/Application Support/Claude` (macOS); `%APPDATA%\Claude` or installed Store MSIX package family folder `%LOCALAPPDATA%\Packages\Claude_<pfn>\LocalCache\Roaming\Claude\` (Windows). | Atomically merges `mcpServers.tenuvault` (with `args: ["--channel", channel]`) into `claude_desktop_config.json`. Warns if Claude Desktop is running and prompts full quit & restart. Also offers **"Export `.mcpb` bundle (this OS/arch)"** secondary link. | Removes only `mcpServers.tenuvault` atomically. |
   | **Claude Code** | GUI-safe binary lookup for `claude` (checking standard Homebrew/npm/user bin paths + `PATH`) or `~/.claude.json`. | Runs `execFile(claudePath, ["mcp", "add", "--scope", "user", serverName, "--", bridgePath, "--channel", channel])` (fallback: atomic merge into `~/.claude.json`). | Runs `execFile(claudePath, ["mcp", "remove", "--scope", "user", serverName])` (or removes key). |
   | **Codex CLI** *(+ ChatGPT Codex/Work)* | GUI-safe binary lookup for `codex` or `~/.codex/config.toml`. | Runs `execFile(codexPath, ["mcp", "add", serverName, "--", bridgePath, "--channel", channel])` (fallback: comment-preserving TOML section update of `[mcp_servers.<name>]`). | Runs `execFile(codexPath, ["mcp", "remove", serverName])` (or removes table). |
   | **VS Code** *(+ GitHub Copilot)* | Check VS Code app dir or `Code/User/` profile dir. | Main-constructed deeplink `vscode:mcp/install?<encoded-json>` (with exact `bridgePath` + `args`) via dedicated allowlisted IPC handler (native VS Code install prompt). Fallback: comment-preserving JSONC edit (`jsonc-parser`) of `Code/User/mcp.json` (`servers.<name>`). | Removes `servers.<name>` from user `mcp.json`. |
   | **Cursor** | Check Cursor app dir or `~/.cursor/`. | Main-constructed deeplink `cursor://anysphere.cursor-deeplink/mcp/install?name=<name>&config=<base64>` via dedicated allowlisted IPC handler. Fallback: atomic merge into `~/.cursor/mcp.json`. | Removes `mcpServers.<name>` from `~/.cursor/mcp.json`. |
   | **Windsurf** | Check Windsurf app dir or `~/.codeium/windsurf/`. | Atomically merges `mcpServers.<name>` into `~/.codeium/windsurf/mcp_config.json`. Warns if Windsurf is running and prompts MCP refresh. | Removes `mcpServers.<name>` from `mcp_config.json`. |
   | **Other MCP Clients** | Always available. | Shows copyable `stdio` JSON snippet (`command` + `args`) and, when Advanced HTTP is enabled, local URL + header snippet. | N/A |
   | **Windows Agent Registry (`odr.exe`)** *(Windows only, **`Experimental`** badge)* | Check Windows 11 + `odr.exe` availability via GUI-safe system binary lookup. | Opt-in button clearly labeled **`Experimental`**: generates the local ODR manifest pointing to `tenuvault-mcp.exe` and runs `execFile("odr.exe", ["mcp", "add", manifestPath])`, noting that Windows 11 AI preview components must be enabled. | Runs `execFile("odr.exe", ["mcp", "remove", serverName])`. |

   *(ChatGPT standard chat and Microsoft 365 Copilot / Copilot Studio are intentionally left off the `Local MCP` screen to keep the UI focused on locally connectable clients; their cloud-only limitations are documented in §2 and user docs.)*

   - **Safe config file writes, CLI execution & deeplink allowlist:**
     - CLI installers always use `execFile` with an argv array (never shell interpolation) and a GUI-safe executable search (checking `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, `%APPDATA%\npm`, etc., since macOS GUI apps do not inherit login-shell `PATH`).
     - JSONC (`Code/User/mcp.json`) and TOML (`~/.codex/config.toml`) edits use comment-preserving edits (`jsonc-parser` for JSONC; targeted table edit for TOML) so user comments are preserved. If an existing file fails to parse, TenuVault **never overwrites it**—it shows the exact file path and a copyable snippet.
     - Before writing, TenuVault writes a single rolling `.tenuvault.bak` backup with owner-only permissions (`0600` / current-user DACL, because the target file may contain other MCP servers' secrets) and commits changes via temp-file + atomic rename.
     - Because `openExternalSafely` (`src/main/index.ts:2920`) restricts generic external links to `https:` and `mailto:`, VS Code and Cursor deeplinks are constructed in main inside a dedicated `handleTrusted` IPC handler (`mcp:installClient`) pinning the exact resolved `bridgePath` and verifying exact scheme/host/path (`vscode:mcp/install`, `vscode-insiders:mcp/install`, `cursor://anysphere.cursor-deeplink/mcp/install`) rather than loosening `openExternalSafely`.
   - **Path-drift detection:** On startup, if an installed client config points to a stale TenuVault install path (e.g., after moving `.app` or migrating MSI ↔ NSIS), show a **"Repair client paths"** banner with one-click fix.
3. **Pending Approvals & Recent Activity Feed:**
   - Displays active pending approvals (linked to the confirmation modal) and the rolling local activity table (time, self-reported client, tool, tenant, status).
4. **Advanced: Direct Local HTTP Endpoint (Collapsed by Default):**
   - Toggle to enable persistent bearer-token access on `http://127.0.0.1:<port>/mcp`, port selector, Copy Token (never auto-printed in logs), and Rotate Token.

---

## 6. Microsoft Graph Permissions & Zero Exported Credentials

- **Full reuse of existing desktop auth:** The MCP server runs inside Electron main and routes every Graph call through `McpRouteAdapter` → `ApiHost.dispatch` → `AuthManager`, `TenantConnections`, `secureCachePlugin`, and `fetch-bridge` (`src/main/auth/msal.ts`, `src/main/api/fetch-bridge.ts`).
- **Zero new Graph credentials or backup keys stored by MCP:** No Graph access/refresh tokens, client secrets, or backup decryption keys ever leave Electron main or get written to MCP client configs. *(Only the local transport session token exists in DACL-protected `mcp-runtime.json`, plus an optional `safeStorage`-encrypted token if Advanced HTTP mode is enabled.)*
- **Delegated sessions only:** Consistent with TenuVault's existing rule (`src/main/auth/backup-reader.ts`), `BackupReaderService` app-only certificate auth remains restricted to scheduled read-only backups. MCP-triggered live comparisons, manual backups, and restores use the signed-in user's delegated session.

### Scope Requirements by MCP Operation

| MCP Operation Category | Microsoft Graph Scopes Needed | Notes |
|---|---|---|
| **Local backup reads** (`list_tenants`, `list_backups`, `get_backup_details`, `get_policy_snapshot`, `search_policies`, `diff_backups`, `what_changed_since_previous`) | **None (offline)** | Reads decrypted `LocalBlobStore` (or Azure Storage via existing Azure Storage auth). Optional `AuditLog.Read.All` (plus Pro `changeReports` gate) enriches diffs with change actor if already consented. |
| **Live comparison, restore preview, & start backup** (`compare_backup_with_live`, `preview_restore`, `start_backup`) | Existing tenant **read** scopes: `User.Read`, `Organization.Read.All`, `GroupMember.Read.All`; Intune `DeviceManagement{Configuration,Apps,ServiceConfig,Scripts,RBAC}.Read.All` (optional `DeviceManagementManagedDevices.Read.All`); CA `Policy.Read.All`; Entra `ENTRA_AREAS` read scopes (e.g., `Group.Read.All`). | Matches `src/shared/services/manifest.ts` & `modules.ts`. |
| **Guarded restore execution** (`request_restore` after in-app approval) | Existing tenant **write** scopes for the targeted workload: Intune `DeviceManagement{Configuration,Apps,ServiceConfig,Scripts,RBAC}.ReadWrite.All` (never `DeviceManagementManagedDevices.ReadWrite.All`); CA `Policy.Read.All` + `Policy.ReadWrite.ConditionalAccess` (or `Policy.ReadWrite.AuthenticationMethod` for auth strengths); Entra `admittedDirectoryPermissions` (e.g., `Group.ReadWrite.All`, `GroupMember.ReadWrite.All`). | Checked during `preview_restore` AND before execution. |

- **Missing scopes or expired session:** MCP never silently attempts interactive consent in the background. Instead, it returns a structured result (`requiresUserAction: "sign_in" | "consent_scopes" | "disclaimer_required"`, `missingScopes: [...]`) and, inside the in-app confirmation modal or MCP screen, offers a one-click button invoking the existing `AddPermissionsFlow` (`src/main/auth/add-permissions-flow.ts`) or `createRestoreAccessRefresh` (`src/main/auth/restore-access-refresh.ts`).

---

## 7. Licensing / Tier Gating & Cross-Platform Notes

### 7.1 Licensing & Plan Enforcement (`src/shared/plans.ts`, `src/main/api/plan-gates.ts`)
- **Whole MCP feature is Pro-only:** Add `mcpServer: "pro"` to `Feature` / `FEATURE_PLAN` in `src/shared/plans.ts`.
  - **Enforcement in main:** Both starting the local MCP server and every MCP tool call verify `mcpServer` entitlement via `LicenseService.requireEntitlement` (per target tenant), in addition to `ApiHost` running `planGuard` for every underlying route. If a tenant's Pro/Trial/MSP license expires, the MCP server rejects tool calls for that tenant with a clear upgrade error (mapped from HTTP 402) and never bypasses plan limits.
  - **Community (Free):** The `MCP` sidebar item remains navigable (with `NavPlanBadge`) and renders the standard Pro upgrade preview—matching how other Pro screens work in `DesktopLayout.tsx`.
  - **Pro / Trial (2 tenants):** Unlocks the full local MCP server for covered tenants (local & Azure backups, search, drift diffs, live comparison, `copy` & `replace` restores with assignments, Entra configuration restore, `AuditLog`, `changeReports` actor attribution, and second-tenant unassigned copy).
  - **MSP:** Unlocks multi-tenant portfolio queries across subscribed customer tenants and cross-tenant copy workflows.

### 7.2 Cross-Platform Notes
- **Windows (`x64` & `arm64`, NSIS, MSI, Microsoft Store signed EXE):**
  - Bundle `resources/mcp/tenuvault-mcp.exe` via `extraResources` (in both `electron-builder.config.cjs` and `electron-builder.lab.config.cjs`) and sign with **Azure Trusted Signing** in `afterPack` (extending `scripts/sign-capture-helper.cjs` and verifying in `scripts/check-capture-signatures.ps1` / `scripts/check-release-bundle.cjs`).
  - Handle spaces in Windows paths cleanly via `execFile` argv arrays and proper JSON/TOML quoting; resolve per-user NSIS (`%LOCALAPPDATA%\Programs\TenuVault\...`) vs. per-machine MSI (`C:\Program Files\TenuVault\...`) dynamically via `process.resourcesPath`.
  - Detect both standard `%APPDATA%\Claude\claude_desktop_config.json` and Store/MSIX virtualized Claude package family folders (`%LOCALAPPDATA%\Packages\Claude_<pfn>\LocalCache\Roaming\Claude\`).
  - Detect Windows 11 `odr.exe` availability to surface the opt-in **`Experimental`** Windows On-Device Agent Registry registration button on Windows only (invoked via `execFile`, never shell strings).
  - Apply restrictive current-user SID + `SYSTEM` DACLs (no inherited ACEs) on `mcp-runtime.json` and `.tenuvault.bak` so other local users on shared Windows admin jumpboxes/AVD hosts cannot read tokens or config backups.
- **macOS (`arm64` & `x64`, DMG/ZIP):**
  - Bundle `resources/mcp/tenuvault-mcp` via `extraResources` (in both `electron-builder.config.cjs` and `electron-builder.lab.config.cjs`), signed with **Developer ID** + hardened runtime (`codesign --verify --strict --options=runtime` verified in CI/release checks) and included in DMG/ZIP notarization.
  - Enforce `0600` permissions on `mcp-runtime.json` and `.tenuvault.bak` inside `~/Library/Application Support/TenuVault/`.
  - **App Translocation guard:** If TenuVault is launched from a read-only DMG or translocated `/private/var/folders/...` path, block one-click client config writes and instruct the user to move TenuVault into `/Applications` first.
- **Linux (`--linux dir` in CI):**
  - Cross-compile `tenuvault-mcp` for Linux in CI so end-to-end bridge smoke tests run natively on GitHub Actions runners. Preserve Electron `safeStorage` rejection of `basic_text`.
- **Lab vs. Stable isolation:**
  - `build:lab` uses port `47622`, its `TenuVault Lab` `userData` folder (`src/main/index.ts:198`), `--channel lab`, and server name `tenuvault-lab` so Lab testing never collides with a user's Stable `tenuvault` client entry.

---

## 8. Phased Build Plan & Rough PR Breakdown (v0.7)

| PR | Title (Conventional Commit) | Scope & Verification |
|---|---|---|
| **PR 1** | `feat(mcp): add local MCP server core and read tools` | Add `mcpServer: "pro"` to `src/shared/plans.ts` (`Feature` / `FEATURE_PLAN`) and enforce it in main for MCP server start and every MCP tool call. Add `@modelcontextprotocol/sdk`, `src/main/mcp/` Streamable HTTP server (`127.0.0.1`, Origin/Host guard, bearer token, `Mcp-Session-Id` binding & idle expiry, `mcp-runtime.json` with user-only ACLs), `McpRouteAdapter` (explicit tenant GUID resolution + `apiBody` injection + `ApiHost.dispatch` metadata tagging), `PolicySearchService`, MCP payload redactor, and all read-only tools (`list_tenants`, `list_backups`, `get_backup_details`, `get_policy_snapshot`, `search_policies`, `diff_backups`, `what_changed_since_previous`, `compare_backup_with_live`, `get_audit_log`). Unit + integration tests for Pro plan gate enforcement, DNS rebinding rejection, invalid token rate-limiting, redaction, and tenant isolation. |
| **PR 2** | `feat(mcp): bundle signed stdio bridge for local clients` | Implement Go bridge in `native/mcp-bridge/` (`stdio` ↔ Streamable HTTP including POST/GET SSE streams, progress/cancellation, `--channel stable\|lab`, `instanceId` verification, reconnect handshake replay, closed-app error + opt-in `--hidden` auto-launch, `--self-test`), add `extraResources` to `electron-builder.config.cjs` & `electron-builder.lab.config.cjs`, extend Windows helper signing (`scripts/sign-capture-helper.cjs`) and add macOS `codesign --verify --strict` checks, update `scripts/check-release-bundle.cjs`, verify `scripts/check-fuses.cjs` stays strictly enforced (`RunAsNode` remains off), and add platform-specific `.mcpb` bundle export builder + Windows ODR manifest generator. |
| **PR 3** | `feat(mcp): add guarded restore and backup actions with in-app confirmation` | Implement `PendingActionQueue` (single-use `previewId`, full `planHash`, 5-min expiry, max 5 pending / max 10 items, atomic states including `executing` & `awaiting_intune_approval`, per-tenant write mutex, client cancellation), `preview_restore` (`/api/restore-validate` + `/api/restore-preview`, plus `IdentityRestoreService.prepare`/`review` for Entra config), `request_restore` (45s sync wait, per-item `Restorer` `verifyCurrent` TOCTOU guard, MAA status mapping, single-path `AuditSink` tagging via `projectEntry` `userAgent` enum), `start_backup` (real `BackupRequest`/`BackupScope`, opt-in auto-allow toggle), `get_action_status`, `DisclaimerAcknowledgements` 428 gate handling, `handleTrusted` IPC (`mcp:pendingAction`, `mcp:resolveAction`), `returnToApp()` surfacing, and the **MCP Action Confirmation Modal** (sanitizing all untrusted strings, replace checkbox, disclaimer & missing-scope flows). Smoke tests covering approve, deny, cancel, timeout, TOCTOU drift, tampered `planHash`, 428 disclaimer, Pro gate, and Read-Only mode. |
| **PR 4** | `feat(mcp): add MCP sidebar screen and one-click client setup` | Add `MCP` nav item right above `Settings` in `DesktopLayout.tsx` (with `NavPlanBadge` for `mcpServer: "pro"` and upgrade preview on Community) + `/portal/mcp` route in `App.tsx`, master/safety toggles, privacy boundary note, client detection & safe installers/uninstallers (`execFile` + GUI-safe `PATH` lookup, comment-preserving JSONC/TOML edits, `0600`/DACL `.tenuvault.bak`, dedicated allowlisted `mcp:installClient` deeplink handler for VS Code & Cursor, Claude Desktop + `.mcpb` export, Claude Code, Codex CLI, Windsurf, plus Windows-only opt-in **`Experimental`** `odr.exe` registration button—no ChatGPT/Copilot section on the MCP screen), path-drift repair banner, connection self-test, activity feed, and collapsed Advanced HTTP panel. **Build-pass UI requirement:** Use the **`details` MCP** (the team's UI/design verification MCP tool) to review and polish the new MCP screen and confirmation modal, and capture light & dark **PR screenshots** under `pr-assets/mcp/` via a dedicated `scripts/mcp-shots.mjs` script. |
| **PR 5** | `docs(mcp): add local MCP setup guides and release checks` | Add user docs in `docs-site/` (per-client setup, privacy & security model, Windows ODR experimental guide, FAQ on cloud-only ChatGPT/Copilot clients), update `RELEASING.md` with macOS/Windows bridge signature verification steps, and run full cross-platform packaged smoke checks. |

---

## 9. Decisions

All eight design decisions were confirmed for `0.7.0`:

| # | Area | Decision | Key Details |
|---|---|---|---|
| **1** | **Native `stdio` bridge language** | **Go static binary** (`native/mcp-bridge`) | Single cross-platform codebase for macOS/Windows/Linux (`arm64` + `x64`); zero Node.js prerequisite; keeps `RunAsNode` fuse disabled; no tokens in client configs. |
| **2** | **Licensing / plan gating** | **Whole MCP feature is Pro-only** (`mcpServer: "pro"`) | Community shows a Pro upgrade preview via `NavPlanBadge`; Pro/Trial/MSP unlocks the local MCP server and tools, enforced in main on server start and every tool call alongside existing `planGuard` rules. |
| **3** | **Default write posture & `start_backup`** | **Read-Only default; confirm all actions; opt-in auto-allow `start_backup`** | Read-Only Mode is ON by default; when guarded actions are enabled, both `request_restore` and `start_backup` confirm in-app, with a verified opt-in for unattended starts using the saved scope only. |
| **4** | **When TenuVault is closed** | **Clear error default + opt-in auto-launch (`--hidden`)** | Returns an actionable error on `initialize` by default; optional toggle buffers `initialize`, launches TenuVault `--hidden`, waits up to 10s, and connects cleanly. |
| **5** | **Claude Desktop install** | **Config merge primary + `.mcpb` export** | One-click atomic merge into `claude_desktop_config.json` plus platform-specific `.mcpb` Desktop Extension export (directory submission post-0.7). |
| **6** | **Sidebar placement** | **Right above `Settings`** | Dedicated `MCP` item in the sidebar footer above `Settings` with live status dot, pending-approval badge, and `NavPlanBadge`. |
| **7** | **ChatGPT & Microsoft Copilot on the MCP screen** | **Leave them out** | Keep the `Local MCP` screen focused on locally connectable clients; document cloud-only caveats in §2 and user docs only. |
| **8** | **Windows On-Device Agent Registry (`odr.exe`)** | **Experimental opt-in button in `0.7.0`** | Windows-only opt-in register/unregister button clearly labeled **`Experimental`** when `odr.exe` is detected on the system. |
