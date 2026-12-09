# Local MCP Server for TenuVault Desktop (v0.7 Design)

- **Status:** Design Review (no product code yet)
- **Target Version:** `0.7.0` (does not touch `0.6.5`)
- **Author:** Design-first pass
- **Scope:** Local Model Context Protocol (MCP) server inside TenuVault Desktop, bundled `stdio` bridge, guarded write/restore confirmation flow, and new `MCP` sidebar screen with one-click client setup.

---

## 0. Goal & Repository Constraints

TenuVault 0.7 adds a **100% local MCP server** so Intune and Entra administrators can chat with their TenuVault backups from local AI clients—asking what changed, comparing two snapshots or checking a policy against the live tenant, searching policies, and triggering guarded actions like restores or backups—without sending backup data or Microsoft Graph tokens to any TenuVault cloud service.

Five concrete facts from the current TenuVault codebase (`0.6.5`) shape this design:

1. **Local backups are encrypted at rest.** `LocalBlobStore` (`src/main/storage/local-blob-store.ts`) stores local backups under `Documents/TenuVault Backups/tvlocal-<tenantId>/` as `TVB2` files with keyed-HMAC filenames and AES-256-GCM encryption (HKDF-derived keys managed by `BackupKeys` in `src/main/backup/keys.ts`). An external script cannot read local backups directly from disk.
2. **Auth, keys, and licenses are bound to Electron `safeStorage`.** MSAL delegated tokens (`userData/token-cache.bin`), tenant connections (`userData/app-state.bin`), `BackupKeys`, and Ed25519-signed license entitlements all decrypt inside Electron's main process (`src/main/auth/stores.ts`, `src/main/license/service.ts`).
3. **All core engines already live in Electron main.** `ApiHost` (`src/main/api/host.ts`), `BackupEngine` (`src/main/backup/engine.ts`), `DriftJobs` (`src/main/drift/jobs.ts`), `Restorer` (`src/portal/lib/policies/graph-restore.ts`), `IdentityRestoreService` (`src/main/restore/service.ts`), `DirectoryRestoreService` (`src/main/restore/directory-service.ts`), `planGuard` (`src/main/api/plan-gates.ts`), and `AuditSink` (`src/portal/lib/audit/storage.ts`) already run in main.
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
    B["tenuvault-mcp / tenuvault-mcp.exe\n(stdio <-> local authenticated HTTP)"]
  end

  subgraph App["TenuVault Electron Main Process"]
    H["Local MCP HTTP Server\n127.0.0.1:47621/mcp\n(Origin + Host + Bearer checks)"]
    Q["Pending Action Queue\n& Guardrails"]
    E["Existing Main Engines\n(LocalBlobStore, DriftJobs,\nRestorer, BackupEngine,\nAuthManager, planGuard, AuditSink)"]
    UI["Renderer Window\n(MCP Sidebar + Confirm Modal)"]
  end

  C <-->|"stdio (JSON-RPC 2.0)"| B
  B <-->|"127.0.0.1 Streamable HTTP\n(reads 0600 mcp-runtime.json)"| H
  C -.->|"Optional direct Streamable HTTP\n(Advanced mode)"| H
  H --> Q
  Q <-->|"Trusted IPC\n(returnToApp + modal)"| UI
  H --> E
  Q --> E
