package bootstrap

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"testing"
	"time"

	"qisitv/backend/internal/desktopnet"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/repository"
	"qisitv/backend/internal/workspace"
)

func TestRuntimeNetworkProxyDefaults(t *testing.T) {
	t.Cleanup(func() { _ = desktopnet.SetMode(desktopnet.DefaultMode) })
	for _, tc := range []struct {
		name, proxy string
		profile     Profile
		mode        desktopnet.Mode
	}{
		{name: "desktop", profile: ProfileDesktop, mode: desktopnet.ModeDirect},
		{name: "desktop with environment", profile: ProfileDesktop, proxy: "http://127.0.0.1:7890", mode: desktopnet.ModeSystem},
		{name: "server", profile: ProfileServer, mode: desktopnet.ModeSystem},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, key := range []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"} {
				t.Setenv(key, "")
			}
			t.Setenv("HTTPS_PROXY", tc.proxy)
			runtime, err := Open(t.Context(), Config{
				Profile: tc.profile, DataDir: t.TempDir(), ListenAddr: "127.0.0.1:0", AutoMigrate: true,
			})
			if err != nil {
				t.Fatal(err)
			}
			defer runtime.Close(context.Background())
			status := desktopnet.ConfigurationStatus()
			if status.Preference != tc.mode {
				t.Fatalf("active preference = %q, want %q", status.Preference, tc.mode)
			}
			if tc.proxy != "" {
				req, _ := http.NewRequest(http.MethodGet, "https://example.test", nil)
				proxy, err := desktopnet.Proxy(req)
				if err != nil || proxy == nil || proxy.String() != tc.proxy || status.Mode != "environment" {
					t.Fatalf("Proxy = (%v, %v), status = %+v", proxy, err, status)
				}
			}
		})
	}
}

