/** The workflow a job or run belongs to. Internal ids, kept stable; the screens they open are in OIB_ROUTES. */
export type OibFlow = "new" | "existing" | "validate" | "assign"

export const OIB_ROOT = "/portal/oib"

/** The screen of each workflow. */
export const OIB_ROUTES: Record<OibFlow, string> = {
  new: `${OIB_ROOT}/deploy`,
  existing: `${OIB_ROOT}/manage/existing`,
  assign: `${OIB_ROOT}/manage/assignments`,
  validate: `${OIB_ROOT}/validate`,
}

export const OIB_CUSTOMISE_ROUTE = `${OIB_ROOT}/customise`

/** Where the pre-sub-menu routes (`/portal/oib/new` and so on) now go; kept so saved links and notes still work. */
export const OIB_LEGACY_REDIRECTS: Record<string, string> = {
  new: OIB_ROUTES.new,
  existing: OIB_ROUTES.existing,
  assign: OIB_ROUTES.assign,
  manage: OIB_ROUTES.existing,
}