```

#### Component A: In-Process MCP Server (`src/main/mcp/`)
- Built with the official `@modelcontextprotocol/sdk` using **Streamable HTTP** (`POST /mcp`, `GET /mcp`, `DELETE /mcp`) on Node's built-in `http.Server`.
- **Loopback-only binding:** Binds strictly to `127.0.0.1` (never `0.0.0.0`). Default port `47621` for Stable (`47622` for `build:lab` so Lab and Stable never collide), with automatic fallback to an OS-assigned loopback port if busy.
- **DNS rebinding & browser origin protection (per MCP Streamable HTTP spec):**
  - Reject any request with a non-empty `Origin` header with `403 Forbidden` (no browser tab should ever call the local MCP server).
  - Validate the `Host` header strictly against `127.0.0.1:<port>` or `localhost:<port>`; reject anything else with `403 Forbidden`.
  - Reject non-JSON `Content-Type` on `POST /mcp`.
- **Authentication:**
  - Every request requires `Authorization: Bearer <token>` checked with `crypto.timingSafeEqual`.
  - **Two token modes:**
    1. **Ephemeral session token (for the bundled `stdio` bridge):** Generated fresh (`32` random bytes, base64url) on every MCP server start alongside a random `instanceId`, and written to `<userData>/mcp-runtime.json` (`{ version, instanceId, pid, port, endpoint, token, startedAt, channel: "stable" | "lab" }`) with owner-only filesystem permissions (`0600` on macOS/Linux; current-user SID DACL on Windows). Deleted cleanly on app shutdown/server stop. On connect, the bridge verifies `instanceId` against the running server's authenticated health response so stale crash files, PID reuse, or port collisions are detected cleanly. Because the bridge reads this file locally, **no secret or bearer token is ever written into third-party AI client config files** (`claude_desktop_config.json`, `~/.cursor/mcp.json`, `~/.codex/config.toml`, etc.).
    2. **Optional persistent HTTP token (Advanced mode):** If the user explicitly enables direct local HTTP access for custom HTTP MCP clients, a separate rotatable token is stored encrypted via `safeStorage` in `app-state.bin` and accepted only while Advanced HTTP mode is enabled.
- **Reuse of `ApiHost.dispatch` (`src/main/api/host.ts`):** All MCP tool handlers dispatch through the existing in-process `ApiHost` / service boundary (tagging requests with an internal MCP execution context) so MCP automatically inherits `bindConnections`, `withRouteTenant` storage isolation, `planGuard`, and `beforeRoute`/`onHandled` audit lifecycle hooks without duplicating security checks.

#### Component B: Bundled Signed Native `stdio` Bridge (`native/mcp-bridge/`)
- A tiny (~3–5 MB), zero-dependency static binary (`tenuvault-mcp` on macOS/Linux, `tenuvault-mcp.exe` on Windows), written in **Go** (single ~250-line codebase targeting macOS `arm64`/`x64`, Windows `arm64`/`x64`, and Linux `x64`/`arm64` for CI).
- Packaged via `extraResources` (`resources/mcp/tenuvault-mcp[.exe]`) and code-signed in `afterPack` (Developer ID + hardened runtime + notarization on macOS; Azure Trusted Signing on Windows), reusing the exact precedent established by `TenuVault.Capture.exe` and `scripts/sign-capture-helper.cjs`.
- **Why a tiny native bridge instead of alternatives:**
  | Approach | Pros | Cons / Verdict |
  |---|---|---|
  | **In-process HTTP + signed Go `stdio` bridge (Recommended)** | Works with `stdio`-only clients (Claude Desktop) and all editors/CLIs; zero Node.js/`npx` dependency; zero secrets in client configs; preserves `RunAsNode` disabled fuse; fast (<10 ms) startup. | Adds a small Go build step in CI & release signing (low complexity, precedent exists). |
  | Direct Streamable HTTP only (`127.0.0.1`) | No bridge binary needed. | **Fails on Claude Desktop `claude_desktop_config.json`** (which only supports `stdio`); writes bearer tokens into third-party config files; breaks if port changes. |
  | `npx tenuvault-mcp` Node bridge | No native binary signing. | Breaks on Windows Intune admin machines without Node.js or behind corporate npm proxies. |
  | Re-enable Electron `RunAsNode` fuse | Reuses Electron's bundled Node. | Security regression; violates `scripts/check-fuses.cjs` hardening. |
  | Standalone MCP server reading disk directly | Works when app is closed. | Cannot decrypt `LocalBlobStore` (`safeStorage` keys), cannot reuse MSAL tokens, cannot run in-app confirmation dialogs. |

### 1.2 Behavior When TenuVault Is Minimized vs. Closed
- **Minimized to system tray / menu bar (`AppTray`):** Works transparently. The Electron main process and MCP server stay active. When a write action needs confirmation, main calls `returnToApp()` (`src/main/index.ts:2868`) to unhide/restore and focus the window.
- **Completely closed (not running):**
  - The `stdio` bridge still answers the MCP `initialize` handshake and `tools/list` (returning a minimal `get_server_status` / static descriptor or forwarding once connected) so AI clients do not mark the server as broken/crashed on startup.
  - **Default behavior (safe, predictable):** Any tool call while `mcp-runtime.json` is missing or its `pid` is dead returns a clear, non-crashing MCP tool error (`isError: true`):
    > *"TenuVault is not running. Open TenuVault (or enable 'Start at login' in TenuVault settings) and try again."*
  - **Opt-in toggle ("Auto-launch TenuVault in background when an AI client connects"):** Stored in a tiny non-secret flag file `<userData>/mcp-bridge-prefs.json`. When enabled, the bridge spawns TenuVault with `--hidden` (using the existing single-instance lock and tray startup path), polls up to 10 seconds for `mcp-runtime.json` to come online, and then forwards the tool call transparently.

---

## 2. Per-Client Connection Support (Verified Against Current Docs)

Every client Ugur mentioned is evaluated honestly below. Clients are split into **Truly Local** vs. **Cloud-Only / Conditional**—no hand-waving.

| Client | Truly Local Today? | Transport Used | Config Path / Install Mechanism | Honest Caveats |
|---|---|---|---|---|
| **Claude Desktop** | **Yes** | `stdio` (via `tenuvault-mcp`) | **JSON:** `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS), `%APPDATA%\Claude\claude_desktop_config.json` (Windows, plus MSIX virtualized `%LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming\Claude\`).<br>**Bundle:** `.mcpb` Desktop Extension (`manifest_version: "0.3"`, `server.type: "binary"`). | `claude_desktop_config.json` **only supports `stdio`** (rejects raw `"url"` entries). Claude Desktop requires a full quit & restart after config edits. Custom `.mcpb` install is drag-and-drop in *Settings → Extensions*; public directory listing requires Anthropic review (post-0.7). |
| **Claude Code** | **Yes** | `stdio` (or local `http`) | CLI: `claude mcp add --scope user tenuvault -- "<bridge-path>"`<br>File: `~/.claude.json` (`mcpServers`). | Supports both `stdio` and `http`/`streamable-http` natively. Using `stdio` avoids storing any bearer token in `~/.claude.json`. |
| **Codex CLI** *(+ Codex IDE & ChatGPT Codex/Work mode)* | **Yes** | `stdio` (or local `http`) | CLI: `codex mcp add tenuvault -- "<bridge-path>"`<br>File: `~/.codex/config.toml` / `%USERPROFILE%\.codex\config.toml` under `[mcp_servers.tenuvault]`. | Shared config powers Codex CLI, Codex IDE extensions, and local Codex/Work mode in the ChatGPT desktop app. |
| **VS Code** *(GitHub Copilot Agent Mode)* | **Yes** | `stdio` (or local `http`) | Deeplink: `vscode:mcp/install?<encoded-json>` (and `vscode-insiders:`)<br>User file: `~/Library/Application Support/Code/User/mcp.json` (macOS), `%APPDATA%\Code\User\mcp.json` (Windows). | Uses top-level `"servers"` key (not `"mcpServers"`). GitHub Copilot CLI separately uses `~/.copilot/mcp-config.json`. Deeplink opens VS Code's own native install review UI. |
| **Cursor** | **Yes** | `stdio` (or local `http`) | Deeplink: `cursor://anysphere.cursor-deeplink/mcp/install?name=tenuvault&config=<base64-json>`<br>User file: `~/.cursor/mcp.json` / `%USERPROFILE%\.cursor\mcp.json` (`mcpServers`). | Deeplink gives native one-click confirmation; direct JSON merge available as fallback. |
| **Windsurf** | **Yes** | `stdio` (or local `http`) | User file: `~/.codeium/windsurf/mcp_config.json` / `%USERPROFILE%\.codeium\windsurf\mcp_config.json` (`mcpServers`). | No standard deeplink; TenuVault writes/merges the JSON file atomically and prompts the user to refresh MCP in Windsurf. |
| **ChatGPT App (Standard Chat & Web)** | **No (Cloud-only)** | Remote HTTPS only | Settings → Connectors (Developer Mode) requires a **public `https://` URL**. | **Standard ChatGPT chat rejects `http://localhost` / `127.0.0.1` as unsafe and does not spawn `stdio` servers.** Only the desktop app's **Codex / Work** mode reads `~/.codex/config.toml` locally. Connecting regular ChatGPT chat would require a public tunnel (ngrok/Cloudflare) + OAuth, which breaks TenuVault's local-only security model. **Not supported in 0.7.** |
| **Microsoft 365 Copilot & Copilot Studio** | **No (Cloud-only)** | Remote HTTPS Streamable HTTP only (SSE deprecated) | Declarative agent (`agentConnectors`) or Copilot Studio custom connector pointing to a **public HTTPS (TLS 1.2+) endpoint** (or APIM / On-Premises Data Gateway / Dev Tunnel). | Runs in Microsoft's cloud; cannot reach `localhost` or launch `stdio` processes. **Not supported for 100% local mode in 0.7.** *(GitHub Copilot in VS Code IS fully local via VS Code `mcp.json`.)* |
| **Windows 11 On-Device Agent Registry (ODR / `odr.exe`)** | **Preview / Emerging** | Local `.mcpb` manifest or MSIX package identity | `odr.exe mcp add <manifest.json>` (requires Windows 11 preview AI components enabled). | Promising future path for Windows-native Copilot/Agent discovery with OS sandboxing & Intune governance, but currently preview-gated and auto-registration favors MSIX (TenuVault ships NSIS/MSI). **Defer to 0.7.x / post-MVP.** |

---

## 3. Tool Catalog

All tools declare MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) and return bounded, structured JSON + concise human-readable text summaries so large Intune tenants never overflow an LLM context window.

