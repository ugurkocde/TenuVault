package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// bridgeKnownReadTools lists the read-only tools (PR 1 plus the PR 3
// preview/status reads). A tools/call for anything else is treated as
// a write and is never retried silently after TenuVault restarts.
var bridgeKnownReadTools = map[string]bool{
	"list_tenants":                true,
	"list_backups":                true,
	"get_backup_health":           true,
	"get_backup_coverage":         true,
	"get_backup_schedule":         true,
	"get_storage_health":          true,
	"get_connection_health":       true,
	"get_backup_details":          true,
	"get_policy_snapshot":         true,
	"search_policies":             true,
	"diff_backups":                true,
	"what_changed_since_previous": true,
	"compare_backup_with_live":    true,
	"get_audit_log":               true,
	"preview_restore":             true,
	"get_action_status":           true,
}

var errBridgeSessionGone = errors.New("mcp session is gone")

var errBridgeTransportLost = errors.New("mcp transport was lost")

var errBridgeAuthFailed = errors.New("mcp authentication failed")

type bridgeOptions struct {
	BridgeChannel       string
	BridgeRuntimeFile   string
	BridgeLaunchApp     func() error
	BridgeAutoLaunchMax time.Duration
}

type bridgeRPCMessage struct {
	RawBytes []byte
	ID       json.RawMessage
	HasID    bool
	Method   string
	Params   json.RawMessage
}

func bridgeParseRPCMessage(rawLine []byte) (bridgeRPCMessage, error) {
	var envelope map[string]json.RawMessage
	if err := json.Unmarshal(rawLine, &envelope); err != nil {
		return bridgeRPCMessage{}, err
	}
	parsed := bridgeRPCMessage{RawBytes: append([]byte(nil), rawLine...)}
	if rawID, present := envelope["id"]; present {
		parsed.ID = rawID
		parsed.HasID = true
	}
	if rawMethod, present := envelope["method"]; present {
		_ = json.Unmarshal(rawMethod, &parsed.Method)
	}
	if rawParams, present := envelope["params"]; present {
		parsed.Params = rawParams
	}
	return parsed, nil
}

func (parsed bridgeRPCMessage) isRequest() bool      { return parsed.Method != "" && parsed.HasID }
func (parsed bridgeRPCMessage) isNotification() bool { return parsed.Method != "" && !parsed.HasID }
func (parsed bridgeRPCMessage) idKey() string        { return string(parsed.ID) }

func (parsed bridgeRPCMessage) toolCallName() string {
	if parsed.Method != "tools/call" || len(parsed.Params) == 0 {
		return ""
	}
	var toolCallParams struct {
		Name string `json:"name"`
	}
	if json.Unmarshal(parsed.Params, &toolCallParams) != nil {
		return ""
	}
	return toolCallParams.Name
}

func (parsed bridgeRPCMessage) cancelledRequestKey() string {
	if parsed.Method != "notifications/cancelled" || len(parsed.Params) == 0 {
		return ""
	}
	var cancelledParams struct {
		RequestID json.RawMessage `json:"requestId"`
	}
	if json.Unmarshal(parsed.Params, &cancelledParams) != nil {
		return ""
	}
	return string(cancelledParams.RequestID)
}

// bridgeIsRetryable decides whether a request may be sent again against
// a fresh TenuVault instance. Client responses to server requests are
// never replayed because the server request died with the old session.
// Any future mutating method or write tool (PR 3 adds request_restore
// and start_backup) must stay non-retryable, and new read tools must be
// added to the bridgeKnownReadTools allowlist above.
func bridgeIsRetryable(parsed bridgeRPCMessage) bool {
	if parsed.Method == "" {
		return false
	}
	if parsed.Method == "tools/call" {
		return bridgeKnownReadTools[parsed.toolCallName()]
	}
	return parsed.Method == "tools/list" || parsed.Method == "ping"
}

type bridgeStdoutWriter struct {
	writerMutex sync.Mutex
	destination io.Writer
}

