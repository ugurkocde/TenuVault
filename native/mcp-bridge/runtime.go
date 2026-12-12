package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// runtimeFile mirrors <userData>/mcp-runtime.json as written by
// src/main/mcp/runtime-file.ts in the Electron main process.
type runtimeFile struct {
	Version         int    `json:"version"`
	ProtocolVersion string `json:"protocolVersion"`
	InstanceID      string `json:"instanceId"`
	PID             int    `json:"pid"`
	Port            int    `json:"port"`
	Endpoint        string `json:"endpoint"`
	Token           string `json:"token"`
	StartedAt       string `json:"startedAt"`
	Channel         string `json:"channel"`
}

// bridgePrefs mirrors <userData>/mcp-bridge-prefs.json, the non-secret
// opt-in flag file owned by the TenuVault MCP screen.
type bridgePrefs struct {
	AutoLaunch bool `json:"autoLaunch"`
}

var bridgeTokenPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

var errTenuVaultNotRunning = errors.New("tenuvault is not running")

const bridgeNotRunningMessage = "Open TenuVault, enable Local MCP and reconnect. To start the app on demand, allow background launch under Local MCP."

func bridgeUserDataFolderName(bridgeChannel string) string {
	if bridgeChannel == "lab" {
		return "TenuVault Lab"
	}
	return "TenuVault"
}