### 3.1 Read-Only Tools (Default Enabled)

| Tool | Annotations | Inputs | Outputs | Backing TenuVault Service |
|---|---|---|---|---|
| `list_tenants` | `readOnly: true` | `{}` | Connected tenants: `tenantId`, `displayName`, `defaultDomain`, `isActive`, `plan`, `storageType` (`local` \| `azure`), `lastBackupAt`, `authState`, `hasWriteScopes`. | `TenantConnections`, `LicenseService`, `BackupEngine` |
| `list_backups` | `readOnly: true` | `tenantId?`, `limit?` (default 20, max 100), `cursor?`, `status?` (`completed` \| `partial` \| `failed` \| `all`), `includeLarge?` | Paginated backups: `backupId`, `createdAt`, `status`, `layout` (`ordinary` \| `large`), `totalItems`, `folderCounts`, `scopeSummary`, `companionBackupId`, `storageSource`. | `/api/list-backups`, `MetadataCache` |
| `get_backup_details` | `readOnly: true` | `backupId`, `tenantId?`, `folder?`, `limit?` (default 50, max 200), `cursor?` | Backup manifest summary, coverage/omissions, folder counts, and paginated items (`itemId`, `folder`, `displayName`, `workloadType`, `restoreCapability`, `fingerprint`). | `/api/list-backup-contents`, `largeContents` (`src/main/backup/large-page.ts`) |
| `get_policy_snapshot` | `readOnly: true` | `backupId`, `folder`, `itemId`, `tenantId?`, `includeAssignments?` (default `true`), `includeRawJson?` (default `false`) | Human-readable setting summary (resolved via bundled settings catalog), assignments summary, metadata, restore capability, and optional size-capped raw JSON (≤ 64 KB, secrets already omitted by backup engine). | `readOwnedBackup`, `LocalBlobStore` / Azure reader, settings catalog |
| `search_policies` | `readOnly: true` | `query`, `tenantId?`, `backupId?` (defaults to latest completed), `folder?`, `searchSettingValues?` (default `false`), `limit?` (default 25, max 100) | Matching items (`backupId`, `folder`, `itemId`, `displayName`, `matchSource`, `snippet`) + `truncated` flag. | **New `PolicySearchService`** in `src/main/mcp/` (fast manifest/index scan by name & ID; optional bounded payload scan capped at 200 blobs per call). |
| `diff_backups` | `readOnly: true` | `baseBackupId`, `targetBackupId`, `tenantId?`, `folder?`, `changeType?` (`added` \| `removed` \| `modified` \| `all`), `includeFieldDiffs?` (default `true`), `limit?` (default 50), `cursor?` | Summary counts (`added`, `removed`, `modified`, `unchanged`), coverage warnings, and paginated `ItemChange[]` with friendly field-level `before`/`after` diffs (enriched with Intune/Entra audit actor if available). | `compareBackups` (`src/shared/intune/backup-changes.ts`), `/api/detect-drifts` (`compareObjects`), `DriftJobs` |
| `what_changed_since_previous` | `readOnly: true` | `tenantId?`, `backupId?` (defaults to latest completed), `folder?`, `limit?` (default 50) | Automatically resolves the prior baseline backup per folder (`backupChangeSearch`) and returns the structured diff + change-report actor attribution (if available). | `/api/backup-changes`, `reports` attribution |
| `compare_backup_with_live` | `readOnly: true`, `openWorld: true` | `tenantId?`, `backupId?` (defaults to latest completed), `items?` (`[{ folder, itemId }]`, max 25) OR `folder` (capped at 25 items) | Live-tenant comparison per item: `status` (`matches` \| `modified` \| `missing_in_live` \| `unsupported`), field-level diffs, assignment diffs, and permission warnings. If the user asks for full-tenant live drift, suggests running `start_backup` + `diff_backups` to avoid Graph throttling. | `Restorer.readLive` / `locateLive` (`/api/restore-preview`) |
| `get_audit_log` | `readOnly: true` | `tenantId?`, `since?` (ISO), `action?`, `limit?` (default 25, max 100) | Recent TenuVault audit entries (backups, restores, MCP actions). Respects `auditLog` plan gate for full tenant audit logs; always allows inspecting recent local MCP activity. | `AuditStorageService` + local MCP activity ring buffer |
| `preview_restore` | `readOnly: true`, `openWorld: true` | `backupId`, `items` (`[{ folder, itemId }]`, max 10), `mode` (`copy` \| `replace`, default `copy`), `includeAssignments?` (default `false`), `tenantId?`, `targetTenantId?` | Validation + live preview: server-issued `previewId` (10-min TTL) + `planHash`, per-item predicted outcome (`create_copy`, `update_in_place`, `recreate`, `skip_unchanged`, `blocked`), exact field-level diff vs live tenant, assignment & CA report-only notes, missing Graph scopes (if any), and plan-gate verdict. | `/api/restore-validate`, `/api/restore-preview`, `IdentityRestoreService.prepare`, `planGuard` |