func (stdoutWriter *bridgeStdoutWriter) writeLine(payload []byte) {
	trimmedPayload := bytes.TrimRight(payload, "\r\n")
	if len(trimmedPayload) == 0 {
		return
	}
	stdoutWriter.writerMutex.Lock()
	defer stdoutWriter.writerMutex.Unlock()
	_, _ = stdoutWriter.destination.Write(trimmedPayload)
	_, _ = stdoutWriter.destination.Write([]byte("\n"))
	if flusher, canFlush := stdoutWriter.destination.(interface{ Flush() error }); canFlush {
		_ = flusher.Flush()
	}
}

func (stdoutWriter *bridgeStdoutWriter) writeRPCError(rawID json.RawMessage, errorMessage string) {
	idPayload := rawID
	if len(idPayload) == 0 {
		idPayload = json.RawMessage("null")
	}
	errorPayload, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      json.RawMessage(idPayload),
		"error":   map[string]any{"code": -32000, "message": errorMessage},
	})
	stdoutWriter.writeLine(errorPayload)
}

type stdioBridge struct {
	bridgeOpts       bridgeOptions
	bridgeStdout     *bridgeStdoutWriter
	bridgeLogger     *log.Logger
	bridgeHTTPClient *http.Client

	bridgeStateMutex     sync.Mutex
	bridgeRuntime        *runtimeFile
	bridgeSessionID      string
	bridgeProtocol       string
	bridgeInitializeRaw  []byte
	bridgeInitialized    bool // The stdio client completed its own handshake.
	bridgeNeedsReconnect bool
	bridgeStreamCancel   context.CancelFunc
	bridgeLastEventID    string
	bridgeGeneration     int
	bridgeRootContext    context.Context

	bridgeReconnectMutex  sync.Mutex
	bridgeNeedsNewRuntime bool // Protected by bridgeReconnectMutex across reconnect attempts.

	bridgeInflightMutex sync.Mutex
	bridgeInflight      map[string]context.CancelFunc
	bridgeWorkers       sync.WaitGroup
}

func newStdioBridge(bridgeOpts bridgeOptions, stdoutDestination io.Writer, stderrDestination io.Writer) *stdioBridge {
	if bridgeOpts.BridgeLaunchApp == nil {
		bridgeOpts.BridgeLaunchApp = func() error { return bridgeLaunchTenuVaultHidden(bridgeOpts.BridgeChannel) }
	}
	if bridgeOpts.BridgeAutoLaunchMax <= 0 {
		bridgeOpts.BridgeAutoLaunchMax = 10 * time.Second
	}
	bridgeTransport := &http.Transport{
		Proxy:               nil,
		DialContext:         (&net.Dialer{Timeout: 2 * time.Second}).DialContext,
		TLSHandshakeTimeout: 2 * time.Second,
	}
	return &stdioBridge{
		bridgeOpts:   bridgeOpts,
		bridgeStdout: &bridgeStdoutWriter{destination: stdoutDestination},
		bridgeLogger: log.New(stderrDestination, "tenuvault-mcp: ", 0),
		bridgeHTTPClient: &http.Client{Transport: bridgeTransport, CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}},
		bridgeInflight: map[string]context.CancelFunc{},
	}
}

func (activeBridge *stdioBridge) currentRuntime() *runtimeFile {
	activeBridge.bridgeStateMutex.Lock()
	defer activeBridge.bridgeStateMutex.Unlock()
	return activeBridge.bridgeRuntime
}

func (activeBridge *stdioBridge) currentSessionID() string {
	activeBridge.bridgeStateMutex.Lock()
	defer activeBridge.bridgeStateMutex.Unlock()
	return activeBridge.bridgeSessionID
}

func (activeBridge *stdioBridge) isInitialized() bool {
	activeBridge.bridgeStateMutex.Lock()
	defer activeBridge.bridgeStateMutex.Unlock()
	return activeBridge.bridgeInitialized
}

func (activeBridge *stdioBridge) rememberSession(sessionID string, protocolVersion string) {
	activeBridge.bridgeStateMutex.Lock()
	defer activeBridge.bridgeStateMutex.Unlock()
	if sessionID != "" {
		activeBridge.bridgeSessionID = sessionID
	}
	if protocolVersion != "" {
		activeBridge.bridgeProtocol = protocolVersion
	}
}

