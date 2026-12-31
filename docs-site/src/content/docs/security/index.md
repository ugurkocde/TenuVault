---
title: "Security and privacy"
description: How TenuVault accesses your tenant, where your data goes, and what TenuVault the company can and cannot see.
---

TenuVault Desktop connects directly to Microsoft and the storage you choose. It runs backups and restores without an AI account. Optional features such as alerts, feedback and [Local MCP](/mcp/) can share information with destinations you choose. Review the [network connections and data flows](/security/data-flows/) before enabling them.

[Azure settings sync](/getting-started/multiple-admins/#sync-backup-choices-between-computers) stores readable JSON in your Azure account, including backup scope and the publisher’s personal schedule and retention. Grant **Storage Blob Data Contributor** and account **Reader** only to trusted admins who need direct access. Writers can change future coverage. In Windows roles mode, TenuVault also requires `config.edit`. The file contains no credentials, keys, role assignments, notification settings or service policy. The service runs independently. Desktop ownership never transfers automatically.

## At a glance

| Question | Answer |
| --- | --- |
| Whose app registration does TenuVault use? | On **Connect**, choose **TenuVault app** or **Your own app registration**. The first option is available only when the TenuVault service confirms it is enabled. You can always choose your own registration. [Compare permissions](/security/permissions/). |
| What kind of permissions? | Admin sign-in uses delegated permissions. The optional [Backup Reader](/backups/backup-reader/) uses read-only application permissions. Azure Automation uses a managed identity. |
| Is there a client secret or certificate? | The interactive app is a public client without a client secret. The Backup Reader can use a locally generated certificate, an existing Windows certificate or a managed identity on supported Windows hosts. |
| Who does TenuVault act as? | By default, the signed-in admin. With [app sign-in](/getting-started/app-sign-in/), the Backup Reader handles reads, including manual backups. Tenant changes still require an administrator session. |
| Do MFA and Conditional Access apply? | Yes. The signed-in admin’s policies apply. The Backup Reader is an application, so Conditional Access for workload identities applies to it instead. See [Conditional Access and TenuVault](/security/conditional-access/). |
| Where do backups go? | To an encrypted local folder or share, or to your own Azure storage account with Azure encryption at rest and role-based access. You can also send [secondary copies](/settings/#secondary-copies) to Amazon S3 and up to two folders or shares. |
| Does tenant data reach TenuVault servers? | License and trial checks can include your tenant ID, client ID, installation ID and a short-lived Microsoft ID token. Feedback you choose to send may contain tenant details. Apart from feedback and setup diagnostics you choose to share, TenuVault servers do not receive or store your tenant configuration, settings, backups, Microsoft access or refresh tokens, or credentials. See [Network connections and data flows](/security/data-flows/). |
| Does Local MCP keep AI processing on this computer? | Local MCP connects your client to TenuVault on the same computer. When using a cloud model, the client sends tool results outside your Microsoft tenant to its AI provider. Even read-only results can include policy settings, identifiers and assignments. [Choose which tenants to share](/mcp/) or [disable Local MCP by policy](/deploy/#disable-local-mcp). |
| Who processes data for TenuVault? | TenuVault uses the following service providers and never sells data or shares it for their own marketing. Each license activation (installation ID, tenant ID, operating system and app version) is recorded with your license key in Polar, the merchant of record. Licenses shared with a tenant are stored with the tenant ID and client ID in TenuVault's database at Supabase, and Vercel hosts the services and keeps request logs. Feedback you choose to send is stored up to 12 months; the email copy to support is kept as support correspondence. See [Service providers](https://www.tenuvault.com/privacy#processors) in the privacy policy. |
| Can I check this myself? | Yes. The source code is public at [github.com/ugurkocde/TenuVault](https://github.com/ugurkocde/TenuVault). |

## How TenuVault connects to your tenant

TenuVault runs on your computer. It connects directly to Microsoft for tenant operations and uses TenuVault services for features such as licensing and CIS Benchmarks content.

1. **Choose how to connect.** With **TenuVault app**, an admin approves access for your tenant. With **Your own app registration**, you can [create a registration](/getting-started/app-registration/) or [sign in with an existing one](/getting-started/connect-tenant/).
2. **You sign in as yourself.** When you add a tenant, you sign in with your own admin account. The sign-in opens in your system browser on Windows and macOS, so you can use a separate admin account rather than the one signed in to the computer.
3. **Delegated access by default.** For interactive work, your access is limited to the [delegated permissions](/security/permissions/) approved for the app and the actions your own roles allow.
4. **Your policies apply.** Because you sign in interactively, MFA, Conditional Access, sign-in frequency and device compliance requirements apply as they do in the Intune admin center. When Microsoft asks for a new sign-in, TenuVault stops and asks you to sign in again. Background work never opens a sign-in window on its own.
5. **Changes are attributed to you.** Restores and other writes are made with your token, so they appear under your name in the Intune and Entra audit logs, just like changes you make in the portal.
6. **Optional: a read-only Backup Reader.** When session controls such as sign-in frequency stop scheduled backups at night, you can add the [Backup Reader](/backups/backup-reader/) on Pro and Enterprise. It is a second identity with read-only permissions: an app registration with a certificate, or the managed identity of an Azure VM or Arc server. Scheduled backups use it, and with [app sign-in](/getting-started/app-sign-in/) everything else that only reads. Every change still uses your own token. It cannot change Intune or delete backups.

<figure class="docs-screenshot" data-focus="82.8 73 11.6 8.3">
  <a href="/images/screenshots/admin-session.webp" aria-label="Open full-size screenshot of the App sign-in section showing a temporary administrator session and Sign out now">
    <img src="/images/screenshots/admin-session.webp" alt="The App sign-in section showing a temporary administrator session and Sign out now" width="1716" height="912" loading="lazy" decoding="async" />
  </a>
  <figcaption>In this example, the Backup Reader handles reads. Check when the administrator session ends, or select Sign out now after the change finishes.</figcaption>
</figure>

:::note
TenuVault calls Microsoft Graph and Azure directly from your machine. There is no TenuVault proxy or relay in between.
:::

## What stays on your machine

TenuVault keeps its working data in an encrypted store in your user profile, protected by the operating system (Windows DPAPI or the macOS Keychain). This includes:

* Your Microsoft token cache (access and refresh tokens).
* Your tenant profiles and sign-in accounts.
* Your license key and license activations.
* The encryption keys for your backups.
* The private key for a Backup Reader certificate generated by TenuVault. For an existing Windows certificate, Windows or the TPM holds the private key.
* What TenuVault observed about each tenant's connection, so it can tell you when something changed: the permission names in your last token, Microsoft's error code when a sign-in was refused, which policy types each of your last backups could read, and for each policy type when a backup last read it and which backups were refused it since, including whether those backups' own tokens held the required read permission when that is known. It holds no tokens, names or error messages; the account that signed in is kept as its ID. For an access loss you have acknowledged, it keeps the connection, policy type and first refused backup, so a later loss of that type or another connection can be reported again.

If the operating system cannot provide this protection, the packaged app refuses to start rather than store this data in plain text.

Backups on your device are encrypted with AES-256-GCM before they are written to disk. Azure stores readable JSON policies with encryption at rest. Anyone who can write to the backup container is trusted like an Intune admin.

New S3 destinations use TenuVault encryption by default. Check the format of existing destinations. Anyone with read access to a readable JSON copy can see sensitive settings. Keep the recovery key separate from encrypted copies. See [Encryption and recovery key](/security/encryption/).

## What TenuVault the company can see

TenuVault talks to tenuvault.com for license checks, the App Backup capture check, CIS Benchmarks content, and feedback or setup diagnostics you choose to send. Only Pro and Enterprise download CIS content. The Community preview and sample report send no CIS content requests or sign-in proof. [Network connections and data flows](/security/data-flows/) lists the requests in detail.

| TenuVault can see | When |
| --- | --- |
| Your license key | When this machine activates, refreshes or releases a key. Community sends no key. |
| Your tenant ID or its SHA-256 hash | Key activation and refresh send the hash when the license service advertises hash support and a recent Microsoft ID token is available as proof. Otherwise the request sends the original tenant ID. The ID token itself contains the original tenant ID. |
| The client ID of your app registration | When a license key is activated or refreshed for a tenant you are signed in to, so the license can be shared with that tenant's other admins. |
| A random installation ID | Each activation and refresh. It is generated on your machine and identifies this installation, not you. |
| Your operating system (Windows or macOS) and the TenuVault version | When a tenant is activated, and with organization license checks. The App Backup capture check also names them, in its standard `User-Agent` header. |
| The signed entitlement from your last license check | When you open the CIS Benchmarks page or load a benchmark on Pro or Enterprise, and when you buy during or after a trial. It contains your license key ID, the activation ID, the tenant ID, the installation ID, your plan and, where it applies, whether the audit trail and CIS remediation are included. See [CIS Benchmarks content](/security/data-flows/#cis-benchmarks-content). |
| A Microsoft ID token for your sign-in | When a license is shared with your tenant, or when you use a license your organization shared. The token contains identity claims such as your name and user principal name. The licensing service verifies it with Microsoft's public signing keys to confirm which tenant and app registration you signed in to, and does not store it. |
| Your public IP address | As with any web request. The licensing service uses it only to rate limit requests. |
| That an App Backup installer capture is starting | Each time you select **Start backup** in App Backup on Windows. The request carries one random value made for it, and no Microsoft token, tenant ID, license key or installation ID. See [Capture check](/security/data-flows/#capture-check). |
| Setup diagnostics, if a new install chooses to share them | For 30 days after you agree: which setup steps worked, Microsoft error codes such as `AADSTS53003`, app version, operating system and a random ID that links the steps. Never tenant names or IDs, account names, client IDs, error messages, policies or backups. Kept 180 days. Turning it off deletes the events already sent; only the random ID is kept for 180 days, as a marker so late uploads are discarded. See [Setup diagnostics](/security/data-flows/#setup-diagnostics). |
| Feedback you send | Only when you click **Send feedback** in **Share feedback**: your answers, the reply-to email if you enter one, app version, operating system, plan, the page name when known and a random message ID. A screenshot of the window only if you tick it; it may show tenant, policy or user names. Stored up to 12 months; the email copy to support is kept as support correspondence. A keyed hash of your IP address is kept 24 hours for rate limiting. See [Feedback](/security/data-flows/#feedback). |

If you buy a plan, the purchase itself is handled by Polar, the payment provider, which holds your billing details. Your license key and its activations are managed there.

Apart from what you write in feedback and a feedback screenshot you choose to attach, TenuVault never sees:

| TenuVault never sees | |
| --- | --- |
| Your Intune and Entra policy contents | The desktop app reads and writes policy contents directly through Microsoft Graph. A feedback screenshot you choose to send may show policy contents. Local MCP results go directly to your client. |
| Your backups | Stored in the folders, shares, Azure account and S3 bucket you choose. TenuVault servers receive no backup files. |
| Access tokens and refresh tokens | They stay in the encrypted token cache on your machine. |
| Your backup recovery key | It is created on your machine and only leaves it when you save it to a file yourself. |
| Your storage account contents | TenuVault has no access to your Azure subscription. |

TenuVault contains no analytics or crash reporting.

## Control and revoke access

To disconnect AI clients, turn off **Local MCP** in TenuVault. This revokes the direct HTTP token and stops new requests. A client or provider may retain results it already received. Review your provider’s controls to manage that history.

You control access to your tenant with either sign-in method.

* **Limit who can sign in with your own registration.** Run the setup script with `-AllowedGroupId` to require user assignment. Only members of that group can then sign in to TenuVault. See [App registration and delegated permissions](/security/permissions/#restrict-sign-in-to-a-group).
* **Revoke access.** Remove admin consent for the app in the Microsoft Entra admin center. If your organization owns the registration, you can also delete it.
* **Sign out on one machine.** Remove the tenant from TenuVault on the **Tenants** page. This signs you out of the tenant on that machine, stops its scheduled backups and frees its license slot. Existing backups are kept and nothing in the tenant changes.
* **Apply your own policies.** Conditional Access, sign-in frequency and device compliance policies that target the app registration or your admins apply to TenuVault too.
* **Revoke the Backup Reader.** Remove a computer's certificate from the Backup Reader app registration, or delete the app registration; Microsoft then refuses it. To switch that computer's scheduled backups back to your sign-in, select **Remove** on its **Backup Reader** card, which also deletes the private key.

## Review the source

The TenuVault Desktop source code is public at [github.com/ugurkocde/TenuVault](https://github.com/ugurkocde/TenuVault) so you and your security team can review how it signs in, what it sends and how it protects backups. TenuVault is commercial software; the source is published for transparency and review.

Windows builds are signed with Azure Trusted Signing. macOS builds are signed and notarized by Apple.

## In this section

* [App registration and delegated permissions](/security/permissions/): every permission and why it is needed.
* [Network connections and data flows](/security/data-flows/): every outbound destination and what is sent to it.
* [Encryption and recovery key](/security/encryption/): how backups on your device and in Azure are protected, and when you need the recovery key.
* [Conditional Access and TenuVault](/security/conditional-access/): how your policies apply, and how to keep scheduled backups running under sign-in frequency.
