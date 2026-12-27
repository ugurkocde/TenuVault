---
title: Settings Explorer
description: Find Intune settings and see which policies configure them.
---

Open **Settings Explorer** under **Baselines**. It is included in Community, Pro and Enterprise. You can browse the bundled catalog without connecting a tenant.

## Find a setting

Search by name, description, category or setting ID. Every word must match somewhere in the setting's details. Choose a **Category** to narrow the results.

Select a result to see its description, full category path and available options. Use **Copy** beside the setting ID when you need it for a ticket or a policy review.

## See where a setting is configured

Select a connected tenant and open a setting. **Where this is configured in your tenant** lists Settings Catalog and modern Endpoint Security policies from the last saved scan, with the value and assignment status for each policy.

Select **Scan tenant** to collect results for the selected tenant. The same saved scan supplies the [OpenIntuneBaseline conflict review](/baselines/quick-start/#policy-conflicts-on-overview). If you last scanned with an earlier version of TenuVault, run a new scan to populate Settings Explorer.

The scan reads policies and assignments without editing them. Search and setting details read the local catalog and saved results. Legacy Endpoint Security intents are outside this view. The results flag incomplete reads, and secret values are hidden. See [Data flows](/security/data-flows/) for what the scan saves.