func (activeBridge *stdioBridge) clearSessionLocked() {
	if activeBridge.bridgeStreamCancel != nil {
		activeBridge.bridgeStreamCancel()
		activeBridge.bridgeStreamCancel = nil
	}
	activeBridge.bridgeSessionID = ""
	activeBridge.bridgeProtocol = ""
	activeBridge.bridgeNeedsReconnect = true
	activeBridge.bridgeLastEventID = ""
}

// ensureBridgeRuntime loads and health-verifies the runtime file. With
// the opt-in preference set it launches TenuVault hidden and waits for
// a verified runtime file instead of failing straight away.
func (activeBridge *stdioBridge) ensureBridgeRuntime(ctx context.Context) error {
	if verifiedRuntime, loadErr := bridgeLoadRuntimeFile(activeBridge.bridgeOpts.BridgeRuntimeFile, activeBridge.bridgeOpts.BridgeChannel); loadErr == nil {
		if bridgeVerifyRuntimeHealth(ctx, activeBridge.bridgeHTTPClient, verifiedRuntime) == nil {
			activeBridge.bridgeStateMutex.Lock()
			activeBridge.bridgeRuntime = verifiedRuntime
			activeBridge.bridgeStateMutex.Unlock()
			return nil
		}
	}
	if !bridgeReadPrefs(activeBridge.bridgeOpts.BridgeRuntimeFile).AutoLaunch {
		return errTenuVaultNotRunning
	}
	if launchErr := activeBridge.bridgeOpts.BridgeLaunchApp(); launchErr != nil {
		activeBridge.bridgeLogger.Printf("auto-launch failed: %v", launchErr)
		return errTenuVaultNotRunning
	}
	waitDeadline := time.Now().Add(activeBridge.bridgeOpts.BridgeAutoLaunchMax)
	for time.Now().Before(waitDeadline) {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(200 * time.Millisecond):
		}
		verifiedRuntime, loadErr := bridgeLoadRuntimeFile(activeBridge.bridgeOpts.BridgeRuntimeFile, activeBridge.bridgeOpts.BridgeChannel)
		if loadErr != nil {
			continue
		}
		if bridgeVerifyRuntimeHealth(ctx, activeBridge.bridgeHTTPClient, verifiedRuntime) == nil {
			activeBridge.bridgeStateMutex.Lock()
			activeBridge.bridgeRuntime = verifiedRuntime
			activeBridge.bridgeStateMutex.Unlock()
			return nil
		}
	}
	return errTenuVaultNotRunning
}

func (activeBridge *stdioBridge) currentGeneration() int {
	activeBridge.bridgeStateMutex.Lock()
	defer activeBridge.bridgeStateMutex.Unlock()
	return activeBridge.bridgeGeneration
}

func (activeBridge *stdioBridge) bridgeNewRequestHeaders(includeSession bool) http.Header {
	activeBridge.bridgeStateMutex.Lock()
	sessionID := activeBridge.bridgeSessionID
	protocolVersion := activeBridge.bridgeProtocol
	runtimeToken := ""
	if activeBridge.bridgeRuntime != nil {
		runtimeToken = activeBridge.bridgeRuntime.Token
	}
	activeBridge.bridgeStateMutex.Unlock()
	requestHeaders := http.Header{}
	requestHeaders.Set("Authorization", "Bearer "+runtimeToken)
	if includeSession && sessionID != "" {
		requestHeaders.Set("Mcp-Session-Id", sessionID)
	}
	if protocolVersion != "" {
		requestHeaders.Set("MCP-Protocol-Version", protocolVersion)
	}
	return requestHeaders
}

// bridgeCaptureInitializeResult remembers the negotiated protocol
// version from an initialize result without altering the payload.
func (activeBridge *stdioBridge) bridgeCaptureInitializeResult(payload []byte) {
	var initializeResult struct {
		Result struct {
			ProtocolVersion string `json:"protocolVersion"`
		} `json:"result"`
	}
	if json.Unmarshal(payload, &initializeResult) == nil && initializeResult.Result.ProtocolVersion != "" {
		activeBridge.rememberSession("", initializeResult.Result.ProtocolVersion)
	}
}

