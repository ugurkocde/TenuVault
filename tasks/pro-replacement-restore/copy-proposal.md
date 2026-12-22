# Copy proposal: Pro restores a backup into the other tenant of its license

**Proposal, needs Ugur's approval.** Website pricing copy is a separate website change (ugurkocde/TenuVault-Website). The docs-site pages are updated in PR #405 itself. Publish the website text only when the app release with this feature ships.

Quoted "before" text is from TenuVault-Website `main` at f06b2d7.

## 1. Pricing page comparison table (`src/app/(desktop)/pricing/page.tsx`, Restore group)

Before:

```ts
{
  feature: "Copy items to other tenants when restoring",
  plans: [false, false, true],
},
```

After:

```ts
{
  feature: "Restore a backup into another tenant",
  detail:
    "Created as unassigned copies with the Default scope tag. Pro restores into the other tenant of your Pro license, for example production into a test tenant. MSP restores into any number of tenants.",
  plans: [false, "Into the other tenant of your Pro license", "Into any number of tenants"],
},
```

## 2. Pricing page note under the comparison table

Before: "Bulk actions and cross-tenant configuration copies require MSP on the tenants involved. Restoring an App Backup into another tenant needs Pro or MSP on the destination tenant. Pro promotion covers its two licensed organization tenants."

After: "Bulk actions require MSP on the tenants involved. Pro restores a backup into the other tenant of the same license; MSP restores into any number of tenants. Restoring an App Backup into another tenant needs Pro or MSP on the destination tenant. Pro promotion covers its two licensed organization tenants."

## 3. Home page FAQ "Can I restore into a different tenant?" (`src/app/(desktop)/page.tsx`)

Before: "Yes. Copying configuration into another tenant needs MSP on every participating tenant; those copies are created unassigned and require reviewed target dependencies, so nothing is pushed to devices by surprise. Restoring an App Backup into another tenant needs Pro or MSP on the destination tenant only, and a Pro trial counts."

After: "Yes. Pro restores a backup into the other tenant of the same license, for example production into a test tenant, and MSP restores into any number of tenants. The copies are created unassigned with the Default scope tag, and dependencies are restored first, so nothing is pushed to devices by surprise. Restoring an App Backup into another tenant needs Pro or MSP on the destination tenant only, and a Pro trial counts."

## 4. Home page plan feature line (`src/app/(desktop)/page.tsx`, the line "Copy configuration into another tenant, unassigned and with reviewed dependencies")

Keep the line. If it sits in the MSP list only, add to the Pro list: "Restore a backup into the other tenant of your Pro license, unassigned".

## 5. llms.txt Pro line (`src/app/llms.txt/route.ts`)

Add after "restore of App Backups into another tenant (the destination tenant's plan decides),": "restoring a backup into the other tenant of the same license as unassigned copies,".

## 6. Other pages to align later

- `src/lib/content/guide-pages.ts`: "MSP adds unassigned copies into another tenant when both tenants are on MSP." becomes "Pro restores unassigned copies into the other tenant of its license; MSP into any number of tenants."
- `src/lib/content/compare-pages.ts` (MSP page): "Bulk actions and cross-tenant configuration copies need MSP on every participating tenant." becomes "Bulk actions need MSP on every participating tenant. Pro restores a backup into the other tenant of its license; copies into any number of tenants need MSP."

No competitor names, no customer names or numbers.