### 3.2 Guarded Action Tools (Require Opt-In Write Mode + In-App Confirmation)

| Tool | Annotations | Inputs | Outputs | Backing TenuVault Service |
|---|---|---|---|---|
| `request_restore` | `readOnly: false`, `destructive: true`, `openWorld: true` | `previewId`, `reason` (short plain-text explanation ≤ 240 chars shown to the user in TenuVault) | **Never executes blindly.** Enqueues a pending action, surfaces TenuVault (`returnToApp()`), and opens the in-app confirmation modal. Waits up to **45s** (below common 60s MCP client timeouts, emitting MCP progress notifications while waiting). If approved within 45s, executes and returns `{ status: "completed", actionId, results, auditEventId }`. If still awaiting the user at 45s, returns `{ status: "pending_approval", actionId, expiresAt }` while the modal remains open for the full 5-minute window so the client can poll `get_action_status`. Also returns `denied`, `expired`, or `failed`. | `PendingActionQueue` → `/api/restore-backup` (`Restorer`) or `IdentityRestoreService.confirm`/`restore` |
| `start_backup` | `readOnly: false`, `destructive: false`, `openWorld: true` | `tenantId?`, `scopePreset?` (`saved` \| `policies_only` \| `everything`), `retryOfBackupId?`, `reason?` | Enqueues an in-app confirmation (unless user opted into "Auto-allow backup starts"), then invokes `BackupEngine.start`. Returns `{ status, actionId, jobId }`. | `PendingActionQueue` → `BackupEngine.start` (`/api/backup/start`) |
| `get_action_status` | `readOnly: true` | `actionId?` OR `jobId?` | Live state of a pending/approved/denied/expired MCP action or a running backup/restore job (progress counters, per-item outcomes, `auditEventId`). | `PendingActionQueue`, `BackupEngine.get` |

*Intentionally excluded in 0.7:* No delete/purge tools, no retention/settings mutation tools, no raw Graph passthrough tool, and no bulk >10-item MCP restore (users are directed to the TenuVault Restore Wizard for full-tenant disaster recovery).

---

## 4. Safety Model for Write Actions

Intune and Entra writes carry real blast radius (e.g., an unintended Conditional Access or Endpoint Security change can lock out devices or admins), and AI clients are susceptible to indirect prompt injection from untrusted policy descriptions. Every write action therefore enforces **defense in depth inside TenuVault**, never relying solely on the AI client's own tool-approval prompt.

```mermaid
sequenceDiagram
  participant AI as AI Client
  participant MCP as TenuVault Main (MCP Server)
  participant UI as TenuVault Renderer (Modal)
  participant Graph as Microsoft Graph

  AI->>MCP: 1. preview_restore(backupId, items, mode)
  MCP->>Graph: Read live policies (delegated read scopes)
  MCP-->>AI: previewId + planHash + diffs (TTL 10 min)

  AI->>MCP: 2. request_restore(previewId, reason)
  MCP->>MCP: Verify writes enabled, planGuard, scopes, planHash
  MCP->>UI: returnToApp() + IPC mcp:pendingAction
  Note over UI: Modal shows client label, tenant,<br/>mode, diff, CA/assignment warnings,<br/>5-min countdown. Default focus: Deny.

  alt User clicks Approve & Execute
    UI->>MCP: handleTrusted IPC mcp:resolveAction(approve, planHash)
    MCP->>Graph: Execute via Restorer / IdentityRestoreService
    MCP->>MCP: Write AuditSink entry (source: "mcp")
    MCP-->>AI: { status: "completed", results, auditEventId }
  else User clicks Deny or 5-min timer expires
    UI->>MCP: deny / timeout
    MCP->>MCP: Write AuditSink entry (denied / expired)
    MCP-->>AI: { status: "denied" | "expired" }
  end
```