// bridgePayloadIsResponseFor reports whether payload is the JSON-RPC
// response (result or error, never a server request) for requestIDKey.
func bridgePayloadIsResponseFor(payload []byte, requestIDKey string) bool {
	if requestIDKey == "" {
		return false
	}
	var envelope map[string]json.RawMessage
	if json.Unmarshal(payload, &envelope) != nil {
		return false
	}
	if _, isRequest := envelope["method"]; isRequest {
		return false
	}
	rawID, hasID := envelope["id"]
	if !hasID || string(rawID) != requestIDKey {
		return false
	}
	_, hasResult := envelope["result"]
	_, hasError := envelope["error"]
	return hasResult || hasError
}

func (activeBridge *stdioBridge) currentRuntimeIdentity() (string, string) {
	activeBridge.bridgeStateMutex.Lock()
	defer activeBridge.bridgeStateMutex.Unlock()
	if activeBridge.bridgeRuntime == nil {
		return "", ""
	}
	return activeBridge.bridgeRuntime.Token, activeBridge.bridgeRuntime.InstanceID
}

// bridgeRuntimeFileChanged re-reads mcp-runtime.json without any
// network call and reports whether it now names a different token or
// instance than the given identity. A 401 only reconnects when this
// is true, so a still-wrong token cannot loop through handshake
// replays and keep tripping the server's failed-auth limiter.
func (activeBridge *stdioBridge) bridgeRuntimeFileChanged(oldToken string, oldInstanceID string) bool {
	candidate, err := bridgeLoadRuntimeFile(activeBridge.bridgeOpts.BridgeRuntimeFile, activeBridge.bridgeOpts.BridgeChannel)
	if err != nil {
		return false
	}
	return candidate.Token != oldToken || candidate.InstanceID != oldInstanceID
}

// bridgePostMessage forwards one stdio message to POST /mcp and streams
// every response message back. With deliverToStdout off the payloads are
// only inspected for session state (handshake replay after a restart).
func (activeBridge *stdioBridge) bridgePostMessage(ctx context.Context, parsed bridgeRPCMessage, deliverToStdout bool) error {
	verifiedRuntime := activeBridge.currentRuntime()
	if verifiedRuntime == nil {
		return errTenuVaultNotRunning
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, verifiedRuntime.Endpoint, bytes.NewReader(parsed.RawBytes))
	if err != nil {
		return err
	}
	includeSession := parsed.Method != "initialize"
	sentSession := includeSession && activeBridge.currentSessionID() != ""
	request.Header = activeBridge.bridgeNewRequestHeaders(includeSession)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Accept", "application/json, text/event-stream")
	response, err := activeBridge.bridgeHTTPClient.Do(request)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("%w: %v", errBridgeTransportLost, err)
	}
	defer func() { _ = response.Body.Close() }()
	if responseSessionID := response.Header.Get("Mcp-Session-Id"); responseSessionID != "" {
		activeBridge.rememberSession(responseSessionID, "")
	}
	deliverPayload := func(payload []byte) {
		activeBridge.bridgeCaptureInitializeResult(payload)
		if deliverToStdout {
			activeBridge.bridgeStdout.writeLine(payload)
		}
	}
	switch {
	case response.StatusCode == http.StatusAccepted || response.StatusCode == http.StatusNoContent:
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 64*1024))
		return nil
	case response.StatusCode == http.StatusNotFound && sentSession:
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 64*1024))
		return errBridgeSessionGone
	case response.StatusCode == http.StatusUnauthorized:
		// The server checks the bearer token before the session, so a
		// restarted TenuVault on the reused fixed port answers 401 with
		// an id:null body, never ECONNREFUSED or a session 404. Never
		// forward that body: the reconnect path re-reads the runtime
		// file and only replays the handshake when it changed.
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 64*1024))
		return errBridgeAuthFailed
	case response.StatusCode >= 300:
		// Every other HTTP error body also carries id:null. Answer a
		// request under its own id instead of forwarding that body,
		// which would leave the client waiting forever.
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 64*1024))
		if !deliverToStdout {
			return fmt.Errorf("tenuvault mcp server returned HTTP %d", response.StatusCode)
		}
		if parsed.isRequest() {
			activeBridge.bridgeStdout.writeRPCError(parsed.ID, fmt.Sprintf("TenuVault MCP server returned HTTP %d.", response.StatusCode))
			return nil
		}
		if parsed.isNotification() {
			activeBridge.bridgeLogger.Printf("dropped notification %s: TenuVault MCP server returned HTTP %d.", parsed.Method, response.StatusCode)
		} else {
			activeBridge.bridgeLogger.Printf("dropped message: TenuVault MCP server returned HTTP %d.", response.StatusCode)
		}
		return nil
	case strings.Contains(response.Header.Get("Content-Type"), "text/event-stream"):
		requestIDKey := parsed.idKey()
		sawRequestResponse := false
		streamErr := bridgeReadSSEEvents(response.Body, func(serverEvent bridgeSSEEvent) {
			if serverEvent.ID != "" {
				activeBridge.bridgeStateMutex.Lock()
				activeBridge.bridgeLastEventID = serverEvent.ID
				activeBridge.bridgeStateMutex.Unlock()
			}
			if parsed.isRequest() && bridgePayloadIsResponseFor([]byte(serverEvent.Data), requestIDKey) {
				sawRequestResponse = true
			}
			deliverPayload([]byte(serverEvent.Data))
		})
		if streamErr != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if parsed.isRequest() && sawRequestResponse {
				return nil
			}
			return fmt.Errorf("%w: %v", errBridgeTransportLost, streamErr)
		}
		if parsed.isRequest() && !sawRequestResponse {
			return fmt.Errorf("%w: stream ended without a response", errBridgeTransportLost)
		}
		return nil
	default:
		responseBody, readErr := io.ReadAll(io.LimitReader(response.Body, 64*1024*1024))
		if readErr != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return fmt.Errorf("%w: %v", errBridgeTransportLost, readErr)
		}
		if parsed.isRequest() && !bridgePayloadIsResponseFor(responseBody, parsed.idKey()) {
			return fmt.Errorf("%w: missing JSON-RPC response", errBridgeTransportLost)
		}
		if len(bytes.TrimSpace(responseBody)) > 0 {
			deliverPayload(responseBody)
		}
		return nil
	}
}

