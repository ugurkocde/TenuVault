package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeBridgeMCPServer struct {
	fakeMutex         sync.Mutex
	fakeInstanceID    string
	fakeToken         string
	fakeChannel       string
	fakeSessions      map[string]bool
	fakeNextSession   int
	fakeInitializeCnt int
	fakeInitializedCt int
	fakeCancelledCnt  int
	fakeToolCalls     map[string]int
	fakeToolsListCnt  int
	fakeSSEToolsCall  bool
	fakeHTTPCancelled bool
	fakeLastSession   string
	fakeLastProtocol  string
	fakeHTTPServer    *httptest.Server
}

func newFakeBridgeToken(t *testing.T) string {
	t.Helper()
	tokenBytes := make([]byte, 32)
	if _, err := rand.Read(tokenBytes); err != nil {
		t.Fatal(err)
	}
	return base64.RawURLEncoding.EncodeToString(tokenBytes)
}

func newFakeBridgeMCPServer(t *testing.T, fakeToken string, fakeInstanceID string) *fakeBridgeMCPServer {
	t.Helper()
	fakeServer := &fakeBridgeMCPServer{
		fakeInstanceID: fakeInstanceID,
		fakeToken:      fakeToken,
		fakeChannel:    "stable",
		fakeSessions:   map[string]bool{},
		fakeToolCalls:  map[string]int{},
	}
	fakeMux := http.NewServeMux()
	fakeMux.HandleFunc("/mcp/health", fakeServer.handleFakeHealth)
	fakeMux.HandleFunc("/mcp", fakeServer.handleFakeMCP)
	fakeServer.fakeHTTPServer = httptest.NewServer(fakeMux)
	t.Cleanup(fakeServer.closeFake)
	return fakeServer
}

func (fakeServer *fakeBridgeMCPServer) closeFake() {
	fakeServer.fakeHTTPServer.CloseClientConnections()
	fakeServer.fakeHTTPServer.Close()
}

func (fakeServer *fakeBridgeMCPServer) fakeAuthorized(w http.ResponseWriter, r *http.Request) bool {
	if r.Header.Get("Authorization") != "Bearer "+fakeServer.fakeToken {
		w.WriteHeader(http.StatusUnauthorized)
		return false
	}
	return true
}

