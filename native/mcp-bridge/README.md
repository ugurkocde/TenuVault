# TenuVault MCP stdio bridge

`tenuvault-mcp` is a zero-dependency Go binary that bridges MCP over
stdio (newline-delimited JSON-RPC) to the Streamable HTTP server running
inside TenuVault (`src/main/mcp/`). It exists so stdio-only clients such
as Claude Desktop work without Node.js, without tokens in client
configs, and without weakening Electron's `RunAsNode` fuse.

## Behavior

- Locates `<userData>/mcp-runtime.json` for `--channel stable` (default)
  or `--channel lab` under the OS app-data folder (`TenuVault` /
  `TenuVault Lab`), verifies `instanceId` against `GET /mcp/health`,
  and only ever sends the bearer token to the loopback endpoint.
- Forwards `POST /mcp` JSON and SSE responses, the optional `GET /mcp`
  notification stream, `Mcp-Session-Id`, progress notifications, and
  `notifications/cancelled` (aborting the in-flight HTTP request too).
- When TenuVault restarts (connection refused or an unknown-session
  `404`), it replays the cached `initialize` +
  `notifications/initialized` handshake against the new instance and
  retries only safe reads. A `tools/call` for anything other than the
  known read tools is never retried.
- When TenuVault is closed it answers `initialize` with a clear error.
  With `{"autoLaunch": true}` in `<userData>/mcp-bridge-prefs.json` it
  starts TenuVault with `--hidden` and waits up to 10 seconds for a
  verified runtime file. The packaged bridge launches its own app.
  The copy inside a Claude Desktop extension checks Applications on
  macOS and the standard user and Program Files locations on Windows.
  It never fabricates handshake or `tools/list` responses.

## Flags

- `--channel stable|lab` (default `stable`)
- `--runtime-file <path>` (tests)
- `--self-test` — `initialize`, then `tools/call list_tenants`, print
  only the latency, close the session and exit 0/1

## Build and test

```sh
go vet ./...
go test ./...
node ../../scripts/build-mcp-bridge.mjs   # writes resources/mcp/
```