// bridgeStartNotificationStream opens the optional GET /mcp stream for
// server-to-client notifications and forwards each message to stdout.
func (activeBridge *stdioBridge) bridgeStartNotificationStream() {
	rootContext := activeBridge.bridgeRootContext
	if rootContext == nil {
		rootContext = context.Background()
	}
	streamContext, cancelStream := context.WithCancel(rootContext)
	activeBridge.bridgeStateMutex.Lock()
	if activeBridge.bridgeStreamCancel != nil {
		activeBridge.bridgeStreamCancel()
	}
	activeBridge.bridgeStreamCancel = cancelStream
	verifiedRuntime := activeBridge.bridgeRuntime
	activeBridge.bridgeStateMutex.Unlock()
	if verifiedRuntime == nil {
		cancelStream()
		return
	}
	go func() {
		request, err := http.NewRequestWithContext(streamContext, http.MethodGet, verifiedRuntime.Endpoint, nil)
		if err != nil {
			return
		}
		request.Header = activeBridge.bridgeNewRequestHeaders(true)
		request.Header.Set("Accept", "text/event-stream")
		activeBridge.bridgeStateMutex.Lock()
		lastEventID := activeBridge.bridgeLastEventID
		activeBridge.bridgeStateMutex.Unlock()
		if lastEventID != "" {
			request.Header.Set("Last-Event-Id", lastEventID)
		}
		response, err := activeBridge.bridgeHTTPClient.Do(request)
		if err != nil {
			return
		}
		defer func() { _ = response.Body.Close() }()
		if response.StatusCode != http.StatusOK || !strings.Contains(response.Header.Get("Content-Type"), "text/event-stream") {
			_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 64*1024))
			return
		}
		_ = bridgeReadSSEEvents(response.Body, func(serverEvent bridgeSSEEvent) {
			if serverEvent.ID != "" {
				activeBridge.bridgeStateMutex.Lock()
				activeBridge.bridgeLastEventID = serverEvent.ID
				activeBridge.bridgeStateMutex.Unlock()
			}
			activeBridge.bridgeCaptureInitializeResult([]byte(serverEvent.Data))
			activeBridge.bridgeStdout.writeLine([]byte(serverEvent.Data))
		})
	}()
}