// This catches lifecycle regressions where the embedded backend cannot bind a
// loopback port, report readiness, or release its resources cleanly.
func TestRuntimeOpenStartClose(t *testing.T) {
	runtime, err := Open(context.Background(), Config{
		Profile:         ProfileDesktop,
		DataDir:         t.TempDir(),
		ListenAddr:      "127.0.0.1:0",
		AutoMigrate:     true,
		ShutdownTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	if runtime.localApp == nil {
		t.Fatal("desktop runtime must be owned by the local composition root")
	}
	if _, ok := runtime.localApp.ProviderConfig.(*workspace.ProviderConfig); !ok {
		t.Fatal("desktop provider config must use the independent workspace store")
	}
	if err := runtime.Start(); err != nil {
		t.Fatal(err)
	}
	if !runtime.Ready() {
		t.Fatal("runtime must be ready after Start")
	}
	if runtime.BaseURL() == "" || runtime.LaunchToken() == "" {
		t.Fatalf("desktop transport not initialized: baseURL=%q token=%q", runtime.BaseURL(), runtime.LaunchToken())
	}

	request, err := http.NewRequest(http.MethodGet, runtime.BaseURL()+"/health/ready", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("X-Desktop-Token", runtime.LaunchToken())
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("ready status = %d, want %d", response.StatusCode, http.StatusOK)
	}

	bootstrapRequest, err := http.NewRequest(http.MethodGet, runtime.BaseURL()+"/workspace/bootstrap", nil)
	if err != nil {
		t.Fatal(err)
	}
	bootstrapRequest.Header.Set("X-Desktop-Token", runtime.LaunchToken())
	bootstrapResponse, err := http.DefaultClient.Do(bootstrapRequest)
	if err != nil {
		t.Fatal(err)
	}
	defer bootstrapResponse.Body.Close()
	if bootstrapResponse.StatusCode != http.StatusOK {
		t.Fatalf("workspace bootstrap status = %d, want %d", bootstrapResponse.StatusCode, http.StatusOK)
	}
	var bootstrapEnvelope struct {
		Data struct {
			ContractVersion int    `json:"contractVersion"`
			Profile         string `json:"profile"`
			Capabilities    struct {
				Auth            bool `json:"auth"`
				Billing         bool `json:"billing"`
				CloudStorage    bool `json:"cloudStorage"`
				RemoteSync      bool `json:"remoteSync"`
				RemoteSkillSync bool `json:"remoteSkillSync"`
				LocalAssets     bool `json:"localAssets"`
				ProviderCalls   bool `json:"providerCalls"`
			} `json:"capabilities"`
			Workspace struct {
				ID      string `json:"id"`
				Storage string `json:"storage"`
			} `json:"workspace"`
			User struct {
				Username string `json:"username"`
			} `json:"user"`
			LogicalModels []json.RawMessage `json:"logicalModels"`
		} `json:"data"`
	}
	if err := json.NewDecoder(bootstrapResponse.Body).Decode(&bootstrapEnvelope); err != nil {
		t.Fatal(err)
	}
	if bootstrapEnvelope.Data.Workspace.ID == "" || bootstrapEnvelope.Data.Workspace.Storage != "sqlite" || bootstrapEnvelope.Data.User.Username != "local" {
		t.Fatalf("unexpected workspace bootstrap payload: %#v", bootstrapEnvelope)
	}
	if len(bootstrapEnvelope.Data.LogicalModels) != 0 {
		t.Fatalf("local bootstrap must not expose hosted logical models: %d", len(bootstrapEnvelope.Data.LogicalModels))
	}
	if bootstrapEnvelope.Data.ContractVersion != 1 || bootstrapEnvelope.Data.Profile != "local" {
		t.Fatalf("unexpected desktop contract identity: version=%d profile=%q", bootstrapEnvelope.Data.ContractVersion, bootstrapEnvelope.Data.Profile)
	}
	capabilities := bootstrapEnvelope.Data.Capabilities
	if !capabilities.LocalAssets || !capabilities.ProviderCalls || capabilities.Auth || capabilities.Billing || capabilities.CloudStorage || capabilities.RemoteSync || capabilities.RemoteSkillSync {
		t.Fatalf("unexpected desktop capabilities: %#v", capabilities)
	}
	if cookie := bootstrapResponse.Header.Get("Set-Cookie"); cookie != "" {
		t.Fatalf("workspace bootstrap must not set a session cookie: %q", cookie)
	}
	configRequest, err := http.NewRequest(http.MethodGet, runtime.BaseURL()+"/workspace/model-config", nil)
	if err != nil {
		t.Fatal(err)
	}
	configRequest.Header.Set("X-Desktop-Token", runtime.LaunchToken())
	configResponse, err := http.DefaultClient.Do(configRequest)
	if err != nil {
		t.Fatal(err)
	}
	var configEnvelope struct {
		Data struct {
			Config struct {
				Channels []struct {
					ID string `json:"id"`
				} `json:"channels"`
			} `json:"config"`
		} `json:"data"`
	}
	err = json.NewDecoder(configResponse.Body).Decode(&configEnvelope)
	_ = configResponse.Body.Close()
	if err != nil || configResponse.StatusCode != http.StatusOK || len(configEnvelope.Data.Config.Channels) != 2 || configEnvelope.Data.Config.Channels[0].ID != "qisi-api" || configEnvelope.Data.Config.Channels[1].ID != "likeai" {
		t.Fatalf("runtime must expose independent qisi API and LikeAI channels: status=%d payload=%#v error=%v", configResponse.StatusCode, configEnvelope, err)
	}

	tasksRequest, err := http.NewRequest(http.MethodGet, runtime.BaseURL()+"/tasks?pageSize=1", nil)
	if err != nil {
		t.Fatal(err)
	}
	tasksRequest.Header.Set("X-Desktop-Token", runtime.LaunchToken())
	tasksResponse, err := http.DefaultClient.Do(tasksRequest)
	if err != nil {
		t.Fatal(err)
	}
	_ = tasksResponse.Body.Close()
	if tasksResponse.StatusCode != http.StatusOK {
		t.Fatalf("desktop tasks status = %d, want %d", tasksResponse.StatusCode, http.StatusOK)
	}
	if cookie := tasksResponse.Header.Get("Set-Cookie"); cookie != "" {
		t.Fatalf("desktop tasks must not set a session cookie: %q", cookie)
	}

	preflight, err := http.NewRequest(http.MethodOptions, runtime.BaseURL()+"/auth/session", nil)
	if err != nil {
		t.Fatal(err)
	}
	preflight.Header.Set("Origin", "wails://wails")
	preflight.Header.Set("Access-Control-Request-Method", http.MethodGet)
	preflight.Header.Set("Access-Control-Request-Headers", "X-Desktop-Token")
	preflightResponse, err := http.DefaultClient.Do(preflight)
	if err != nil {
		t.Fatal(err)
	}
	_ = preflightResponse.Body.Close()
	if got := preflightResponse.Header.Get("Access-Control-Allow-Credentials"); got != "true" {
		t.Fatalf("Access-Control-Allow-Credentials = %q, want true", got)
	}

	legacyAuthRequest, err := http.NewRequest(http.MethodGet, runtime.BaseURL()+"/auth/session", nil)
	if err != nil {
		t.Fatal(err)
	}
	legacyAuthRequest.Header.Set("X-Desktop-Token", runtime.LaunchToken())
	legacyAuthResponse, err := http.DefaultClient.Do(legacyAuthRequest)
	if err != nil {
		t.Fatal(err)
	}
	_ = legacyAuthResponse.Body.Close()
	if legacyAuthResponse.StatusCode != http.StatusNotFound {
		t.Fatalf("desktop auth session status = %d, want %d", legacyAuthResponse.StatusCode, http.StatusNotFound)
	}

	for _, hostedPath := range []string{
		"/oauth/linuxdo/callback",
		"/payments/orders",
		"/finance/account",
		"/resources/import",
		"/resources/demo/oss-url",
		"/beeftv/connection/open-wallet",
	} {
		hostedRequest, err := http.NewRequest(http.MethodGet, runtime.BaseURL()+hostedPath, nil)
		if err != nil {
			t.Fatal(err)
		}
		hostedRequest.Header.Set("X-Desktop-Token", runtime.LaunchToken())
		hostedResponse, err := http.DefaultClient.Do(hostedRequest)
		if err != nil {
			t.Fatal(err)
		}
		_ = hostedResponse.Body.Close()
		if hostedResponse.StatusCode != http.StatusNotFound {
			t.Fatalf("desktop hosted route %s status = %d, want %d", hostedPath, hostedResponse.StatusCode, http.StatusNotFound)
		}
	}
	optionalConnection, err := http.NewRequest(http.MethodGet, runtime.BaseURL()+"/beeftv/connection", nil)
	if err != nil {
		t.Fatal(err)
	}
	optionalConnection.Header.Set("X-Desktop-Token", runtime.LaunchToken())
	optionalResponse, err := http.DefaultClient.Do(optionalConnection)
	if err != nil {
		t.Fatal(err)
	}
	var optionalEnvelope struct {
		Data struct {
			State string `json:"state"`
		} `json:"data"`
	}
	err = json.NewDecoder(optionalResponse.Body).Decode(&optionalEnvelope)
	_ = optionalResponse.Body.Close()
	if err != nil || optionalResponse.StatusCode != http.StatusOK || optionalEnvelope.Data.State != "disconnected" {
		t.Fatalf("optional media account must remain disconnected until explicitly connected: status=%d state=%q err=%v", optionalResponse.StatusCode, optionalEnvelope.Data.State, err)
	}
	customRequest, err := http.NewRequest(http.MethodGet, runtime.BaseURL()+"/ai/custom", nil)
	if err != nil {
		t.Fatal(err)
	}
	customRequest.Header.Set("X-Desktop-Token", runtime.LaunchToken())
	customResponse, err := http.DefaultClient.Do(customRequest)
	if err != nil {
		t.Fatal(err)
	}
	_ = customResponse.Body.Close()
	if customResponse.StatusCode != http.StatusBadRequest {
		t.Fatalf("local custom provider route must reject a request without upstream settings: %d", customResponse.StatusCode)
	}

	unknownProxyRequest, err := http.NewRequest(http.MethodPost, runtime.BaseURL()+"/stale-channel/v1/images/generations", nil)
	if err != nil {
		t.Fatal(err)
	}
	unknownProxyRequest.Header.Set("X-Desktop-Token", runtime.LaunchToken())
	unknownProxyResponse, err := http.DefaultClient.Do(unknownProxyRequest)
	if err != nil {
		t.Fatal(err)
	}
	_ = unknownProxyResponse.Body.Close()
	if unknownProxyResponse.StatusCode != http.StatusNotFound {
		t.Fatalf("desktop unknown proxy path status = %d, want %d", unknownProxyResponse.StatusCode, http.StatusNotFound)
	}

	// 客户端可能多拨了一条从没发过请求的连接放在空闲池里；服务端要等它满 5 秒才算空闲，
	// 正好撞上 5 秒的关闭时限。先关掉客户端的空闲连接，只检查运行时自己的关闭。
	http.DefaultClient.CloseIdleConnections()
	if err := runtime.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	if runtime.Ready() {
		t.Fatal("runtime must not remain ready after Close")
	}
}

func TestDesktopLocalResourceAndProjectSurviveRestart(t *testing.T) {
	dataDir := t.TempDir()
	runtime, err := Open(context.Background(), Config{Profile: ProfileDesktop, DataDir: dataDir, ListenAddr: "127.0.0.1:0", AutoMigrate: true, ShutdownTimeout: 5 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	if err := runtime.Start(); err != nil {
		t.Fatal(err)
	}

	request := func(method, path string, body io.Reader, contentType string) *http.Response {
		t.Helper()
		req, err := http.NewRequest(method, runtime.BaseURL()+path, body)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("X-Desktop-Token", runtime.LaunchToken())
		if contentType != "" {
			req.Header.Set("Content-Type", contentType)
		}
		response, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return response
	}

	projectResponse := request(http.MethodPost, "/projects", bytes.NewBufferString(`{"name":"本地验收项目"}`), "application/json")
	var projectEnvelope struct {
		Data struct {
			Project struct {
				ID string `json:"id"`
			} `json:"project"`
		} `json:"data"`
	}
	if projectResponse.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(projectResponse.Body)
		_ = projectResponse.Body.Close()
		t.Fatalf("create project status = %d, body=%s", projectResponse.StatusCode, body)
	}
	if err := json.NewDecoder(projectResponse.Body).Decode(&projectEnvelope); err != nil {
		_ = projectResponse.Body.Close()
		t.Fatal(err)
	}
	_ = projectResponse.Body.Close()
	if projectEnvelope.Data.Project.ID == "" {
		t.Fatal("local project id is empty")
	}

	var uploadBody bytes.Buffer
	writer := multipart.NewWriter(&uploadBody)
	partHeader := make(textproto.MIMEHeader)
	partHeader.Set("Content-Disposition", `form-data; name="file"; filename="local.txt"`)
	partHeader.Set("Content-Type", "text/plain")
	part, err := writer.CreatePart(partHeader)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write([]byte("qisitv-local-resource")); err != nil {
		t.Fatal(err)
	}
	if err := writer.WriteField("kind", "document"); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	resourceResponse := request(http.MethodPost, "/resources", &uploadBody, writer.FormDataContentType())
	var resourceEnvelope struct {
		Data struct {
			Resource struct {
				ID       string `json:"id"`
				Provider string `json:"provider"`
			} `json:"resource"`
		} `json:"data"`
	}
	if resourceResponse.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resourceResponse.Body)
		_ = resourceResponse.Body.Close()
		t.Fatalf("local resource status = %d, body=%s", resourceResponse.StatusCode, body)
	}
	if err := json.NewDecoder(resourceResponse.Body).Decode(&resourceEnvelope); err != nil {
		_ = resourceResponse.Body.Close()
		t.Fatal(err)
	}
	_ = resourceResponse.Body.Close()
	if resourceEnvelope.Data.Resource.ID == "" || resourceEnvelope.Data.Resource.Provider != "local" {
		t.Fatalf("unexpected local resource: %#v", resourceEnvelope.Data.Resource)
	}
	if err := runtime.Close(context.Background()); err != nil {
		t.Fatal(err)
	}

	runtime, err = Open(context.Background(), Config{Profile: ProfileDesktop, DataDir: dataDir, ListenAddr: "127.0.0.1:0", AutoMigrate: true, ShutdownTimeout: 5 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	if err := runtime.Start(); err != nil {
		t.Fatal(err)
	}
	defer runtime.Close(context.Background())
	resourcesResponse := request(http.MethodGet, "/resources", nil, "")
	var resourcesEnvelope struct {
		Data struct {
			Resources []struct {
				ID       string `json:"id"`
				Provider string `json:"provider"`
			} `json:"resources"`
		} `json:"data"`
	}
	if resourcesResponse.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resourcesResponse.Body)
		_ = resourcesResponse.Body.Close()
		t.Fatalf("resources after restart status = %d, body=%s", resourcesResponse.StatusCode, body)
	}
	if err := json.NewDecoder(resourcesResponse.Body).Decode(&resourcesEnvelope); err != nil {
		_ = resourcesResponse.Body.Close()
		t.Fatal(err)
	}
	_ = resourcesResponse.Body.Close()
	if len(resourcesEnvelope.Data.Resources) != 1 || resourcesEnvelope.Data.Resources[0].Provider != "local" {
		t.Fatalf("resources after restart = %#v", resourcesEnvelope.Data.Resources)
	}
	fileResponse := request(http.MethodGet, "/resources/"+resourcesEnvelope.Data.Resources[0].ID+"/file", nil, "")
	fileBody, err := io.ReadAll(fileResponse.Body)
	_ = fileResponse.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if fileResponse.StatusCode != http.StatusOK || string(fileBody) != "qisitv-local-resource" {
		t.Fatalf("local resource body after restart: status=%d body=%q", fileResponse.StatusCode, fileBody)
	}
	projectsResponse := request(http.MethodGet, "/projects", nil, "")
	var projectsEnvelope struct {
		Data struct {
			Projects []struct {
				Project struct {
					Name string `json:"name"`
				} `json:"project"`
			} `json:"projects"`
		} `json:"data"`
	}
	if projectsResponse.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(projectsResponse.Body)
		_ = projectsResponse.Body.Close()
		t.Fatalf("projects after restart status = %d, body=%s", projectsResponse.StatusCode, body)
	}
	if err := json.NewDecoder(projectsResponse.Body).Decode(&projectsEnvelope); err != nil {
		_ = projectsResponse.Body.Close()
		t.Fatal(err)
	}
	_ = projectsResponse.Body.Close()
	if len(projectsEnvelope.Data.Projects) != 1 || projectsEnvelope.Data.Projects[0].Project.Name != "本地验收项目" {
		t.Fatalf("projects after restart = %#v", projectsEnvelope.Data)
	}
}

