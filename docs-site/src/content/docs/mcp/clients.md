---
title: "Local MCP clients and troubleshooting"
description: Connect GitHub Copilot, Codex, Claude Code, Claude Desktop, Cursor, Devin or another MCP client on the same computer as TenuVault.
---

<!-- nightly-0.7 -->

[Choose your tenants and enable Local MCP](/mcp/) in TenuVault Desktop 0.7. You can also use **Install** on that screen to enable the server and add the connection in one step. Sign in to your AI client separately. Your plan, usage limits and organization policies apply. Detection checks local apps, executables and settings. It cannot verify a subscription.

:::caution[Local connection, cloud processing]
TenuVault and your client communicate on the same computer. When your client uses a cloud model, it sends tool results outside your Microsoft tenant to its AI provider, including in read-only mode. Results can contain tenant and policy names, settings, assignments and audit details. Use an approved client, model and account. Keep Local MCP off if you cannot share this information. [Review the data flow](/security/data-flows/#local-mcp-access).
:::

## Choose your client

| Where you work | Choose in Local MCP |
| --- | --- |
| Copilot in VS Code or the `copilot` terminal command | [GitHub Copilot](#github-copilot) |
| An editor-managed VS Code profile | [VS Code or VS Code Insiders](#vs-code-editor-profiles) |
| Codex CLI, IDE extension or a local Codex session in a desktop app | [Codex](#codex) |
| Claude Desktop | [Claude Desktop](#claude-desktop) |
| The `claude` command or a local Claude Code session | [Claude Code](#claude-code) |
| Cursor or Cursor CLI | [Cursor](#cursor) |
| Devin Local or Devin CLI | [Devin Desktop and CLI](#devin-desktop-and-cli) |
| An older Windsurf installation | [Windsurf](#windsurf) |
| Another client running on this computer | [Other MCP clients](#other-local-clients) |

Open **Local MCP** and choose **Refresh** after installing a client. Expand **More supported clients** for other options. **Install** adds a user-level server called `tenuvault`. The client launches the bundled `tenuvault-mcp` program over standard input and output (stdio). You do not need Node.js, Go, a separate server download, a provider API key in TenuVault or Microsoft credentials in the client.

For manual setup use **Copy config** or **Copy command** to get the path for this installation. Merge only the new entry into existing settings. On Windows, use PowerShell for copied commands. On any platform, make sure your client runs the command locally under the same operating system account as TenuVault. A remote development host, container or hosted agent has a different filesystem and loopback address.

<figure class="docs-screenshot" data-focus="28.2 39.1 31.7 3.7">
  <a href="/images/screenshots/mcp-consent-light.webp" aria-label="Open full-size screenshot of the GitHub Copilot confirmation">
    <img src="/images/screenshots/mcp-consent-light.webp" alt="The Local MCP install dialog names Fabrikam as the tenant shared with GitHub Copilot" width="2200" height="1760" loading="lazy" decoding="async" />
  </a>
  <figcaption>Check the tenant name and ID before selecting Turn on and install. The example shares only Fabrikam in read-only mode.</figcaption>
</figure>

After installation, **Configured** means the entry was found. To verify the entire connection, start a new local session, enable the tools in the client and ask it to call `list_tenants`. Check for that call in **Recent activity** in TenuVault. A configuration listing alone cannot verify a connection.

## Claude Desktop

1. Quit Claude Desktop completely.
2. Select **Install** beside **Claude Desktop**. TenuVault adds `mcpServers.tenuvault` to `claude_desktop_config.json`.
3. Reopen Claude Desktop and check its local MCP servers. Ask it to list the TenuVault tenants.

On macOS the file is in `~/Library/Application Support/Claude/`. On Windows it is in `%APPDATA%\Claude\`, or in the Microsoft Store package under `%LOCALAPPDATA%\Packages\Claude_<package family>\LocalCache\Roaming\Claude\`.

If you prefer a desktop extension, choose **Export .mcpb** and open the saved file in Claude Desktop. Use one installation method to avoid duplicate entries. The extension includes a copy of the bridge for the current operating system and processor. Export and reinstall it after a bridge compatibility change or when you switch architectures. Remove an imported extension from Claude Desktop itself.

If you opted into background launch, the extension looks for TenuVault in Applications on macOS and the standard per-user or Program Files installation folders on Windows. For a custom location, open TenuVault first or use **Install** to point the client directly at the installed bridge.

## Claude Code

Select **Install** or use **Copy command** and run it in a terminal. TenuVault uses the Claude CLI at user scope when available. It can also edit `mcpServers` in `~/.claude.json`. If TenuVault sees `CLAUDE_CONFIG_DIR`, it looks for `.claude.json` in that directory. Check the entry with `claude mcp get tenuvault`. Start a new local session in a project you trust and open `/mcp` to confirm that the server is connected. Claude Desktop and Claude Code have separate settings.

```sh
claude mcp add --scope user tenuvault -- "/Applications/TenuVault.app/Contents/Resources/mcp/tenuvault-mcp" --channel stable
```

## Codex

Choose **Install** beside **Codex**. The Codex CLI, IDE extension, Codex desktop app and local Codex sessions in ChatGPT desktop can share a user configuration on this computer. Use the same `CODEX_HOME` and local user account. Start a new local session and check that `tenuvault` appears in the MCP server list. With the CLI you can check the saved entry using `codex mcp get tenuvault` and the session using `/mcp`.

TenuVault uses the Codex CLI when available and can also add the entry directly to `~/.codex/config.toml` or `config.toml` under `CODEX_HOME`. [Codex MCP settings](https://developers.openai.com/codex/mcp/) apply to these local sessions. A hosted Codex task cannot launch the bridge on your computer.

The following entry uses the standard macOS installation path.

```toml
[mcp_servers.tenuvault]
command = "/Applications/TenuVault.app/Contents/Resources/mcp/tenuvault-mcp"
args = ["--channel", "stable"]
```

## GitHub Copilot

Choose **Install** beside **GitHub Copilot** for the current Copilot experience in VS Code and for GitHub Copilot CLI. You need only one installation when they use the same local home directory. TenuVault adds `mcpServers.tenuvault` to `~/.copilot/mcp-config.json` or to `mcp-config.json` under `COPILOT_HOME` if set. It uses stdio and a two-minute tool timeout. A new entry offers all tools allowed by your access mode. Repairing a path preserves existing tool restrictions.

### Copilot in VS Code

Start a local **Copilot** session, run **Chat: Open Customizations** and choose **MCP Servers**. Look for `tenuvault` under **Copilot Global**. Check the server command, review any trust prompt and enable its tools. If your version uses an editor-managed profile, follow the [VS Code instructions](#vs-code-editor-profiles) below. See Microsoft's [MCP configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration) for the differences between the two files.

### GitHub Copilot CLI

Run `/mcp reload`, then `/mcp list` in Copilot CLI. You can inspect the saved configuration with `copilot mcp get tenuvault`. If you prefer to add the server from the terminal, use **Copy command**. For a standard macOS installation the command is

```sh
copilot mcp add --timeout 120000 tenuvault -- "/Applications/TenuVault.app/Contents/Resources/mcp/tenuvault-mcp" --channel stable
```

## VS Code editor profiles

Use the **VS Code** entry for an editor-managed profile, including the older Local experience. Avoid adding the same server to both the profile and Copilot Global. Choose **Install**, review the server in VS Code and confirm the installation there. In the Command Palette, run **MCP: List Servers** and start TenuVault if necessary. Check that the tools are enabled for the agent you are using. Your organization may restrict MCP or require trust approval.

VS Code stores profile servers under `servers` in `~/Library/Application Support/Code/User/mcp.json` on macOS and `%APPDATA%\Code\User\mcp.json` on Windows. The installer uses VS Code Insiders when it is the only edition detected. Its user folder is `Code - Insiders`. Comments in the user file are supported.

## Cursor

Select **Install** and approve the prompt if Cursor opens. Check Cursor's MCP settings, then refresh **Local MCP** in TenuVault. Cursor CLI reads the same user file, `~/.cursor/mcp.json`, under `mcpServers`. Enable the server in Cursor before asking a question. To check the CLI, run `cursor-agent mcp list-tools tenuvault`.

## Devin Desktop and CLI

Choose **Install** beside **Devin Desktop and CLI**. In Devin Local, open **Customize → MCPs → This computer** and refresh. With Devin CLI use `devin mcp list`. The user configuration is `~/.config/devin/mcp_config.json` on macOS and `%APPDATA%\devin\mcp_config.json` on Windows. A custom `XDG_CONFIG_HOME` on macOS changes the parent folder. Keep the entry in local settings. Devin Cloud cannot run this bridge on your computer.

## Windsurf

For an older Windsurf installation, select **Install** to add the entry under `mcpServers` in `~/.codeium/windsurf/mcp_config.json`. Refresh Windsurf's MCP server list. Reopen Windsurf if the tools have not appeared.

## Windows Agent Registry (experimental)

On a Windows 11 PC with [the required preview components](https://learn.microsoft.com/windows/ai/mcp/servers/mcp-manual) and `odr.exe` available, the **Windows Agent Registry** row offers **Register**. Start the server, choose your access mode and select **Register**. TenuVault reads the running server's tool list, generates a local manifest and asks Windows to register the bridge. Select **Unregister** to remove it. Windows records a [fixed version and tool list](https://learn.microsoft.com/windows/ai/mcp/servers/mcp-mcpb). After changing the access mode, updating TenuVault or moving the bridge, unregister and register it again. TenuVault flags an outdated registration as **Needs repair**.

The registry is optional. Windows may block unpackaged connectors or isolate them from the user session that owns your backups. If your device policy prevents registration or access, keep your security settings in place and use one of the local clients above.

## Other local clients

Under **Other MCP clients**, copy the stdio configuration. This example assumes TenuVault is installed in Applications on macOS.

```json
{
  "mcpServers": {
    "tenuvault": {
      "command": "/Applications/TenuVault.app/Contents/Resources/mcp/tenuvault-mcp",
      "args": ["--channel", "stable"]
    }
  }
}
```

On Windows the program is `resources\mcp\tenuvault-mcp.exe` under the installed app directory. Let TenuVault copy the full path with JSON escaping. Lab builds use a separate `tenuvault-lab` entry and `--channel lab`.

### Direct local HTTP

Use this only for clients on the same computer that support Streamable HTTP and can provide a bearer token. The bundled bridge already handles authentication.

1. Expand **Advanced**, enable **Direct local HTTP access** and verify on your device.
2. Copy the URL and header template. The standard URL is `http://127.0.0.1:47621/mcp`. The lab default is `47622`. If a port is busy, TenuVault chooses a free loopback port. Always check the displayed URL after a restart.
3. Select **Copy token**, verify again, put the token into the client's protected credential store and clear your clipboard. Replace the placeholder in `Authorization: Bearer <token>` through that store. Keep the token out of prompts, source control, shared settings and screenshots.
4. To change the preferred port, enter a number from 1024 through 65535, select **Apply port** and update direct clients. **Rotate token** invalidates the previous token. Copy the new value to each direct client.

Anyone who can reach the local endpoint with this token has MCP access. Keep the endpoint on loopback. Do not proxy, tunnel or expose it to the internet. Browser-origin requests are refused. See [local MCP access](/security/data-flows/#local-mcp-access).

## When a client starts clicking through TenuVault

Stop the task in the AI client. Check its transcript for computer use, screenshots, shell commands or file reads. Those actions use the client's own permissions. The server may focus TenuVault for a pending approval, but it has no tool for navigating the app. **Recent activity** records Local MCP calls only.

In Codex, check the session's enabled plugins and tools as well as the `tenuvault` server. In Claude, Copilot or another agent, review the tools enabled for that session. Disable computer use, terminal and file access for this task where supported. If your client cannot isolate them, use a client or profile that can. Start a new session and [try the backup health prompt](/mcp/#ask-about-a-backup). Never grant an assistant permission to approve its own request.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| The new backup tools are missing | Restart the client and refresh its tool list. Check any per-tool restrictions. Re-export a copied extension or refresh a Windows registration after an update. |
| Device verification is unavailable | Bring TenuVault to the foreground. On Windows, [desktop verification](https://learn.microsoft.com/windows/win32/api/userconsentverifierinterop/nn-userconsentverifierinterop-iuserconsentverifierinterop) requires Windows 11 build 22000 or later. Check your Windows Hello settings and organization policy, or your Mac login settings. Read-only access and denial still work. |
| The client says TenuVault is closed | Open TenuVault, confirm **Running** and reconnect. The server stays available in the tray or menu bar. To start the app on demand, opt in to **Start TenuVault in the background when a client connects**. |
| Claude Code reports **Not checked (folder not trusted)** | Run `claude mcp list` from a project you already trust. Claude Code skips local server health checks in untrusted folders. |
| Your organization disabled Local MCP | Ask your administrator about [DisableLocalMcp](/security/data-flows/#local-mcp-access). The app checks it at startup. |
| A client shows **Not detected** | Launch the client once and select **Refresh**. A desktop app may not inherit environment variables from your terminal. For a custom profile or configuration directory, use the copied command or config in that client's local user settings. |
| TenuVault asks you to move the app | On macOS, move TenuVault from the disk image into Applications. Launch the installed copy before adding clients. |
| **Needs repair** appears after moving or updating TenuVault | Choose **Repair client paths**, then restart the affected clients. A copied extension or Windows registry entry may need reinstalling separately. |
| **Manual setup required** | Review the file path on the row. Fix invalid JSON, JSONC or TOML and check for a different server using the same name. TenuVault leaves an unsafe file unchanged and shows a snippet for manual setup. |
| A configuration edit went wrong | Quit the client. Before editing an existing config, TenuVault saves the previous file beside it with the suffix `.tenuvault.bak`. Compare the files before restoring the backup. It can contain credentials for other servers. |
| **Test local server** works but the client has no tools | Confirm the native install prompt, check client policy and restart the client. Some clients cache tool lists. The test only checks the bridge and local server. |
| A tenant is missing or a call needs sign-in | Check **Shared tenants**, the account, storage and [plan coverage](/licensing/) in TenuVault. To change the selection, turn off Local MCP first. Supply the tenant ID explicitly when sharing several tenants. |
| A restore request timed out | Check **Pending approvals**, **Recent activity** and the [audit trail](/audit-log/) before making another request. A client timeout can occur while TenuVault is still waiting or executing. |

### Can I use ordinary ChatGPT chat?

Standard chat on the web or desktop uses a remote connector and cannot start this local stdio program. For a local Codex session in ChatGPT desktop, use the [Codex setup](#codex). Avoid using a tunnel to connect a hosted service.

### Can I use Microsoft 365 Copilot or Copilot Studio?

These services need a remote endpoint. TenuVault supplies a local server only. For GitHub Copilot on the same machine, use [GitHub Copilot](#github-copilot) in VS Code or the CLI.
