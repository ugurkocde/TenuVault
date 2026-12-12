package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

const bridgeClientName = "tenuvault-mcp-bridge"
const bridgeClientVersion = "0.7.0"

func bridgeResolveRuntimeFilePath(bridgeChannel string, bridgeRuntimeFileOverride string) (string, error) {
	if bridgeRuntimeFileOverride != "" {
		return bridgeRuntimeFileOverride, nil
	}
	return bridgeDefaultRuntimeFilePath(bridgeChannel)
}

func main() {
	os.Exit(runBridgeMain(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}

func runBridgeMain(arguments []string, stdinSource io.Reader, stdoutDestination io.Writer, stderrDestination io.Writer) int {
	flagSet := flag.NewFlagSet("tenuvault-mcp", flag.ContinueOnError)
	flagSet.SetOutput(stderrDestination)
	bridgeChannelFlag := flagSet.String("channel", "stable", "TenuVault channel: stable or lab")
	bridgeRuntimeFileFlag := flagSet.String("runtime-file", "", "path to mcp-runtime.json (tests)")
	bridgeSelfTestFlag := flagSet.Bool("self-test", false, "run initialize plus tools/call list_tenants, print latency, then exit")
	if flagSet.Parse(arguments) != nil {
		return 2
	}
	if *bridgeChannelFlag != "stable" && *bridgeChannelFlag != "lab" {
		_, _ = fmt.Fprintln(stderrDestination, "tenuvault-mcp: --channel must be stable or lab")
		return 2
	}
	runtimeFilePath, err := bridgeResolveRuntimeFilePath(*bridgeChannelFlag, *bridgeRuntimeFileFlag)
	if err != nil {
		_, _ = fmt.Fprintf(stderrDestination, "tenuvault-mcp: %v\n", bridgeNotRunningMessage)
		return 1
	}
	bridgeOpts := bridgeOptions{BridgeChannel: *bridgeChannelFlag, BridgeRuntimeFile: runtimeFilePath}
	if *bridgeSelfTestFlag {
		return bridgeRunSelfTest(context.Background(), bridgeOpts, stdoutDestination, stderrDestination)
	}
	activeBridge := newStdioBridge(bridgeOpts, stdoutDestination, stderrDestination)
	return activeBridge.runBridge(context.Background(), stdinSource)
}

// bridgeSelfTestPost sends one JSON-RPC payload and collects every
// response message, in JSON or SSE form, without printing the token.
func bridgeSelfTestPost(ctx context.Context, bridgeHTTPClient *http.Client, bridgeRuntime *runtimeFile, sessionID string, protocolVersion string, payload []byte) ([]json.RawMessage, string, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, bridgeRuntime.Endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, sessionID, err
	}
	request.Header.Set("Authorization", "Bearer "+bridgeRuntime.Token)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Accept", "application/json, text/event-stream")
	if sessionID != "" {
		request.Header.Set("Mcp-Session-Id", sessionID)
	}
	if protocolVersion != "" {
		request.Header.Set("MCP-Protocol-Version", protocolVersion)
	}
	response, err := bridgeHTTPClient.Do(request)
	if err != nil {
		return nil, sessionID, err
	}
	defer func() { _ = response.Body.Close() }()
	if responseSessionID := response.Header.Get("Mcp-Session-Id"); responseSessionID != "" {
		sessionID = responseSessionID
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, sessionID, fmt.Errorf("local server returned HTTP %d", response.StatusCode)
	}
	if response.StatusCode == http.StatusAccepted || response.StatusCode == http.StatusNoContent {
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 64*1024))
		return nil, sessionID, nil
	}
	var collectedMessages []json.RawMessage
	if strings.Contains(response.Header.Get("Content-Type"), "text/event-stream") {
		streamErr := bridgeReadSSEEvents(response.Body, func(serverEvent bridgeSSEEvent) {
			collectedMessages = append(collectedMessages, json.RawMessage(serverEvent.Data))
		})
		if streamErr != nil {
			return nil, sessionID, streamErr
		}
		return collectedMessages, sessionID, nil
	}
	responseBody, err := io.ReadAll(io.LimitReader(response.Body, 64*1024*1024))
	if err != nil {
		return nil, sessionID, err
	}
	if len(bytes.TrimSpace(responseBody)) > 0 {
		collectedMessages = append(collectedMessages, responseBody)
	}
	return collectedMessages, sessionID, nil
}