### Concrete Safeguards
1. **Read-Only Mode by Default:** Enabling MCP turns on Read-Only Mode by default. In Read-Only Mode, `request_restore` (and `start_backup` unless opted in) are **omitted from `tools/list`** and hard-rejected at the handler level. `preview_restore` remains available so admins can safely ask *"what would happen if I restored this policy?"*
2. **Mandatory Two-Phase `previewId` + `planHash`:** `request_restore` does not accept raw policy IDs. It only accepts a server-issued `previewId` whose SHA-256 `planHash` binds `{ tenantId, targetTenantId, backupId, items + fingerprints, mode, includeAssignments, liveStateHashes }`. If the model tampers with parameters or the 10-minute preview TTL expires, the request is rejected.
3. **In-App Confirmation Modal (Fail-Closed):**
   - **Window surfacing:** Main calls `returnToApp()` (`src/main/index.ts:2868`) to restore from tray/minimized, focus on macOS, or flash the taskbar on Windows.
   - **What the modal displays:** Calling client name/version from MCP `initialize` (explicitly labeled as *self-reported by client*), target tenant name + GUID (prominent cross-tenant banner if applicable), exact mode (`Unassigned copy` vs. red-badged `Replace live policy in place`), expandable setting-by-setting diff (reusing existing restore preview UI), assignment warnings, Conditional Access report-only notice, and a **5-minute expiration countdown**. The LLM's `reason` is rendered strictly as plain text (no Markdown/HTML, capped at 240 chars) under an `"AI-provided note (unverified)"` label so prompt-injected text cannot spoof system warnings.
   - **Anti-fat-finger & TOCTOU rules:** Default keyboard focus is on **Deny** (`Esc` denies); **Approve & Execute** cannot be triggered accidentally by pressing `Enter`. `replace` mode additionally requires checking an explicit confirmation checkbox (*"I understand this overwrites live policy settings in `<Tenant>`"*). On approval, main re-verifies `planHash` and checks whether live target policy fingerprints drifted since `preview_restore`—blocking execution and requiring a fresh preview if a `replace` target changed in the meantime.
   - **Queue discipline:** Pending actions live strictly in memory (never auto-executed across app restarts), max 5 concurrent pending actions, single-use resolution guarded by `handleTrusted` IPC (`src/main/index.ts:2907`), and `planHash` re-verified on approve.
4. **Existing Safety Nets Preserved:**
   - Newly restored Conditional Access policies always start in **report-only** mode (`Restorer`).
   - Intune Multi-Admin Approval (MAA) workflows are preserved end-to-end.
   - Entra writes continue through `GuardedRunJournal` and `RESTORE_MATRIX` / `admittedDirectoryPermissions`.
   - `readOwnedBackup` ownership checks and `planGuard` entitlement checks run on every MCP call.
5. **Auditability:**
   - Every MCP action (approved, denied, expired, or failed) writes an `AuditLogEntry` to `AuditSink` (`src/portal/lib/audit/storage.ts`) with `actor` = signed-in desktop user and `context: { source: "mcp", clientName, actionId, reason, decision }`.
   - A local in-app **MCP Activity Feed** (rolling last 100 tool calls, stored in memory/local logs, no secrets) is visible on the `MCP` screen on all plans so users always see what their AI client queried.

---

## 5. One-Click Install & the New `MCP` Sidebar Screen

