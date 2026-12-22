#!/usr/bin/env bash
# Runs inside the setup video image (see Dockerfile). Started by local.mjs:
#
#   run.sh record FV-03 FV-04 ...   records, edits and verifies the 16:9 docs walkthroughs into /output/<id>
#   run.sh check                    the former CI check: tool tests, every offline scenario in both
#                                   aspect ratios, and FV-01 parity
#
# /src is the repository, mounted read-only. It is copied to /work (tracked and unignored files only),
# so dependencies and the build are Linux-native and never reach the host checkout.
set -euo pipefail

mode=${1:-}
shift || true
[ "$mode" = record ] || [ "$mode" = check ] || { echo "Usage: run.sh record <FV-xx>... | run.sh check" >&2; exit 2; }

git config --global --add safe.directory /src
mkdir -p /work
git -C /src ls-files -z --cached --others --exclude-standard | (cd /src && tar --null -T - -cf - 2>/dev/null) | tar -xf - -C /work
cd /work

echo "Installing dependencies"
npm ci --no-audit --no-fund --loglevel=error
node scripts/build-mcp-bridge.mjs --all-arches
npm ci --prefix tools/setup-videos --no-audit --no-fund --loglevel=error
node tools/setup-videos/cli.mjs toolchain-check --enforce-pin
npm run build
export TV_VIDEO_REQUIRE_BUILT_APP=1

cli() { node tools/setup-videos/cli.mjs "$@"; }

if [ "$mode" = check ]; then
  (cd tools/setup-videos && npm run typecheck && npm run lint && npm test)
  ids=$(cli list | awk '/\(fixture\)/ { print $1 }')
  for id in $ids; do
    echo "== Capture and verify $id"
    cap=/tmp/check/capture/$id pub=/tmp/check/publish/$id ev=/tmp/check/evidence/$id
    cli record "$id" --out "$cap"
    cli edit "$id" --manifest "$cap/capture-manifest.json" --out "$pub" --aspect 16:9
    aspects="16:9"
    # Only scenarios whose spec enables a vertical cut get the 9:16 export.
    if node --input-type=module -e "const { findScenarioEntry } = await import('./tools/setup-videos/scenarios/registry.mjs'); process.exit(findScenarioEntry(process.argv[1])?.spec.verticalCut?.enabled ? 0 : 1)" "$id"; then
      cli cut-vertical "$id" --manifest "$cap/capture-manifest.json" --out "$pub"
      aspects="16:9 9:16"
    fi
    for aspect in $aspects; do
      r="$ev/${aspect/:/x}"
      cli verify "$id" --dir "$pub" --manifest "$cap/capture-manifest.json" --aspect "$aspect" \
        --desktop-still "$r/desktop-embed.png" --mobile-still "$r/mobile-embed.png" \
        --desktop-cues-dir "$r/desktop-cues" --mobile-cues-dir "$r/mobile-cues"
    done
  done
  cli parity-fv01
  echo "All setup video checks passed."
  exit 0
fi

[ "$#" -gt 0 ] || { echo "Name at least one scenario, for example FV-04." >&2; exit 2; }

azure_cleanup() {
  az account show --output none 2>/dev/null || return 0
  for rg in $(az group list --tag tenuvault-recording-run --query "[].name" --output tsv); do
    echo "Deleting leftover recording resource group $rg"
    az group delete --name "$rg" --yes --no-wait || echo "Could not delete resource group $rg" >&2
  done
  for user in $(az ad user list --filter "startswith(userPrincipalName,'tv-video-user-')" --query "[].id" --output tsv); do
    echo "Deleting leftover temporary recorder user $user"
    az ad user delete --id "$user" || echo "Could not delete user $user" >&2
  done
}

failed=()
for id in "$@"; do
  [[ "$id" =~ ^FV-[0-9]{2}$ ]] || { echo "Invalid scenario ID: $id" >&2; exit 2; }
  line=$(cli list | awk -v id="$id" '$1 == id')
  [ -n "$line" ] || { echo "$id is not a registered scenario" >&2; exit 2; }
  docs_surface=$(awk '{ print $NF }' <<< "$line")
  scenario_mode=$(awk '{ for (i = 1; i <= NF; i++) if ($i ~ /^\(.*\)$/) print $i }' <<< "$line")
  live=false
  if [ "$id" = FV-01 ] && [ "$scenario_mode" = "(hybrid)" ]; then
    for name in AZURE_RECORDER_CLIENT_ID AZURE_RECORDER_CLIENT_SECRET AZURE_RECORDER_TENANT_ID AZURE_RECORDER_SUBSCRIPTION_ID; do
      [ -n "${!name:-}" ] || { echo "FV-01 needs $name. local.mjs reads it from the macOS keychain." >&2; exit 2; }
    done
    live=true
  elif [ "$scenario_mode" = "(live)" ]; then
    # Live desktop scenarios sign the built app in to the lab tenant (lib/live-electron-host.mjs).
    for name in AZURE_RECORDER_CLIENT_ID AZURE_RECORDER_CLIENT_SECRET AZURE_RECORDER_TENANT_ID TV_VIDEO_ADMIN_UPN TV_VIDEO_ADMIN_PASSWORD; do
      [ -n "${!name:-}" ] || { echo "$id needs $name. local.mjs reads it from the macOS keychain." >&2; exit 2; }
    done
  elif [ "$scenario_mode" != "(fixture)" ]; then
    echo "$id records a live service and has no engine runner." >&2; exit 2
  fi

  echo "== Record $id"
  cap=/tmp/video/$id/capture pub=/output/$id/walkthrough ev=/output/$id/review
  rm -rf "/output/$id"
  # A subshell tested with || ignores set -e, so collect its status instead.
  set +e
  (
    set -e
    if $live; then
      az login --service-principal --username "$AZURE_RECORDER_CLIENT_ID" --password "$AZURE_RECORDER_CLIENT_SECRET" \
        --tenant "$AZURE_RECORDER_TENANT_ID" --output none
      az account set --subscription "$AZURE_RECORDER_SUBSCRIPTION_ID"
      export AZURE_DEV_TENANT_ID=$AZURE_RECORDER_TENANT_ID
      trap 'azure_cleanup; az logout || true' EXIT
    fi
    cli record "$id" --out "$cap"
    cli edit "$id" --manifest "$cap/capture-manifest.json" --out "$pub" --aspect 16:9
    cli verify "$id" --dir "$pub" --manifest "$cap/capture-manifest.json" --aspect 16:9 \
      --desktop-still "$ev/desktop-embed.png" --mobile-still "$ev/mobile-embed.png" \
      --desktop-cues-dir "$ev/desktop-cues" --mobile-cues-dir "$ev/mobile-cues"
    node tools/setup-videos/publish.mjs describe "$pub" "$id" "$docs_surface"
  )
  status=$?
  set -e
  [ "$status" -eq 0 ] || { echo "$id failed." >&2; failed+=("$id"); continue; }
  echo "$id recorded and verified: /output/$id/walkthrough"
done

[ "${#failed[@]}" -eq 0 ] || { echo "Failed: ${failed[*]}" >&2; exit 1; }