// bridgeJoinTargetPath joins elems with the target OS's separator so
// bridgeUserDataDir is host-independent in tests. Production calls pass
// runtime.GOOS, where this matches filepath.Join.
func bridgeJoinTargetPath(bridgeGOOS string, elems ...string) string {
	if bridgeGOOS != "windows" {
		return path.Join(elems...)
	}
	joined := ""
	for _, elem := range elems {
		if elem == "" {
			continue
		}
		if joined == "" {
			joined = elem
			continue
		}
		joined = strings.TrimRight(joined, `\/`) + `\` + strings.TrimLeft(elem, `\/`)
	}
	return joined
}

// bridgeUserDataDir resolves <OS app data>/TenuVault[ Lab] the same way
// Electron's app.getPath("userData") does. The Lab folder is pinned in
// src/main/index.ts via app.setName("TenuVault Lab").
func bridgeUserDataDir(bridgeGOOS string, bridgeChannel string, bridgeGetenv func(string) string, bridgeHomeDir string) (string, error) {
	folderName := bridgeUserDataFolderName(bridgeChannel)
	switch bridgeGOOS {
	case "darwin":
		if bridgeHomeDir == "" {
			return "", errors.New("home directory is not available")
		}
		return bridgeJoinTargetPath(bridgeGOOS, bridgeHomeDir, "Library", "Application Support", folderName), nil
	case "windows":
		if appDataDir := bridgeGetenv("APPDATA"); appDataDir != "" {
			return bridgeJoinTargetPath(bridgeGOOS, appDataDir, folderName), nil
		}
		if bridgeHomeDir == "" {
			return "", errors.New("APPDATA and home directory are not available")
		}
		return bridgeJoinTargetPath(bridgeGOOS, bridgeHomeDir, "AppData", "Roaming", folderName), nil
	default:
		if xdgConfigHome := bridgeGetenv("XDG_CONFIG_HOME"); xdgConfigHome != "" {
			return bridgeJoinTargetPath(bridgeGOOS, xdgConfigHome, folderName), nil
		}
		if bridgeHomeDir == "" {
			return "", errors.New("home directory is not available")
		}
		return bridgeJoinTargetPath(bridgeGOOS, bridgeHomeDir, ".config", folderName), nil
	}
}

func bridgeDefaultRuntimeFilePath(bridgeChannel string) (string, error) {
	homeDir, err := os.UserHomeDir()
	if err != nil {
		homeDir = ""
	}
	userDataDir, err := bridgeUserDataDir(runtime.GOOS, bridgeChannel, os.Getenv, homeDir)
	if err != nil {
		return "", err
	}
	return filepath.Join(userDataDir, "mcp-runtime.json"), nil
}

func bridgePrefsFilePath(bridgeRuntimeFilePath string) string {
	return filepath.Join(filepath.Dir(bridgeRuntimeFilePath), "mcp-bridge-prefs.json")
}

func bridgeReadPrefs(bridgeRuntimeFilePath string) bridgePrefs {
	contents, err := os.ReadFile(bridgePrefsFilePath(bridgeRuntimeFilePath))
	if err != nil {
		return bridgePrefs{}
	}
	var prefs bridgePrefs
	if json.Unmarshal(contents, &prefs) != nil {
		return bridgePrefs{}
	}
	return prefs
}

func bridgeLoadRuntimeFile(bridgeRuntimeFilePath string, bridgeChannel string) (*runtimeFile, error) {
	contents, err := os.ReadFile(bridgeRuntimeFilePath)
	if err != nil {
		return nil, errTenuVaultNotRunning
	}
	var loaded runtimeFile
	if json.Unmarshal(contents, &loaded) != nil {
		return nil, errTenuVaultNotRunning
	}
	if err := bridgeValidateRuntimeFile(&loaded, bridgeChannel); err != nil {
		return nil, err
	}
	return &loaded, nil
}

// bridgeValidateRuntimeFile refuses anything the in-process server would
// never write. In particular the endpoint must stay on loopback so a
// crafted runtime file can never lure the bearer token off this machine.
func bridgeValidateRuntimeFile(candidate *runtimeFile, bridgeChannel string) error {
	if candidate.Version != 1 || candidate.InstanceID == "" || !bridgeTokenPattern.MatchString(candidate.Token) {
		return errTenuVaultNotRunning
	}
	if candidate.Channel != bridgeChannel {
		return errTenuVaultNotRunning
	}
	endpointURL, err := url.Parse(candidate.Endpoint)
	if err != nil || endpointURL.Scheme != "http" || endpointURL.Path != "/mcp" {
		return errTenuVaultNotRunning
	}
	hostname := endpointURL.Hostname()
	if hostname != "127.0.0.1" || candidate.Endpoint != fmt.Sprintf("http://127.0.0.1:%d/mcp", candidate.Port) {
		return errTenuVaultNotRunning
	}
	endpointPort, err := strconv.Atoi(endpointURL.Port())
	if err != nil || endpointPort <= 0 || endpointPort > 65535 {
		return errTenuVaultNotRunning
	}
	return nil
}

func bridgeHealthURL(bridgeRuntime *runtimeFile) string {
	endpointURL, _ := url.Parse(bridgeRuntime.Endpoint)
	endpointURL.Path = "/mcp/health"
	return endpointURL.String()
}

// bridgeVerifyRuntimeHealth proves the process answering on the runtime
// endpoint is the very instance that wrote the runtime file.
func bridgeVerifyRuntimeHealth(ctx context.Context, bridgeHTTPClient *http.Client, bridgeRuntime *runtimeFile) error {
	healthContext, cancelHealth := context.WithTimeout(ctx, 2*time.Second)
	defer cancelHealth()
	request, err := http.NewRequestWithContext(healthContext, http.MethodGet, bridgeHealthURL(bridgeRuntime), nil)
	if err != nil {
		return errTenuVaultNotRunning
	}
	request.Header.Set("Authorization", "Bearer "+bridgeRuntime.Token)
	response, err := bridgeHTTPClient.Do(request)
	if err != nil {
		return errTenuVaultNotRunning
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusOK {
		return errTenuVaultNotRunning
	}
	var healthBody struct {
		OK         bool   `json:"ok"`
		InstanceID string `json:"instanceId"`
		Channel    string `json:"channel"`
	}
	limitedBody := io.LimitReader(response.Body, 64*1024)
	if json.NewDecoder(limitedBody).Decode(&healthBody) != nil {
		return errTenuVaultNotRunning
	}
	if !healthBody.OK || healthBody.InstanceID != bridgeRuntime.InstanceID {
		return errTenuVaultNotRunning
	}
	if healthBody.Channel != "" && healthBody.Channel != bridgeRuntime.Channel {
		return errTenuVaultNotRunning
	}
	return nil
}

// bridgeAppExecutableCandidates lists the TenuVault executables the
// auto-launch path may start, most specific first. The packaged bridge
// lives in <install>/Resources/mcp (Contents/Resources/mcp on macOS).
func bridgeAppExecutableCandidates(bridgeGOOS string, bridgeChannel string, bridgeExecutablePath string, bridgeHomeDir string) []string {
	appDisplayName := bridgeUserDataFolderName(bridgeChannel)
	bridgeDir := filepath.Dir(bridgeExecutablePath)
	resources := filepath.Dir(bridgeDir)
	// A Claude Desktop extension runs a copy under its own server/ directory.
	// Only the packaged resources/mcp bridge has an app next to its resources.
	packaged := filepath.IsAbs(bridgeExecutablePath) && filepath.Base(bridgeDir) == "mcp" &&
		strings.EqualFold(filepath.Base(resources), "resources")
	var candidates []string
	if packaged {
		root := filepath.Dir(resources)
		switch bridgeGOOS {
		case "darwin":
			return []string{filepath.Join(root, "MacOS", appDisplayName)}
		case "windows":
			return []string{filepath.Join(root, appDisplayName+".exe")}
		default:
			return []string{filepath.Join(root, "tenuvault-desktop"), filepath.Join(root, appDisplayName)}
		}
	}
	switch bridgeGOOS {
	case "darwin":
		candidates = append(candidates, filepath.Join(string(filepath.Separator), "Applications", appDisplayName+".app", "Contents", "MacOS", appDisplayName))
		if filepath.IsAbs(bridgeHomeDir) {
			candidates = append(candidates, filepath.Join(bridgeHomeDir, "Applications", appDisplayName+".app", "Contents", "MacOS", appDisplayName))
		}
	case "windows":
		// The standard user setup installs below LocalAppData. Managed MSI
		// installations normally use Program Files. Never search the client's PATH.
		local := os.Getenv("LOCALAPPDATA")
		if !filepath.IsAbs(local) && filepath.IsAbs(bridgeHomeDir) {
			local = filepath.Join(bridgeHomeDir, "AppData", "Local")
		}
		if filepath.IsAbs(local) {
			candidates = append(candidates, filepath.Join(local, "Programs", appDisplayName, appDisplayName+".exe"))
		}
		if programs := os.Getenv("ProgramFiles"); filepath.IsAbs(programs) {
			candidates = append(candidates, filepath.Join(programs, appDisplayName, appDisplayName+".exe"))
		}
	}
	return candidates
}

// bridgeLaunchTenuVaultHidden starts TenuVault detached with --hidden so
// its existing single-instance and tray startup bring the MCP server up.
func bridgeLaunchTenuVaultHidden(bridgeChannel string) error {
	executablePath, err := os.Executable()
	if err != nil {
		return err
	}
	homeDir, err := os.UserHomeDir()
	if err != nil {
		homeDir = ""
	}
	for _, candidatePath := range bridgeAppExecutableCandidates(runtime.GOOS, bridgeChannel, executablePath, homeDir) {
		cleanCandidatePath := filepath.Clean(candidatePath)
		if candidateInfo, statErr := os.Stat(cleanCandidatePath); statErr != nil || candidateInfo.IsDir() {
			continue
		}
		launchCommand := exec.Command(cleanCandidatePath, "--hidden")
		launchCommand.Stdin = nil
		launchCommand.Stdout = nil
		launchCommand.Stderr = nil
		if startErr := launchCommand.Start(); startErr != nil {
			continue
		}
		go func() { _ = launchCommand.Wait() }()
		return nil
	}
	return fmt.Errorf("tenuvault executable was not found for channel %s", strings.TrimSpace(bridgeChannel))
}
