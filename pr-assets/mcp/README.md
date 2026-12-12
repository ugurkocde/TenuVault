# Local MCP screen and approval dialogs

Captured with `npm run build` and `node scripts/mcp-shots.mjs` from the built desktop app in an isolated profile. All tenant, activity, client and approval data are fictional. Use `--docs` to refresh the three lossless WebP illustrations in the setup guides.

| View | Light | Dark |
| --- | --- | --- |
| Tenant and cloud processing confirmation | [Light](mcp-consent-light.png) | [Dark](mcp-consent-dark.png) |
| Read-only server and clients | [Light](mcp-light.png) | [Dark](mcp-dark.png) |
| Direct HTTP settings | [Light](mcp-advanced-light.png) | [Dark](mcp-advanced-dark.png) |
| Create copies | [Light](mcp-confirm-copy-light.png) | [Dark](mcp-confirm-copy-dark.png) |
| Replace in place | [Light](mcp-confirm-replace-light.png) | [Dark](mcp-confirm-replace-dark.png) |

## Local verification on 12 December 2026

The [verification commands](../../RELEASING.md#verify-external-clients) used disposable profiles, a shared fictional tenant, an excluded customer and simulated Microsoft data. Both unpacked macOS bridges passed the native and client suites on Apple silicon. The Intel executable ran under Rosetta. These were unsigned test builds.

After integrating the 0.6.6 fixes, the app suite passed 12,330 tests with 230 skipped across 610 files. All 71 desktop smoke checks passed. The Go race tests, release bundle checks and both Entra scope checks passed. The docs build verified all internal links across 58 pages.

Each Mac package passed the six Electron fuse checks and seven native and SDK checks. Both bridges passed all eight client checks before integration. After integration, the Codex CLI, bundled Codex, Claude Code, GitHub Copilot CLI and Claude Desktop extension checks passed again on both architectures. The VS Code, Devin and Cursor checks below refer to the earlier run.

| Client or surface | What ran successfully |
| --- | --- |
| TenuVault Desktop 0.7.0 | Built Electron renderer and preload, setup service, native bridge and SDK client. Cancelled consent, installed into Copilot Global, tested the local server, verified isolation, denied a backup, deferred and reopened an approval, confirmed one simulated replacement and checked replay, removal and shutdown. |
| Codex CLI 0.177.3 and Codex 0.171.0-alpha.13.2 bundled with ChatGPT desktop | Both app-server processes loaded the installation and called the tenant, backup and snapshot tools. Both rejected an excluded tenant, received the redacted snapshot, switched from 11 to 13 tools, received a denied backup request and returned to 11 tools. Both also ran `codex exec` with a loopback Responses API and verified the outbound tenant and redacted policy results. |
| GitHub Copilot CLI 1.0.125 and Claude Code 2.1.346 | Each CLI used a loopback model to request the tenant list and a policy snapshot. The model received permitted results and redaction markers. Requests contained no excluded customer, local bearer token or sensitive test value. Also checked Copilot's manual add command and removal. |
| Cursor CLI 2026.12.10-bbb5732 | Enabled the installed server, found all 11 read tools, confirmed the 13 tools in guarded mode and verified removal. |
| VS Code 1.150.0 | Accepted the editor profile definition with `code --add-mcp`. An SDK client invoked the command saved by VS Code. |
| Claude Desktop extension | Anthropic's `mcpb` 2.1.2 unpacked and validated the bundle. An SDK client launched the embedded executable and read the shared tenant. |
| Devin CLI 3000.17.16 | Listed the installed server. An SDK client ran the listed command and read the shared tenant. |
| Claude Desktop file, older Windsurf file, custom stdio and direct HTTP | SDK calls against the configured entries. The HTTP checks included tenant isolation, credential rotation and shutdown. |

### Remaining release checks

The isolated Claude Desktop and VS Code GUI runs did not complete a signed-in tool call. The other desktop client checks above cover their local engines, CLI, configuration or exported extension as specified. Check the actual signed-in conversations, trust prompts and provider permissions with approved test accounts. The loopback model does not exercise provider billing or retention. No live Microsoft tenant changes were attempted.

Run the [platform checks](../../RELEASING.md#verify-the-local-mcp-server) on signed builds. The x64 and arm64 Windows and Linux cross-builds passed the bridge format, byte comparison and Electron fuse checks on macOS. The Windows test directories lacked the separate Windows App Backup capture helper and cannot be distributed. Native runtime behavior and the experimental Windows Agent Registry still require matching hosts. Keep production credentials and customer records out of captures.