func bridgeFindSelfTestResult(collectedMessages []json.RawMessage, expectedID int) (json.RawMessage, error) {
	for _, candidateMessage := range collectedMessages {
		var responseEnvelope struct {
			ID     *int            `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  *struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal(candidateMessage, &responseEnvelope) != nil || responseEnvelope.ID == nil || *responseEnvelope.ID != expectedID {
			continue
		}
		if responseEnvelope.Error != nil {
			return nil, fmt.Errorf("the local MCP server rejected request %d", expectedID)
		}
		var result struct {
			IsError bool `json:"isError"`
		}
		if len(responseEnvelope.Result) == 0 || bytes.Equal(responseEnvelope.Result, []byte("null")) || json.Unmarshal(responseEnvelope.Result, &result) != nil || result.IsError {
			return nil, fmt.Errorf("request %d failed, check your sign-in and plan in TenuVault", expectedID)
		}
		return responseEnvelope.Result, nil
	}
	return nil, fmt.Errorf("no response for request %d", expectedID)
}

func bridgeRunSelfTest(ctx context.Context, bridgeOpts bridgeOptions, stdoutDestination io.Writer, stderrDestination io.Writer) int {
	ctx, cancel := context.WithTimeout(ctx, 18*time.Second)
	defer cancel()
	selfTestBridge := newStdioBridge(bridgeOpts, io.Discard, stderrDestination)
	selfTestBridge.bridgeRootContext = ctx
	selfTestStart := time.Now()
	failSelfTest := func(failure error) int {
		if failure != nil {
			_, _ = fmt.Fprintf(stderrDestination, "tenuvault-mcp: self-test failed: %v\n", failure)
		}
		return 1
	}
	if err := selfTestBridge.ensureBridgeRuntime(ctx); err != nil {
		_, _ = fmt.Fprintf(stderrDestination, "tenuvault-mcp: %s\n", bridgeNotRunningMessage)
		return 1
	}
	verifiedRuntime := selfTestBridge.currentRuntime()
	selfTestClient := selfTestBridge.bridgeHTTPClient
	protocolVersion := verifiedRuntime.ProtocolVersion
	if protocolVersion == "" {
		protocolVersion = "2025-03-26"
	}
	initializePayload, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params": map[string]any{
			"protocolVersion": protocolVersion,
			"capabilities":    map[string]any{},
			"clientInfo":      map[string]any{"name": bridgeClientName, "version": bridgeClientVersion},
		},
	})
	initializeMessages, sessionID, err := bridgeSelfTestPost(ctx, selfTestClient, verifiedRuntime, "", "", initializePayload)
	if err != nil {
		return failSelfTest(err)
	}
	if sessionID == "" {
		return failSelfTest(fmt.Errorf("the local server did not start a session"))
	}
	selfTestBridge.rememberSession(sessionID, protocolVersion)
	defer selfTestBridge.bridgeDeleteSession()
	initializeResult, err := bridgeFindSelfTestResult(initializeMessages, 1)
	if err != nil {
		return failSelfTest(err)
	}
	var negotiatedProtocol struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	if json.Unmarshal(initializeResult, &negotiatedProtocol) == nil && negotiatedProtocol.ProtocolVersion != "" {
		protocolVersion = negotiatedProtocol.ProtocolVersion
	}
	if _, _, err := bridgeSelfTestPost(ctx, selfTestClient, verifiedRuntime, sessionID, protocolVersion, []byte(`{"jsonrpc":"2.0","method":"notifications/initialized"}`)); err != nil {
		return failSelfTest(err)
	}
	listTenantsPayload, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/call",
		"params":  map[string]any{"name": "list_tenants", "arguments": map[string]any{}},
	})
	listTenantsMessages, _, err := bridgeSelfTestPost(ctx, selfTestClient, verifiedRuntime, sessionID, protocolVersion, listTenantsPayload)
	if err != nil {
		return failSelfTest(err)
	}
	_, err = bridgeFindSelfTestResult(listTenantsMessages, 2)
	if err != nil {
		return failSelfTest(err)
	}
	latencyMillis := time.Since(selfTestStart).Milliseconds()
	_, _ = fmt.Fprintf(stdoutDestination, "self-test ok in %d ms\n", latencyMillis)
	return 0
}