// bridgeReconnectIfStale rebuilds the session once per TenuVault
// restart: fresh runtime file, replayed initialize handshake, then the
// initialized notification. The replayed initialize result is never
// shown to the client, which already holds its original one. After a
// 401 it only runs when the runtime file names a new token or
// instance, so a still-wrong token cannot loop.
func (activeBridge *stdioBridge) bridgeReconnectIfStale(ctx context.Context, generationAtStart int, requireRuntimeChange bool) error {
	activeBridge.bridgeReconnectMutex.Lock()
	defer activeBridge.bridgeReconnectMutex.Unlock()
	if activeBridge.currentGeneration() != generationAtStart {
		return nil
	}
	oldToken, oldInstanceID := activeBridge.currentRuntimeIdentity()
	activeBridge.bridgeStateMutex.Lock()
	initializeRaw := append([]byte(nil), activeBridge.bridgeInitializeRaw...)
	activeBridge.bridgeStateMutex.Unlock()
	if len(initializeRaw) == 0 {
		return errTenuVaultNotRunning
	}
	if (requireRuntimeChange || activeBridge.bridgeNeedsNewRuntime) && !activeBridge.bridgeRuntimeFileChanged(oldToken, oldInstanceID) {
		activeBridge.bridgeStateMutex.Lock()
		activeBridge.clearSessionLocked()
		activeBridge.bridgeNeedsNewRuntime = true
		activeBridge.bridgeStateMutex.Unlock()
		return errTenuVaultNotRunning
	}
	activeBridge.bridgeNeedsNewRuntime = false
	activeBridge.bridgeStateMutex.Lock()
	activeBridge.clearSessionLocked()
	activeBridge.bridgeStateMutex.Unlock()
	if err := activeBridge.ensureBridgeRuntime(ctx); err != nil {
		return err
	}
	initializeMessage, err := bridgeParseRPCMessage(initializeRaw)
	if err != nil {
		return errTenuVaultNotRunning
	}
	if err := activeBridge.bridgePostMessage(ctx, initializeMessage, false); err != nil {
		return errTenuVaultNotRunning
	}
	initializedMessage, _ := bridgeParseRPCMessage([]byte(`{"jsonrpc":"2.0","method":"notifications/initialized"}`))
	if err := activeBridge.bridgePostMessage(ctx, initializedMessage, false); err != nil {
		return errTenuVaultNotRunning
	}
	activeBridge.bridgeStateMutex.Lock()
	activeBridge.bridgeNeedsReconnect = false
	activeBridge.bridgeGeneration++
	activeBridge.bridgeStateMutex.Unlock()
	activeBridge.bridgeStartNotificationStream()
	return nil
}

func bridgeIsReconnectTrigger(err error) bool {
	return errors.Is(err, errBridgeSessionGone) || errors.Is(err, errBridgeTransportLost) || errors.Is(err, errBridgeAuthFailed)
}

func (activeBridge *stdioBridge) bridgeRegisterInflight(requestKey string, cancelRequest context.CancelFunc) {
	if requestKey == "" {
		return
	}
	activeBridge.bridgeInflightMutex.Lock()
	activeBridge.bridgeInflight[requestKey] = cancelRequest
	activeBridge.bridgeInflightMutex.Unlock()
}

func (activeBridge *stdioBridge) bridgeUnregisterInflight(requestKey string) {
	if requestKey == "" {
		return
	}
	activeBridge.bridgeInflightMutex.Lock()
	delete(activeBridge.bridgeInflight, requestKey)
	activeBridge.bridgeInflightMutex.Unlock()
}

func (activeBridge *stdioBridge) bridgeCancelInflight(requestKey string) {
	if requestKey == "" {
		return
	}
	activeBridge.bridgeInflightMutex.Lock()
	cancelRequest := activeBridge.bridgeInflight[requestKey]
	activeBridge.bridgeInflightMutex.Unlock()
	if cancelRequest != nil {
		cancelRequest()
	}
}