### 5.1 Sidebar Entry
- Add a new **MCP** navigation entry in `DesktopLayout.tsx` (`src/renderer/components/DesktopLayout.tsx`) routing to `/portal/mcp` in `src/renderer/App.tsx`.
- Shows a compact status indicator (mirroring Drift Detection's running indicator):
  - **Gray dot:** Server off
  - **Green dot:** Running locally
  - **Amber pulsing badge:** Pending in-app approval waiting for user action

### 5.2 Screen Structure (`/portal/mcp`)
1. **Top Status & Controls Card:**
   - Master toggle: **Enable Local MCP Server** (off until user turns it on, or enabled automatically on first client install).
   - Safety mode switch: **Read-Only (Recommended default)** vs. **Allow Guarded Actions (Confirm in TenuVault)**.
   - Checkbox: **Auto-launch TenuVault in background when an AI client connects** (default off).
   - **Test Connection** button: spawns `tenuvault-mcp --self-test` to verify end-to-end `stdio` → `127.0.0.1` → `list_tenants` handshake and displays latency/result.
2. **Client Cards (One-Click Install, Detection & Uninstall):**
   Each card shows detected status (`Not detected`, `Detected`, `Connected`, `Needs repair`, or `Cloud-only`), a primary **Install** (or **Uninstall**) button, and a secondary **Copy config / command** action.

   | Client Card | Local Detection (No Elevation) | One-Click Install Action | Uninstall Action |
   |---|---|---|---|
   | **Claude Desktop** | Check `/Applications/Claude.app` or `~/Library/Application Support/Claude` (macOS); `%APPDATA%\Claude` or `%LOCALAPPDATA%\Packages\Claude_*` (Windows). | Atomically merges `mcpServers.tenuvault` into `claude_desktop_config.json` (writes `.tenuvault.bak` backup first). Also offers **"Export `.mcpb` bundle"** secondary link. Prompts user to restart Claude Desktop. | Removes only `mcpServers.tenuvault` atomically. |
   | **Claude Code** | Check `claude` on `PATH` or `~/.claude.json`. | Runs `claude mcp add --scope user tenuvault -- "<bridge-path>"` (fallback: atomic merge into `~/.claude.json`). | Runs `claude mcp remove --scope user tenuvault` (or removes key). |
   | **Codex CLI** *(+ ChatGPT Codex/Work)* | Check `codex` on `PATH` or `~/.codex/config.toml`. | Runs `codex mcp add tenuvault -- "<bridge-path>"` (fallback: safe TOML merge of `[mcp_servers.tenuvault]` with `.bak`). | Runs `codex mcp remove tenuvault` (or removes table). |
   | **VS Code** *(+ GitHub Copilot)* | Check VS Code app dir or `Code/User/` profile dir. | Opens `vscode:mcp/install?<encoded-json>` via `shell.openExternal` (native VS Code install prompt). Fallback: atomic merge into `Code/User/mcp.json` (`servers.tenuvault`). | Removes `servers.tenuvault` from user `mcp.json`. |
   | **Cursor** | Check Cursor app dir or `~/.cursor/`. | Opens `cursor://anysphere.cursor-deeplink/mcp/install?name=tenuvault&config=<base64>` via `shell.openExternal`. Fallback: atomic merge into `~/.cursor/mcp.json`. | Removes `mcpServers.tenuvault` from `~/.cursor/mcp.json`. |
   | **Windsurf** | Check Windsurf app dir or `~/.codeium/windsurf/`. | Atomically merges `mcpServers.tenuvault` into `~/.codeium/windsurf/mcp_config.json` (with `.bak`). | Removes `mcpServers.tenuvault` from `mcp_config.json`. |
   | **Other MCP Clients** | Always available. | Shows copyable `stdio` JSON snippet (`command` + `args`) and, when Advanced HTTP is enabled, local URL + header snippet. | N/A |
   | **ChatGPT & Microsoft Copilot** *(Honest Info Section)* | Informational card. | Clearly explains: standard ChatGPT chat, Copilot Studio, and M365 Copilot require remote HTTPS servers and cannot reach a local-only desktop MCP server. Directs Codex/ChatGPT Work users to **Codex CLI** and VS Code Copilot users to **VS Code**. | N/A |

   - **Safe config file writes & deeplink allowlist:** Always parse existing JSON/TOML before writing; if a user's existing file has a syntax error, **never overwrite it**—show the exact path and a copyable snippet. Always create a `.tenuvault.bak` backup and write via temp-file + atomic rename. Because `openExternalSafely` (`src/main/index.ts:2920`) strictly restricts generic external links to `https:` and `mailto:`, VS Code and Cursor deeplinks must be constructed inside a dedicated `handleTrusted` IPC handler (`mcp:installClient`) with an explicit scheme allowlist (`vscode:mcp/install`, `vscode-insiders:mcp/install`, `cursor://anysphere.cursor-deeplink/mcp/install`) rather than loosening `openExternalSafely`.
   - **`.mcpb` portability:** An exported `tenuvault.mcpb` archive bundles `manifest.json` + the signed `tenuvault-mcp` binary (`server.type: "binary"`), which discovers the running TenuVault app via the standard OS `<userData>/mcp-runtime.json` path—so it survives TenuVault updates or install-location changes without re-exporting.
   - **Path-drift detection:** On startup, if an installed client config still points to an old TenuVault install path (e.g., after moving `.app` or migrating MSI ↔ NSIS), show a **"Repair client paths"** banner with one-click fix.
3. **Pending Approvals & Recent Activity Feed:**
   - Displays active pending approvals (linked to the confirmation modal) and the rolling local activity table (time, client, tool, tenant, status).
4. **Advanced: Direct Local HTTP Endpoint (Collapsed by Default):**
   - Toggle to enable persistent bearer-token access on `http://127.0.0.1:<port>/mcp`, port selector, Copy Token (never auto-printed in logs), and Rotate Token.

---

## 6. Microsoft Graph Permissions & Zero New Secrets

- **Full reuse of existing desktop auth:** The MCP server runs inside Electron main and routes every Graph call through the existing `AuthManager`, `TenantConnections`, `secureCachePlugin`, and `fetch-bridge` (`src/main/auth/msal.ts`, `src/main/api/fetch-bridge.ts`).
- **Zero new secrets stored by MCP:** No Graph tokens, refresh tokens, client secrets, or backup decryption keys are ever persisted by the MCP subsystem or exposed to AI clients.
- **Delegated sessions only:** Consistent with TenuVault's existing rule (`src/main/auth/backup-reader.ts`), `BackupReaderService` app-only certificate auth remains restricted to scheduled read-only backups. MCP-triggered live comparisons, manual backups, and restores use the signed-in user's delegated session.

### Scope Requirements by MCP Operation

| MCP Operation Category | Microsoft Graph Scopes Needed | Notes |
|---|---|---|
| **Local backup reads** (`list_tenants`, `list_backups`, `get_backup_details`, `get_policy_snapshot`, `search_policies`, `diff_backups`, `what_changed_since_previous`) | **None (offline)** | Reads decrypted `LocalBlobStore` (or Azure Storage via existing Azure Storage auth). Optional `AuditLog.Read.All` enriches diffs with change actor if already consented. |
| **Live comparison, restore preview, & start backup** (`compare_backup_with_live`, `preview_restore`, `start_backup`) | Existing tenant **read** scopes: `User.Read`, `Organization.Read.All`, `GroupMember.Read.All`; Intune `DeviceManagement{Configuration,Apps,ServiceConfig,Scripts,RBAC}.Read.All` (optional `DeviceManagementManagedDevices.Read.All`); CA `Policy.Read.All`; Entra `ENTRA_AREAS` read scopes (e.g., `Group.Read.All`). | Matches `src/shared/services/manifest.ts` & `modules.ts`. |
| **Guarded restore execution** (`request_restore` after in-app approval) | Existing tenant **write** scopes for the targeted workload: Intune `DeviceManagement{Configuration,Apps,ServiceConfig,Scripts,RBAC}.ReadWrite.All` (never `DeviceManagementManagedDevices.ReadWrite.All`); CA `Policy.Read.All` + `Policy.ReadWrite.ConditionalAccess` (or `Policy.ReadWrite.AuthenticationMethod` for auth strengths); Entra `admittedDirectoryPermissions` (e.g., `Group.ReadWrite.All`, `GroupMember.ReadWrite.All`). | Checked during `preview_restore` AND before execution. |

- **Missing scopes or expired session:** MCP never silently attempts interactive consent in the background. Instead, it returns a structured result (`requiresUserAction: "sign_in" | "consent_scopes"`, `missingScopes: [...]`) and, inside the in-app confirmation modal or MCP screen, offers a one-click button invoking the existing `AddPermissionsFlow` (`src/main/auth/add-permissions-flow.ts`) or `createRestoreAccessRefresh` (`src/main/auth/restore-access-refresh.ts`).

---

## 7. Licensing / Tier Gating & Cross-Platform Notes

### 7.1 Licensing & Plan Enforcement (`src/shared/plans.ts`, `src/main/api/plan-gates.ts`)
- Every MCP tool executes through main-process services guarded by `LicenseService.requireEntitlement` and `planGuard`. **MCP can never bypass plan rules** (HTTP 402 maps to a clear MCP tool error explaining which plan unlocks the capability).
- **Recommended tier mapping (see Open Decision #2):**
  - **Community (Free, 1 tenant):** Local MCP server enabled for read-only backup Q&A, search, drift diff, live comparison, and eligible single-item unassigned copy restore (exact parity with the Community UI).
  - **Pro / Trial (2 tenants):** Unlocks MCP access to Azure-stored backups, `replace` restores, restore with assignments, multi-item restores, Entra directory restore, full `AuditLog` queries, change-report actor attribution, and second-tenant unassigned copy.
  - **MSP:** Unlocks multi-tenant portfolio queries across subscribed customer tenants and cross-tenant restore workflows.

### 7.2 Cross-Platform Notes
- **Windows (`x64` & `arm64`, NSIS, MSI, Microsoft Store signed EXE):**
  - Bundle `resources/mcp/tenuvault-mcp.exe` via `extraResources` and sign with **Azure Trusted Signing** in `afterPack` (extending `scripts/sign-capture-helper.cjs` and verifying in `scripts/check-capture-signatures.ps1` / `scripts/check-release-bundle.cjs`).
  - Quote/escape paths with spaces across JSON/TOML/CLI snippets; handle per-user NSIS (`%LOCALAPPDATA%\Programs\TenuVault\...`) vs. per-machine MSI (`C:\Program Files\TenuVault\...`) dynamically via `process.resourcesPath`.
  - Detect both standard `%APPDATA%\Claude\claude_desktop_config.json` and Store/MSIX virtualized `%LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming\Claude\claude_desktop_config.json`.
  - Apply restrictive current-user SID DACLs on `mcp-runtime.json` so other local users on shared Windows admin jumpboxes/AVD hosts cannot read the session token.
- **macOS (`arm64` & `x64`, DMG/ZIP):**
  - Bundle `resources/mcp/tenuvault-mcp` via `extraResources` (in both `electron-builder.config.cjs` and `electron-builder.lab.config.cjs`), signed with **Developer ID** + hardened runtime, included in DMG/ZIP notarization, and verified via `codesign --verify --strict` in release checks.
  - Enforce `0600` permissions on `mcp-runtime.json` inside `~/Library/Application Support/TenuVault/`.
  - **App Translocation guard:** If TenuVault is launched from a read-only DMG or translocated `/private/var/folders/...` path, block one-click client config writes and instruct the user to move TenuVault into `/Applications` first so client configs do not embed ephemeral paths.
- **Linux (`--linux dir` in CI):**
  - Cross-compile `tenuvault-mcp` for Linux in CI so end-to-end bridge smoke tests run natively on GitHub Actions runners. Preserve Electron `safeStorage` rejection of `basic_text`.
- **Lab vs. Stable isolation:**
  - `build:lab` uses port `47622`, its own `userData`, and registers under server name `tenuvault-lab` so Lab testing never overwrites a user's Stable `tenuvault` client entry.

---

## 8. Phased Build Plan & Rough PR Breakdown (v0.7)

| PR | Title (Conventional Commit) | Scope & Verification |
|---|---|---|
| **PR 1** | `feat(mcp): add local MCP server core and read tools` | Add `@modelcontextprotocol/sdk`, `src/main/mcp/` HTTP Streamable server (`127.0.0.1`, Origin/Host guard, bearer token, `mcp-runtime.json` ACLs), `PolicySearchService`, and all read-only tools (`list_tenants`, `list_backups`, `get_backup_details`, `get_policy_snapshot`, `search_policies`, `diff_backups`, `what_changed_since_previous`, `compare_backup_with_live`, `get_audit_log`). Unit + integration tests for DNS rebinding rejection, invalid token rejection, tenant ownership checks, and plan gates. |
| **PR 2** | `feat(mcp): bundle signed stdio bridge for local clients` | Implement small Go bridge in `native/mcp-bridge/` (`stdio` ↔ local Streamable HTTP, closed-app error + opt-in `--hidden` auto-launch, `--self-test`), add build/sign hooks in `electron-builder.config.cjs` & `scripts/sign-capture-helper.cjs` (generalized for helpers), update `scripts/check-release-bundle.cjs`, verify `scripts/check-fuses.cjs` stays strictly enforced (`RunAsNode` remains off), and add `.mcpb` bundle export builder. |
| **PR 3** | `feat(mcp): add guarded restore and backup actions with in-app confirmation` | Implement `PendingActionQueue` (`previewId`, `planHash`, 5-min expiry, max 10 items), `preview_restore`, `request_restore`, `start_backup`, `get_action_status`, `AuditSink` integration (`source: "mcp"`), `handleTrusted` IPC (`mcp:pendingAction`, `mcp:resolveAction`), `returnToApp()` surfacing, and the **MCP Action Confirmation Modal** (reusing restore preview diff UI, replace-mode checkbox, missing-scope consent trigger). Smoke tests for approve, deny, timeout, tampered `planHash`, and Read-Only mode enforcement. |
| **PR 4** | `feat(mcp): add MCP sidebar screen and one-click client setup` | Add `MCP` nav item in `DesktopLayout.tsx` + `/portal/mcp` route in `App.tsx`, master/safety toggles, client detection & atomic config installers/uninstallers (Claude Desktop + `.mcpb` export, Claude Code, Codex CLI, VS Code & Cursor deeplinks, Windsurf, honest ChatGPT/Copilot info card), path-drift repair banner, connection self-test, activity feed, and collapsed Advanced HTTP panel. **Build-pass UI requirement:** Use the **`details` MCP** to review and polish the new MCP screen and confirmation modal, and capture light & dark **PR screenshots** under `pr-assets/mcp/` via a dedicated `scripts/mcp-shots.mjs` script. |
| **PR 5** | `docs(mcp): add local MCP setup guides and release checks` | Add user docs in `docs-site/` (per-client setup, security model, honest ChatGPT/Copilot FAQ), update `RELEASING.md` with macOS/Windows bridge signature verification steps, and run full cross-platform packaged smoke checks. |

---

## 9. Open Decisions for Ugur

1. **Native `stdio` bridge language & toolchain**
   - *Options:* (A) Small Go static binary (`native/mcp-bridge`, single codebase for macOS/Windows/Linux arm64+x64); (B) Rust static binary; (C) Streamable HTTP-only without a `stdio` bridge (drops Claude Desktop `claude_desktop_config.json` and puts bearer tokens in client configs); (D) Re-enable Electron's `RunAsNode` fuse.
   - *Recommendation:* **(A) Go static binary.**
   - *Reason:* Produces tiny (~3–5 MB) zero-dependency binaries across all target OS/arch pairs in CI, needs no Node.js on admin workstations, keeps `RunAsNode` disabled, and avoids writing tokens into client configs.

2. **Licensing / plan gating for MCP**
   - *Options:* (A) Mirror existing UI plan gates (read-only Q&A + Community single-item unassigned copy free on Community; Azure, replace, assignments, multi-item, directory restore, and full audit on Pro; multi-tenant/cross-tenant on MSP); (B) Gate the entire MCP feature behind Pro (`mcpServer: "pro"`); (C) Free read-only MCP on Community, Pro required for *any* write action via MCP.
   - *Recommendation:* **(A) Mirror existing UI plan gates.**
   - *Reason:* Free local AI backup Q&A is a strong adoption hook for Community users without giving away any Pro or MSP feature.

3. **Default write posture & confirmation for `start_backup`**
   - *Options:* (A) Read-Only Mode ON by default; when guarded actions are enabled, both `request_restore` and `start_backup` prompt in-app (with an optional setting to auto-allow `start_backup`); (B) Read-Only ON by default, `start_backup` never prompts once writes are enabled; (C) Guarded actions enabled by default with modal prompts.
   - *Recommendation:* **(A) Read-Only default + confirm all actions (with opt-in auto-allow for `start_backup`).**
   - *Reason:* Gives Intune admins a zero-surprise read-only start and full visibility before any Graph call runs, while letting power users remove friction for backup triggers.

4. **Behavior when TenuVault is completely closed**
   - *Options:* (A) Return a clear "Open TenuVault" MCP error by default + opt-in "Auto-launch TenuVault in background (`--hidden`)" toggle; (B) Always auto-launch TenuVault silently on client connect; (C) Never auto-launch.
   - *Recommendation:* **(A) Clear error by default + opt-in auto-launch.**
   - *Reason:* Respects users who intentionally quit the app while giving daily MCP users one-toggle zero-friction startup.

5. **Claude Desktop installation strategy in 0.7**
   - *Options:* (A) One-click atomic merge into `claude_desktop_config.json` as primary + "Export `.mcpb` Desktop Extension" button (submit to Anthropic's extension directory post-0.7); (B) `.mcpb` only; (C) `claude_desktop_config.json` only.
   - *Recommendation:* **(A) Config merge primary + `.mcpb` export.**
   - *Reason:* Delivers true one-click setup in 0.7 without blocking on Anthropic directory review while supporting drag-and-drop `.mcpb` installs too.

6. **Sidebar placement for the new `MCP` menu item**
   - *Options:* (A) Dedicated item right above `Settings` in the sidebar footer (or its own compact `Connect` group); (B) Inside `Protect`; (C) Inside `Oversight`.
   - *Recommendation:* **(A) Right above `Settings` (or compact `Connect` group).**
   - *Reason:* MCP spans backups, drift, restores, and audit across the whole app, and a fixed bottom slot keeps its live status dot and pending-approval badge always visible even when sidebar groups are folded.

7. **How the `MCP` screen presents ChatGPT and Microsoft Copilot**
   - *Options:* (A) Show an honest "Cloud-only clients" info section explaining why standard ChatGPT chat, Copilot Studio, and M365 Copilot cannot reach a local-only server, pointing users to Codex CLI (for ChatGPT Codex/Work) and VS Code (for GitHub Copilot); (B) Omit ChatGPT and Microsoft Copilot from the screen entirely; (C) Include ngrok/Cloudflare Tunnel instructions.
   - *Recommendation:* **(A) Explicit honest info section, no public tunnel instructions.**
   - *Reason:* Preempts the top support question honestly without encouraging admins to punch public tunnels into workstations holding Intune credentials.

8. **Windows 11 On-Device Agent Registry (`odr.exe`) timing**
   - *Options:* (A) Defer `odr.exe` registration to `0.7.x` once Windows ODR exits preview; (B) Ship an experimental opt-in `odr.exe` button in `0.7.0`.
   - *Recommendation:* **(A) Defer to `0.7.x`.**
   - *Reason:* Keeps `0.7.0` focused on stable, daily-driver clients while our `.mcpb` manifest format keeps Windows ODR trivial to add once Microsoft stabilizes it.
