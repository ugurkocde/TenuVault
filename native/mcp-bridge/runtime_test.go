package main

import (
	"path/filepath"
	"slices"
	"testing"
)

func TestAppLaunchFollowsBundledBridgeAndChannel(t *testing.T) {
	root := t.TempDir()
	bridge := filepath.Join(root, "resources", "mcp", "tenuvault-mcp")
	for _, spec := range []struct {
		os, channel string
		want        []string
	}{
		{"darwin", "stable", []string{filepath.Join(root, "MacOS", "TenuVault")}},
		{"darwin", "lab", []string{filepath.Join(root, "MacOS", "TenuVault Lab")}},
		{"windows", "stable", []string{filepath.Join(root, "TenuVault.exe")}},
		{"windows", "lab", []string{filepath.Join(root, "TenuVault Lab.exe")}},
		{"linux", "stable", []string{filepath.Join(root, "tenuvault-desktop"), filepath.Join(root, "TenuVault")}},
	} {
		if got := bridgeAppExecutableCandidates(spec.os, spec.channel, bridge, root); !slices.Equal(got, spec.want) {
			t.Errorf("%s %s: got %q, want %q", spec.os, spec.channel, got, spec.want)
		}
	}
}

func TestCopiedDesktopExtensionLaunchesKnownInstallationsOnly(t *testing.T) {
	root := t.TempDir()
	bridge := filepath.Join(root, "extensions", "tenuvault", "server", "tenuvault-mcp")
	local := filepath.Join(root, "AppData", "Local")
	programs := filepath.Join(root, "Program Files")
	t.Setenv("LOCALAPPDATA", local)
	t.Setenv("ProgramFiles", programs)
	windows := bridgeAppExecutableCandidates("windows", "stable", bridge, root)
	want := []string{
		filepath.Join(local, "Programs", "TenuVault", "TenuVault.exe"),
		filepath.Join(programs, "TenuVault", "TenuVault.exe"),
	}
	if !slices.Equal(windows, want) {
		t.Fatalf("Windows extension: got %q, want %q", windows, want)
	}
	t.Setenv("LOCALAPPDATA", "relative")
	t.Setenv("ProgramFiles", ".")
	if got := bridgeAppExecutableCandidates("windows", "stable", bridge, ""); len(got) != 0 {
		t.Errorf("unexpected launch paths: %q", got)
	}
	if got := bridgeAppExecutableCandidates("windows", "stable", bridge, root); !slices.Equal(got, want[:1]) {
		t.Errorf("Windows home fallback: %q", got)
	}
	mac := bridgeAppExecutableCandidates("darwin", "stable", bridge, root)
	if len(mac) != 2 || mac[1] != filepath.Join(root, "Applications", "TenuVault.app", "Contents", "MacOS", "TenuVault") {
		t.Errorf("macOS extension paths: %q", mac)
	}
}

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
		{"windows fallback", "windows", "lab", noEnv, `C:\Users\test`, `C:\Users\test\AppData\Roaming\TenuVault Lab`},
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
		{"URL credentials", func(candidate *runtimeFile) { candidate.Endpoint = "http://name@127.0.0.1:47621/mcp" }},
		{"unexpected query", func(candidate *runtimeFile) { candidate.Endpoint += "?secret=1" }},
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
		{`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_backup_health"}}`, true},
		{`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_backup_coverage"}}`, true},
		{`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_backup_schedule"}}`, true},
		{`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_storage_health"}}`, true},
		{`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_connection_health"}}`, true},
		{`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"request_restore"}}`, false},
		{`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"start_backup"}}`, false},
		{`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"unknown_future_tool"}}`, false},
		{`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{}}`, false},
		{`{"jsonrpc":"2.0","id":1,"result":{}}`, false},
		{`{"jsonrpc":"2.0","id":1,"method":"future/write"}`, false},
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
