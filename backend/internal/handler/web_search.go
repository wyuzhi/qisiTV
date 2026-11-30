package handler

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"

	"qisitv/backend/internal/app"
	"qisitv/backend/internal/kernel"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/modelcatalog"
	"qisitv/backend/internal/operations"
	"qisitv/backend/internal/plugins"
	"qisitv/backend/internal/skills"
	"qisitv/backend/internal/websearch"
	"qisitv/backend/internal/workspace"
)

type webSearchRouteService interface {
	beefTVConnections
	ownerCredentialDirs
}

// RegisterWebSearchRoutes exposes local workspace web-search settings and live
// connectivity test endpoints. Raw API keys are never returned on GET/PUT.
func RegisterWebSearchRoutes(r *gin.RouterGroup, svc webSearchRouteService, ws *websearch.Service) {
	guardLocal := func(c *gin.Context, action string) bool {
		if _, external := externalBusiness(c); external || strings.TrimSpace(c.GetHeader("X-Beeftv-Client")) != "" {
			fail(c, http.StatusForbidden, kernel.BadAuthRequest("外部客户端不允许"+action+"联网搜索设置"))
			return false
		}
		if !isLoopbackRequest(c.Request) {
			fail(c, http.StatusForbidden, kernel.BadAuthRequest("联网搜索设置仅允许本机工作区"+action))
			return false
		}
		if _, err := workspaceForLocalRequest(c, svc); err != nil {
			fail(c, http.StatusUnauthorized, err)
			return false
		}
		return true
	}

	r.GET("/workspace/web-search-config", func(c *gin.Context) {
		if !guardLocal(c, "访问") {
			return
		}
		if ws == nil {
			fail(c, http.StatusServiceUnavailable, kernel.BadAuthRequest("联网搜索服务未初始化"))
			return
		}
		cfg, err := ws.PublicConfig()
		if err != nil {
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, cfg)
	})

	r.PUT("/workspace/web-search-config", func(c *gin.Context) {
		if !guardLocal(c, "修改") {
			return
		}
		if ws == nil {
			fail(c, http.StatusServiceUnavailable, kernel.BadAuthRequest("联网搜索服务未初始化"))
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10)
		var input websearch.UpdateInput
		if err := c.ShouldBindJSON(&input); err != nil {
			fail(c, http.StatusBadRequest, kernel.BadAuthRequest("联网搜索设置格式无效"))
			return
		}
		cfg, err := ws.Save(input)
		if err != nil {
			fail(c, http.StatusBadRequest, kernel.BadAuthRequest(err.Error()))
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, cfg)
	})

	r.POST("/workspace/web-search-config/test", func(c *gin.Context) {
		if !guardLocal(c, "测试") {
			return
		}
		if ws == nil {
			fail(c, http.StatusServiceUnavailable, kernel.BadAuthRequest("联网搜索服务未初始化"))
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10)
		var input websearch.TestInput
		if err := c.ShouldBindJSON(&input); err != nil && !errors.Is(err, io.EOF) {
			fail(c, http.StatusBadRequest, kernel.BadAuthRequest("联网搜索测试参数格式无效"))
			return
		}
		res, err := ws.Test(c.Request.Context(), input)
		if err != nil {
			if wsErr := websearch.AsError(err); wsErr != nil {
				c.JSON(wsErr.Status, gin.H{"code": wsErr.Status, "reason": wsErr.Reason, "msg": wsErr.Message})
				return
			}
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, res)
	})
}

type ecosystemHostAdapter struct {
	svc  CanvasAPIService
	deps RuntimeDependencies
}

func newEcosystemHostAdapter(svc CanvasAPIService, deps RuntimeDependencies) operations.EcosystemHost {
	if svc == nil {
		return nil
	}
	return ecosystemHostAdapter{svc: svc, deps: deps}
}

func (a ecosystemHostAdapter) providerConfig() ProviderConfig {
	if a.deps.ProviderConfig != nil {
		return a.deps.ProviderConfig
	}
	return a.svc
}

func (a ecosystemHostAdapter) LoadEffectiveModelConfig() (workspace.EffectiveModelConfig, workspace.ConfigHealth, error) {
	if versioned, ok := a.providerConfig().(VersionedProviderConfig); ok {
		return versioned.LoadEffectiveModelConfig()
	}
	raw, err := a.providerConfig().ReadLocalModelConfig()
	if err != nil {
		return workspace.EffectiveModelConfig{}, "", err
	}
	cfg := map[string]any{}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &cfg)
	}
	return workspace.EffectiveModelConfig{Config: cfg, Revision: 1}, "", nil
}

func (a ecosystemHostAdapter) SaveLocalModelConfigRevision(raw []byte, expectedRevision int64) (int64, error) {
	if versioned, ok := a.providerConfig().(VersionedProviderConfig); ok {
		return versioned.SaveLocalModelConfigRevision(raw, expectedRevision)
	}
	if err := a.providerConfig().SaveLocalModelConfig(raw); err != nil {
		return 0, err
	}
	return expectedRevision + 1, nil
}

func (a ecosystemHostAdapter) Plugins() *plugins.Service {
	return a.svc.PluginDomain()
}

func (a ecosystemHostAdapter) Skills() *skills.Service {
	return a.svc.SkillsDomain()
}

func (a ecosystemHostAdapter) ProbeChannelModels(ctx context.Context, userID string, req operations.EcosystemModelProbeRequest) ([]modelcatalog.ChannelModelCatalogItem, error) {
	actor := &model.User{ID: userID}
	return a.svc.FetchChannelModelCatalog(ctx, actor, app.ChannelModelsRequest{
		ChannelID: req.ChannelID,
		BaseURL:   req.BaseURL,
		APIKey:    req.APIKey,
		APIFormat: req.APIFormat,
	})
}