func TestRuntimeProfilePlumbsSingleProcessTaskLease(t *testing.T) {
	t.Run("desktop enables single process", func(t *testing.T) {
		rt, err := Open(context.Background(), Config{
			Profile:         ProfileDesktop,
			DataDir:         t.TempDir(),
			ListenAddr:      "127.0.0.1:0",
			AutoMigrate:     true,
			ShutdownTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = rt.Close(ctx)
		})
		if !rt.repo.SingleProcess() {
			t.Fatal("ProfileDesktop must enable SingleProcess task lease mode")
		}
		if err := rt.db.Create(&model.Task{ID: "desktop-expired", UserID: "local", Status: model.TaskStatusQueued}).Error; err != nil {
			t.Fatal(err)
		}
		claimed, err := rt.repo.ClaimNextTask("desktop-owner", time.Minute)
		if err != nil || claimed == nil {
			t.Fatalf("claim desktop task: %+v %v", claimed, err)
		}
		if err := rt.db.Model(&model.Task{}).Where("id = ?", claimed.ID).Update("lease_expires_at", time.Now().Add(-time.Minute)).Error; err != nil {
			t.Fatal(err)
		}
		claimed.Status = model.TaskStatusSucceeded
		if err := rt.repo.SaveTaskCompletion(claimed, model.TaskStatusRunning, nil); err != nil {
			t.Fatalf("ProfileDesktop SaveTaskCompletion on expired own lease failed: %v", err)
		}
	})

	t.Run("server keeps multi-worker default", func(t *testing.T) {
		rt, err := Open(context.Background(), Config{
			Profile:         ProfileServer,
			DataDir:         t.TempDir(),
			ListenAddr:      "127.0.0.1:0",
			AutoMigrate:     true,
			ShutdownTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = rt.Close(ctx)
		})
		if rt.repo.SingleProcess() {
			t.Fatal("ProfileServer must keep SingleProcess disabled")
		}
		if err := rt.db.Create(&model.Task{ID: "server-expired", UserID: "local", Status: model.TaskStatusQueued}).Error; err != nil {
			t.Fatal(err)
		}
		claimed, err := rt.repo.ClaimNextTask("server-owner", time.Minute)
		if err != nil || claimed == nil {
			t.Fatalf("claim server task: %+v %v", claimed, err)
		}
		if err := rt.db.Model(&model.Task{}).Where("id = ?", claimed.ID).Update("lease_expires_at", time.Now().Add(-time.Minute)).Error; err != nil {
			t.Fatal(err)
		}
		claimed.Status = model.TaskStatusSucceeded
		if err := rt.repo.SaveTaskCompletion(claimed, model.TaskStatusRunning, nil); !errors.Is(err, repository.ErrTaskStateConflict) {
			t.Fatalf("ProfileServer SaveTaskCompletion on expired lease err=%v, want ErrTaskStateConflict", err)
		}
	})
}
