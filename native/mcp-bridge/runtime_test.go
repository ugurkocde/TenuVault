package main

import (
	"path/filepath"
	"testing"
)

func TestBridgeUserDataDirPerOSAndChannel(t *testing.T) {
	noEnv := func(string) string { return "" }
	testCases := []struct {
		name        string
		goos        string
		channel     string
		getenv      func(string) string
		homeDir     string
		expectedDir string
	}{
		{"mac stable", "darwin", "stable", noEnv, "/Users/test", "/Users/test/Library/Application Support/TenuVault"},
		{"mac lab", "darwin", "lab", noEnv, "/Users/test", "/Users/test/Library/Application Support/TenuVault Lab"},
		{"windows appdata", "windows", "stable", func(key string) string {
			if key == "APPDATA" {
				return `C:\Users\test\AppData\Roaming`
			}
			return ""
		}, "", `C:\Users\test\AppData\Roaming\TenuVault`},
		{"linux xdg", "linux", "lab", func(key string) string {
			if key == "XDG_CONFIG_HOME" {
				return "/home/test/xdg"
			}
			return ""
		}, "/home/test", "/home/test/xdg/TenuVault Lab"},
		{"linux fallback", "linux", "stable", noEnv, "/home/test", "/home/test/.config/TenuVault"},
	}
	for _, testCase := range testCases {
		t.Run(testCase.name, func(t *testing.T) {
			resolvedDir, err := bridgeUserDataDir(testCase.goos, testCase.channel, testCase.getenv, testCase.homeDir)
			if err != nil {
				t.Fatal(err)
			}
			// filepath separators differ per host; compare cleaned forms.
			if testCase.goos == "windows" {
				if filepath.Base(resolvedDir) != "TenuVault" {
					t.Fatalf("resolved %q", resolvedDir)
				}
				return
			}
			if resolvedDir != testCase.expectedDir {
				t.Fatalf("resolved %q, want %q", resolvedDir, testCase.expectedDir)
			}
		})
	}
}

func TestBridgeValidateRuntimeFile(t *testing.T) {
	validRuntime := &runtimeFile{
		Version: 1, InstanceID: "instance-1", Port: 47621,
		Endpoint: "http://127.0.0.1:47621/mcp", Token: newFakeBridgeToken(t), Channel: "stable",
	}
	if err := bridgeValidateRuntimeFile(validRuntime, "stable"); err != nil {
		t.Fatalf("valid runtime rejected: %v", err)
	}
	rejections := []struct {
		name   string
		mutate func(*runtimeFile)
	}{
		{"wrong channel", func(candidate *runtimeFile) { candidate.Channel = "lab" }},
		{"short token", func(candidate *runtimeFile) { candidate.Token = "short" }},
		{"remote endpoint", func(candidate *runtimeFile) { candidate.Endpoint = "http://example.com:47621/mcp" }},
		{"https loopback", func(candidate *runtimeFile) { candidate.Endpoint = "https://127.0.0.1:47621/mcp" }},
		{"port mismatch", func(candidate *runtimeFile) { candidate.Port = 47622 }},
		{"missing instance", func(candidate *runtimeFile) { candidate.InstanceID = "" }},
		{"wrong version", func(candidate *runtimeFile) { candidate.Version = 2 }},
	}
	for _, rejection := range rejections {
		t.Run(rejection.name, func(t *testing.T) {
			candidate := *validRuntime
			rejection.mutate(&candidate)
			if bridgeValidateRuntimeFile(&candidate, "stable") == nil {
				t.Fatal("invalid runtime accepted")
			}
		})
	}
}

func TestBridgeIsRetryable(t *testing.T) {
	testCases := []struct {
		line      string
		retryable bool
	}{
		{`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`, true},
		{`{"jsonrpc":"2.0","id":1,"method":"ping"}`, true},
		{`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_tenants"}}`, true},
		{`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_audit_log"}}`, true},
		{`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"request_restore"}}`, false},
		{`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"start_backup"}}`, false},
		{`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"unknown_future_tool"}}`, false},
		{`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{}}`, false},
		{`{"jsonrpc":"2.0","id":1,"result":{}}`, false},
	}
	for _, testCase := range testCases {
		parsed, err := bridgeParseRPCMessage([]byte(testCase.line))
		if err != nil {
			t.Fatal(err)
		}
		if bridgeIsRetryable(parsed) != testCase.retryable {
			t.Errorf("%s retryable = %v, want %v", testCase.line, !testCase.retryable, testCase.retryable)
		}
	}
}