// bridgeDispatchMessage forwards one post-handshake message in its own
// goroutine so a long tools/call never blocks progress or cancellation
// notifications travelling the other way.
func (activeBridge *stdioBridge) bridgeDispatchMessage(parsed bridgeRPCMessage) {
	activeBridge.bridgeWorkers.Add(1)
	go func() {
		defer activeBridge.bridgeWorkers.Done()
		rootContext := activeBridge.bridgeRootContext
		if rootContext == nil {
			rootContext = context.Background()
		}
		requestContext, cancelRequest := context.WithCancel(rootContext)
		defer cancelRequest()
		if parsed.isRequest() {
			activeBridge.bridgeRegisterInflight(parsed.idKey(), cancelRequest)
			defer activeBridge.bridgeUnregisterInflight(parsed.idKey())
		}
		activeBridge.bridgeStateMutex.Lock()
		generationAtStart, reconnect := activeBridge.bridgeGeneration, activeBridge.bridgeNeedsReconnect
		activeBridge.bridgeStateMutex.Unlock()
		// A prior request failed while the app was offline. Rebuild before
		// sending this new request. Never replay a previously attempted write.
		if reconnect {
			if err := activeBridge.bridgeReconnectIfStale(rootContext, generationAtStart, false); err != nil {
				if parsed.isRequest() {
					activeBridge.bridgeStdout.writeRPCError(parsed.ID, bridgeNotRunningMessage)
				}
				return
			}
			generationAtStart = activeBridge.currentGeneration()
		}
		postErr := activeBridge.bridgePostMessage(requestContext, parsed, true)
		if postErr == nil || errors.Is(postErr, context.Canceled) {
			return
		}
		if !bridgeIsReconnectTrigger(postErr) {
			if parsed.isRequest() {
				activeBridge.bridgeStdout.writeRPCError(parsed.ID, "The local MCP request failed. Check TenuVault and reconnect.")
			}
			return
		}
		if reconnectErr := activeBridge.bridgeReconnectIfStale(rootContext, generationAtStart, errors.Is(postErr, errBridgeAuthFailed)); reconnectErr != nil {
			if parsed.isRequest() {
				activeBridge.bridgeStdout.writeRPCError(parsed.ID, bridgeNotRunningMessage)
			}
			return
		}
		if parsed.isNotification() {
			return
		}
		if !bridgeIsRetryable(parsed) {
			activeBridge.bridgeStdout.writeRPCError(parsed.ID, "TenuVault restarted during this request, so it was not retried. Check the activity and audit log before trying again.")
			return
		}
		if retryErr := activeBridge.bridgePostMessage(requestContext, parsed, true); retryErr != nil && parsed.isRequest() && !errors.Is(retryErr, context.Canceled) {
			activeBridge.bridgeStdout.writeRPCError(parsed.ID, bridgeNotRunningMessage)
		}
	}()
}

// bridgeHandleInitialize never fabricates a handshake: without a
// verified TenuVault instance the client gets the not-running error.
func (activeBridge *stdioBridge) bridgeHandleInitialize(ctx context.Context, parsed bridgeRPCMessage) {
	activeBridge.bridgeStateMutex.Lock()
	activeBridge.bridgeInitializeRaw = append([]byte(nil), parsed.RawBytes...)
	activeBridge.bridgeStateMutex.Unlock()
	if err := activeBridge.ensureBridgeRuntime(ctx); err != nil {
		activeBridge.bridgeStdout.writeRPCError(parsed.ID, bridgeNotRunningMessage)
		return
	}
	runtimeTokenAtStart, runtimeInstanceAtStart := activeBridge.currentRuntimeIdentity()
	postErr := activeBridge.bridgePostMessage(ctx, parsed, true)
	if postErr != nil && bridgeIsReconnectTrigger(postErr) {
		// A 401 here only earns one retry when the runtime file moved
		// on to a new token or instance; otherwise the retry would
		// fail auth again and feed the server's rate limiter.
		if !errors.Is(postErr, errBridgeAuthFailed) || activeBridge.bridgeRuntimeFileChanged(runtimeTokenAtStart, runtimeInstanceAtStart) {
			if retryRuntimeErr := activeBridge.ensureBridgeRuntime(ctx); retryRuntimeErr == nil {
				postErr = activeBridge.bridgePostMessage(ctx, parsed, true)
			}
		}
	}
	if postErr != nil {
		activeBridge.bridgeStdout.writeRPCError(parsed.ID, bridgeNotRunningMessage)
		return
	}
	activeBridge.bridgeStateMutex.Lock()
	activeBridge.bridgeInitialized = true
	activeBridge.bridgeNeedsReconnect = false
	activeBridge.bridgeStateMutex.Unlock()
}