func (fakeServer *fakeBridgeMCPServer) handleFakeHealth(w http.ResponseWriter, r *http.Request) {
	if !fakeServer.fakeAuthorized(w, r) {
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = fmt.Fprintf(w, `{"ok":true,"instanceId":%q,"pid":1,"port":0,"channel":%q,"protocolVersion":"2025-03-26"}`, fakeServer.fakeInstanceID, fakeServer.fakeChannel)
}

func (fakeServer *fakeBridgeMCPServer) handleFakeMCP(w http.ResponseWriter, r *http.Request) {
	if !fakeServer.fakeAuthorized(w, r) {
		return
	}
	switch r.Method {
	case http.MethodGet:
		fakeServer.handleFakeStream(w, r)
	case http.MethodDelete:
		fakeServer.fakeMutex.Lock()
		delete(fakeServer.fakeSessions, r.Header.Get("Mcp-Session-Id"))
		fakeServer.fakeMutex.Unlock()
		w.WriteHeader(http.StatusOK)
	case http.MethodPost:
		fakeServer.handleFakePost(w, r)
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func (fakeServer *fakeBridgeMCPServer) handleFakeStream(w http.ResponseWriter, r *http.Request) {
	flusher, canFlush := w.(http.Flusher)
	if !canFlush {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.WriteHeader(http.StatusOK)
	_, _ = fmt.Fprint(w, "id: evt-1\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\"}\n\n")
	flusher.Flush()
	<-r.Context().Done()
}

func (fakeServer *fakeBridgeMCPServer) handleFakePost(w http.ResponseWriter, r *http.Request) {
	requestBody, _ := io.ReadAll(r.Body)
	var rpcRequest struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Params struct {
			Name      string `json:"name"`
			Arguments struct {
				Slow bool `json:"slow"`
			} `json:"arguments"`
		} `json:"params"`
	}
	_ = json.Unmarshal(requestBody, &rpcRequest)
	writeFakeResult := func(result string) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":%s}`, string(rpcRequest.ID), result)
	}
	if rpcRequest.Method == "initialize" {
		fakeServer.fakeMutex.Lock()
		fakeServer.fakeInitializeCnt++
		fakeServer.fakeNextSession++
		sessionID := fmt.Sprintf("sess-%d", fakeServer.fakeNextSession)
		fakeServer.fakeSessions[sessionID] = true
		fakeServer.fakeMutex.Unlock()
		w.Header().Set("Mcp-Session-Id", sessionID)
		writeFakeResult(`{"protocolVersion":"2025-03-26","capabilities":{"tools":{"listChanged":true}},"serverInfo":{"name":"tenuvault","version":"0.7.0"}}`)
		return
	}
	sessionID := r.Header.Get("Mcp-Session-Id")
	fakeServer.fakeMutex.Lock()
	sessionKnown := fakeServer.fakeSessions[sessionID]
	fakeServer.fakeLastSession = sessionID
	fakeServer.fakeLastProtocol = r.Header.Get("MCP-Protocol-Version")
	fakeServer.fakeMutex.Unlock()
	if !sessionKnown {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_, _ = fmt.Fprint(w, `{"jsonrpc":"2.0","error":{"code":-32000,"message":"The MCP session is unavailable."},"id":null}`)
		return
	}
	switch rpcRequest.Method {
	case "notifications/initialized":
		fakeServer.fakeMutex.Lock()
		fakeServer.fakeInitializedCt++
		fakeServer.fakeMutex.Unlock()
		w.WriteHeader(http.StatusAccepted)
	case "notifications/cancelled":
		fakeServer.fakeMutex.Lock()
		fakeServer.fakeCancelledCnt++
		fakeServer.fakeMutex.Unlock()
		w.WriteHeader(http.StatusAccepted)
	case "tools/list":
		fakeServer.fakeMutex.Lock()
		fakeServer.fakeToolsListCnt++
		fakeServer.fakeMutex.Unlock()
		writeFakeResult(`{"tools":[{"name":"list_tenants"}]}`)
	case "tools/call":
		if rpcRequest.Params.Arguments.Slow {
			select {
			case <-r.Context().Done():
				fakeServer.fakeMutex.Lock()
				fakeServer.fakeHTTPCancelled = true
				fakeServer.fakeMutex.Unlock()
				return
			case <-time.After(10 * time.Second):
			}
		}
		fakeServer.fakeMutex.Lock()
		fakeServer.fakeToolCalls[rpcRequest.Params.Name]++
		useSSE := fakeServer.fakeSSEToolsCall
		fakeServer.fakeMutex.Unlock()
		resultPayload := fmt.Sprintf(`{"content":[{"type":"text","text":"ok:%s"}],"structuredContent":{"tool":%q}}`, rpcRequest.Params.Name, rpcRequest.Params.Name)
		if useSSE {
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w, "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"progressToken\":\"tok\",\"progress\":1}}\n\n")
			_, _ = fmt.Fprintf(w, "data: {\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":%s}\n\n", string(rpcRequest.ID), resultPayload)
			return
		}
		writeFakeResult(resultPayload)
	default:
		if len(rpcRequest.ID) == 0 {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		writeFakeResult(`{}`)
	}
}

func (fakeServer *fakeBridgeMCPServer) snapshot() (initializeCount int, initializedCount int, toolCalls map[string]int, toolsListCount int) {
	fakeServer.fakeMutex.Lock()
	defer fakeServer.fakeMutex.Unlock()
	copiedCalls := make(map[string]int, len(fakeServer.fakeToolCalls))
	for toolName, callCount := range fakeServer.fakeToolCalls {
		copiedCalls[toolName] = callCount
	}
	return fakeServer.fakeInitializeCnt, fakeServer.fakeInitializedCt, copiedCalls, fakeServer.fakeToolsListCnt
}

func (fakeServer *fakeBridgeMCPServer) invalidateSessions() {
	fakeServer.fakeMutex.Lock()
	fakeServer.fakeSessions = map[string]bool{}
	fakeServer.fakeMutex.Unlock()
}

func writeFakeRuntimeFile(t *testing.T, runtimePath string, fakeServer *fakeBridgeMCPServer) {
	t.Helper()
	serverURL, err := url.Parse(fakeServer.fakeHTTPServer.URL)
	if err != nil {
		t.Fatal(err)
	}
	serverPort, err := strconv.Atoi(serverURL.Port())
	if err != nil {
		t.Fatal(err)
	}
	runtimeContents, _ := json.Marshal(map[string]any{
		"version": 1, "protocolVersion": "2025-03-26", "instanceId": fakeServer.fakeInstanceID,
		"pid": 4242, "port": serverPort, "endpoint": fakeServer.fakeHTTPServer.URL + "/mcp",
		"token": fakeServer.fakeToken, "startedAt": "2026-01-01T00:00:00Z", "channel": "stable",
	})
	if err := os.WriteFile(runtimePath, runtimeContents, 0o600); err != nil {
		t.Fatal(err)
	}
}

type bridgeSyncBuffer struct {
	bufferMutex sync.Mutex
	buffer      bytes.Buffer
}

func (syncBuffer *bridgeSyncBuffer) Write(payload []byte) (int, error) {
	syncBuffer.bufferMutex.Lock()
	defer syncBuffer.bufferMutex.Unlock()
	return syncBuffer.buffer.Write(payload)
}

func (syncBuffer *bridgeSyncBuffer) String() string {
	syncBuffer.bufferMutex.Lock()
	defer syncBuffer.bufferMutex.Unlock()
	return syncBuffer.buffer.String()
}

func waitForBridgeOutput(t *testing.T, syncBuffer *bridgeSyncBuffer, expectedText string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if strings.Contains(syncBuffer.String(), expectedText) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("bridge output %q never contained %q", syncBuffer.String(), expectedText)
}

const fakeInitializeLine = `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"Test client","version":"1"}}}` + "\n"
const fakeInitializedLine = `{"jsonrpc":"2.0","method":"notifications/initialized"}` + "\n"

func runBridgeToCompletion(t *testing.T, bridgeOpts bridgeOptions, stdinText string) (string, string) {
	t.Helper()
	stdoutBuffer := &bridgeSyncBuffer{}
	stderrBuffer := &bridgeSyncBuffer{}
	activeBridge := newStdioBridge(bridgeOpts, stdoutBuffer, stderrBuffer)
	if exitCode := activeBridge.runBridge(context.Background(), strings.NewReader(stdinText)); exitCode != 0 {
		t.Fatalf("runBridge exit code = %d, stderr %q", exitCode, stderrBuffer.String())
	}
	return stdoutBuffer.String(), stderrBuffer.String()
}

func TestBridgeForwardsHandshakeAndToolCalls(t *testing.T) {
	fakeToken := newFakeBridgeToken(t)
	fakeServer := newFakeBridgeMCPServer(t, fakeToken, "instance-basic")
	runtimePath := filepath.Join(t.TempDir(), "mcp-runtime.json")
	writeFakeRuntimeFile(t, runtimePath, fakeServer)
	stdinText := fakeInitializeLine + fakeInitializedLine +
		`{"jsonrpc":"2.0","id":2,"method":"tools/list"}` + "\n" +
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_tenants","arguments":{}}}` + "\n"
	stdoutText, stderrText := runBridgeToCompletion(t, bridgeOptions{BridgeChannel: "stable", BridgeRuntimeFile: runtimePath}, stdinText)
	for _, expectedText := range []string{`"serverInfo"`, `"tools":[{"name":"list_tenants"}]`, `ok:list_tenants`} {
		if !strings.Contains(stdoutText, expectedText) {
			t.Fatalf("stdout %q missing %q", stdoutText, expectedText)
		}
	}
	initializeCount, initializedCount, toolCalls, _ := fakeServer.snapshot()
	if initializeCount != 1 || initializedCount != 1 || toolCalls["list_tenants"] != 1 {
		t.Fatalf("fake counts initialize=%d initialized=%d calls=%v", initializeCount, initializedCount, toolCalls)
	}
	fakeServer.fakeMutex.Lock()
	lastSession, lastProtocol := fakeServer.fakeLastSession, fakeServer.fakeLastProtocol
	fakeServer.fakeMutex.Unlock()
	if lastSession != "sess-1" || lastProtocol != "2025-03-26" {
		t.Fatalf("session/protocol headers = %q/%q", lastSession, lastProtocol)
	}
	if strings.Contains(stdoutText+stderrText, fakeToken) {
		t.Fatal("bridge leaked the bearer token")
	}
}

func TestBridgeForwardsSSEResponsesAndProgress(t *testing.T) {
	fakeToken := newFakeBridgeToken(t)
	fakeServer := newFakeBridgeMCPServer(t, fakeToken, "instance-sse")
	fakeServer.fakeMutex.Lock()
	fakeServer.fakeSSEToolsCall = true
	fakeServer.fakeMutex.Unlock()
	runtimePath := filepath.Join(t.TempDir(), "mcp-runtime.json")
	writeFakeRuntimeFile(t, runtimePath, fakeServer)
	stdinText := fakeInitializeLine + fakeInitializedLine +
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"list_backups","arguments":{}}}` + "\n"
	stdoutText, _ := runBridgeToCompletion(t, bridgeOptions{BridgeChannel: "stable", BridgeRuntimeFile: runtimePath}, stdinText)
	if !strings.Contains(stdoutText, "notifications/progress") || !strings.Contains(stdoutText, "ok:list_backups") {
		t.Fatalf("SSE stdout = %q", stdoutText)
	}
}

func TestBridgeReportsNotRunningWithoutFabricatingHandshake(t *testing.T) {
	runtimePath := filepath.Join(t.TempDir(), "mcp-runtime.json")
	stdoutText, _ := runBridgeToCompletion(t, bridgeOptions{BridgeChannel: "stable", BridgeRuntimeFile: runtimePath}, fakeInitializeLine)
	if !strings.Contains(stdoutText, "TenuVault is not running") {
		t.Fatalf("stdout = %q", stdoutText)
	}
	if strings.Contains(stdoutText, `"result"`) {
		t.Fatalf("bridge fabricated an initialize result: %q", stdoutText)
	}
}

type interactiveBridge struct {
	stdinWriter *io.PipeWriter
	stdoutBuf   *bridgeSyncBuffer
	stderrBuf   *bridgeSyncBuffer
	done        chan int
}

func startInteractiveBridge(t *testing.T, bridgeOpts bridgeOptions) *interactiveBridge {
	t.Helper()
	stdinReader, stdinWriter := io.Pipe()
	harness := &interactiveBridge{stdinWriter: stdinWriter, stdoutBuf: &bridgeSyncBuffer{}, stderrBuf: &bridgeSyncBuffer{}, done: make(chan int, 1)}
	activeBridge := newStdioBridge(bridgeOpts, harness.stdoutBuf, harness.stderrBuf)
	go func() { harness.done <- activeBridge.runBridge(context.Background(), stdinReader) }()
	t.Cleanup(func() { _ = stdinWriter.Close() })
	return harness
}

func (harness *interactiveBridge) sendLine(t *testing.T, line string) {
	t.Helper()
	if _, err := fmt.Fprint(harness.stdinWriter, line); err != nil {
		t.Fatalf("write stdin: %v (stderr %q)", err, harness.stderrBuf.String())
	}
}

func (harness *interactiveBridge) finish(t *testing.T) {
	t.Helper()
	_ = harness.stdinWriter.Close()
	select {
	case <-harness.done:
	case <-time.After(5 * time.Second):
		t.Fatalf("bridge did not stop; stdout %q stderr %q", harness.stdoutBuf.String(), harness.stderrBuf.String())
	}
}

func (harness *interactiveBridge) handshake(t *testing.T) {
	t.Helper()
	harness.sendLine(t, fakeInitializeLine)
	waitForBridgeOutput(t, harness.stdoutBuf, `"serverInfo"`)
	harness.sendLine(t, fakeInitializedLine)
	// The GET notification stream proves the initialized POST landed.
	waitForBridgeOutput(t, harness.stdoutBuf, "notifications/tools/list_changed")
}

func TestBridgeRetriesReadAfterAppRestart(t *testing.T) {
	fakeToken := newFakeBridgeToken(t)
	firstServer := newFakeBridgeMCPServer(t, fakeToken, "instance-before-restart")
	runtimePath := filepath.Join(t.TempDir(), "mcp-runtime.json")
	writeFakeRuntimeFile(t, runtimePath, firstServer)
	harness := startInteractiveBridge(t, bridgeOptions{BridgeChannel: "stable", BridgeRuntimeFile: runtimePath})
	harness.handshake(t)
	// TenuVault exits and a new instance writes a fresh runtime file.
	firstServer.closeFake()
	secondServer := newFakeBridgeMCPServer(t, fakeToken, "instance-after-restart")
	writeFakeRuntimeFile(t, runtimePath, secondServer)
	harness.sendLine(t, `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"list_tenants","arguments":{}}}`+"\n")
	waitForBridgeOutput(t, harness.stdoutBuf, "ok:list_tenants")
	harness.finish(t)
	initializeCount, initializedCount, toolCalls, _ := secondServer.snapshot()
	if initializeCount != 1 || initializedCount != 1 || toolCalls["list_tenants"] != 1 {
		t.Fatalf("second instance counts initialize=%d initialized=%d calls=%v", initializeCount, initializedCount, toolCalls)
	}
	_, _, firstCalls, _ := firstServer.snapshot()
	if len(firstCalls) != 0 {
		t.Fatalf("first instance calls = %v", firstCalls)
	}
}

func TestBridgeNeverRetriesWriteToolAfterAppRestart(t *testing.T) {
	fakeToken := newFakeBridgeToken(t)
	firstServer := newFakeBridgeMCPServer(t, fakeToken, "instance-write-before")
	runtimePath := filepath.Join(t.TempDir(), "mcp-runtime.json")
	writeFakeRuntimeFile(t, runtimePath, firstServer)
	harness := startInteractiveBridge(t, bridgeOptions{BridgeChannel: "stable", BridgeRuntimeFile: runtimePath})
	harness.handshake(t)
	firstServer.closeFake()
	secondServer := newFakeBridgeMCPServer(t, fakeToken, "instance-write-after")
	writeFakeRuntimeFile(t, runtimePath, secondServer)
	harness.sendLine(t, `{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"request_restore","arguments":{}}}`+"\n")
	waitForBridgeOutput(t, harness.stdoutBuf, "was not retried")
	harness.finish(t)
	initializeCount, _, toolCalls, _ := secondServer.snapshot()
	if initializeCount != 1 {
		t.Fatalf("second instance initialize = %d", initializeCount)
	}
	if len(toolCalls) != 0 {
		t.Fatalf("write tool was retried: %v", toolCalls)
	}
}

func TestBridgeReconnectsAfterUnknownSession(t *testing.T) {
	fakeToken := newFakeBridgeToken(t)
	fakeServer := newFakeBridgeMCPServer(t, fakeToken, "instance-session-drop")
	runtimePath := filepath.Join(t.TempDir(), "mcp-runtime.json")
	writeFakeRuntimeFile(t, runtimePath, fakeServer)
	harness := startInteractiveBridge(t, bridgeOptions{BridgeChannel: "stable", BridgeRuntimeFile: runtimePath})
	harness.handshake(t)
	fakeServer.invalidateSessions()
	harness.sendLine(t, `{"jsonrpc":"2.0","id":9,"method":"tools/list"}`+"\n")
	waitForBridgeOutput(t, harness.stdoutBuf, `"tools":[{"name":"list_tenants"}]`)
	harness.finish(t)
	initializeCount, _, _, toolsListCount := fakeServer.snapshot()
	if initializeCount != 2 || toolsListCount != 1 {
		t.Fatalf("counts initialize=%d tools/list=%d", initializeCount, toolsListCount)
	}
}

func TestBridgeAutoLaunchesWhenPreferenceEnabled(t *testing.T) {
	fakeToken := newFakeBridgeToken(t)
	runtimeDir := t.TempDir()
	runtimePath := filepath.Join(runtimeDir, "mcp-runtime.json")
	if err := os.WriteFile(filepath.Join(runtimeDir, "mcp-bridge-prefs.json"), []byte(`{"autoLaunch":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	launchCount := 0
	bridgeOpts := bridgeOptions{
		BridgeChannel: "stable", BridgeRuntimeFile: runtimePath, BridgeAutoLaunchMax: 5 * time.Second,
		BridgeLaunchApp: func() error {
			launchCount++
			launchedServer := newFakeBridgeMCPServer(t, fakeToken, "instance-launched")
			writeFakeRuntimeFile(t, runtimePath, launchedServer)
			return nil
		},
	}
	harness := startInteractiveBridge(t, bridgeOpts)
	harness.handshake(t)
	harness.finish(t)
	if launchCount != 1 {
		t.Fatalf("launch count = %d", launchCount)
	}
}

