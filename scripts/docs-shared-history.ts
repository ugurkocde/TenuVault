// The viewer sees projected manifests, with no blob lengths. A changed
// fingerprint cannot establish which visible settings changed.
export function sharedHistoryRow(row: { totalPolicies: number; changes: { modified: number } | null; comparedWith: string | null }) {
  const hidden = !!row.changes?.modified && !!row.comparedWith
  return {
    ...row, shared: true, configs: row.totalPolicies, size: 0, sizes: {}, sizeFormatted: "0 KB",
    ...(hidden && { redacted: true, changes: null, comparedWith: null }),
  }
}