func (activeBridge *stdioBridge) bridgeHandleIncoming(ctx context.Context, parsed bridgeRPCMessage) {
	if parsed.Method == "initialize" && parsed.isRequest() {
		activeBridge.bridgeHandleInitialize(ctx, parsed)
		return
	}
	if !activeBridge.isInitialized() {
		if parsed.isRequest() {
			if activeBridge.currentRuntime() == nil {
				activeBridge.bridgeStdout.writeRPCError(parsed.ID, bridgeNotRunningMessage)
			} else {
				activeBridge.bridgeStdout.writeRPCError(parsed.ID, "The TenuVault MCP session is not initialized. Reconnect the MCP client.")
			}
		}
		return
	}
	if parsed.Method == "notifications/initialized" {
		// Forwarded in line so later requests cannot overtake it, then
		// the server-to-client notification stream can start.
		if postErr := activeBridge.bridgePostMessage(ctx, parsed, true); postErr != nil && bridgeIsReconnectTrigger(postErr) {
			_ = activeBridge.bridgeReconnectIfStale(ctx, activeBridge.currentGeneration(), errors.Is(postErr, errBridgeAuthFailed))
			return
		}
		activeBridge.bridgeStartNotificationStream()
		return
	}
	if parsed.Method == "notifications/cancelled" {
		activeBridge.bridgeCancelInflight(parsed.cancelledRequestKey())
	}
	activeBridge.bridgeDispatchMessage(parsed)
}

// bridgeDeleteSession best-effort closes the HTTP session when the
// stdio client goes away.
func (activeBridge *stdioBridge) bridgeDeleteSession() {
	verifiedRuntime := activeBridge.currentRuntime()
	sessionID := activeBridge.currentSessionID()
	if verifiedRuntime == nil || sessionID == "" {
		return
	}
	deleteContext, cancelDelete := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancelDelete()
	request, err := http.NewRequestWithContext(deleteContext, http.MethodDelete, verifiedRuntime.Endpoint, nil)
	if err != nil {
		return
	}
	request.Header = activeBridge.bridgeNewRequestHeaders(true)
	response, err := activeBridge.bridgeHTTPClient.Do(request)
	if err == nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 64*1024))
		_ = response.Body.Close()
	}
}

func (activeBridge *stdioBridge) bridgeWriteParseError() {
	parseErrorPayload, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      nil,
		"error":   map[string]any{"code": -32700, "message": "Parse error."},
	})
	activeBridge.bridgeStdout.writeLine(parseErrorPayload)
}

// runBridge pumps newline-delimited JSON-RPC from stdin to the local
// Streamable HTTP server until stdin closes.
func (activeBridge *stdioBridge) runBridge(ctx context.Context, stdinSource io.Reader) int {
	activeBridge.bridgeRootContext = ctx
	stdioReader := bufio.NewReaderSize(stdinSource, 64*1024)
	for {
		rawLine, readErr := stdioReader.ReadBytes('\n')
		trimmedLine := bytes.TrimSpace(rawLine)
		if len(trimmedLine) > 0 {
			if parsed, parseErr := bridgeParseRPCMessage(trimmedLine); parseErr != nil {
				activeBridge.bridgeWriteParseError()
			} else {
				activeBridge.bridgeHandleIncoming(ctx, parsed)
			}
		}
		if readErr != nil {
			break
		}
	}
	activeBridge.bridgeWorkers.Wait()
	activeBridge.bridgeStateMutex.Lock()
	if activeBridge.bridgeStreamCancel != nil {
		activeBridge.bridgeStreamCancel()
		activeBridge.bridgeStreamCancel = nil
	}
	activeBridge.bridgeStateMutex.Unlock()
	activeBridge.bridgeDeleteSession()
	return 0
}