func TestBridgeForwardsCancellation(t *testing.T) {
	fakeToken := newFakeBridgeToken(t)
	fakeServer := newFakeBridgeMCPServer(t, fakeToken, "instance-cancel")
	runtimePath := filepath.Join(t.TempDir(), "mcp-runtime.json")
	writeFakeRuntimeFile(t, runtimePath, fakeServer)
	harness := startInteractiveBridge(t, bridgeOptions{BridgeChannel: "stable", BridgeRuntimeFile: runtimePath})
	harness.handshake(t)
	harness.sendLine(t, `{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"list_tenants","arguments":{"slow":true}}}`+"\n")
	// Give the slow call time to reach the fake server.
	time.Sleep(200 * time.Millisecond)
	harness.sendLine(t, `{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":11}}`+"\n")
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		fakeServer.fakeMutex.Lock()
		cancelled := fakeServer.fakeHTTPCancelled || fakeServer.fakeCancelledCnt > 0
		fakeServer.fakeMutex.Unlock()
		if cancelled {
			harness.finish(t)
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("fake server never observed the cancellation")
}

func TestBridgeSelfTestReportsResultAndLatency(t *testing.T) {
	fakeToken := newFakeBridgeToken(t)
	fakeServer := newFakeBridgeMCPServer(t, fakeToken, "instance-self-test")
	runtimePath := filepath.Join(t.TempDir(), "mcp-runtime.json")
	writeFakeRuntimeFile(t, runtimePath, fakeServer)
	stdoutBuffer := &bridgeSyncBuffer{}
	stderrBuffer := &bridgeSyncBuffer{}
	exitCode := bridgeRunSelfTest(context.Background(), bridgeOptions{BridgeChannel: "stable", BridgeRuntimeFile: runtimePath}, stdoutBuffer, stderrBuffer)
	if exitCode != 0 {
		t.Fatalf("self-test exit = %d, stderr %q", exitCode, stderrBuffer.String())
	}
	if !strings.Contains(stdoutBuffer.String(), "ok:list_tenants") || !strings.Contains(stdoutBuffer.String(), "self-test ok in") {
		t.Fatalf("self-test stdout = %q", stdoutBuffer.String())
	}
	if strings.Contains(stdoutBuffer.String()+stderrBuffer.String(), fakeToken) {
		t.Fatal("self-test leaked the bearer token")
	}
}

func TestBridgeSelfTestFailsWhenAppIsClosed(t *testing.T) {
	runtimePath := filepath.Join(t.TempDir(), "mcp-runtime.json")
	exitCode := bridgeRunSelfTest(context.Background(), bridgeOptions{BridgeChannel: "stable", BridgeRuntimeFile: runtimePath}, io.Discard, io.Discard)
	if exitCode != 1 {
		t.Fatalf("self-test exit = %d", exitCode)
	}
}
