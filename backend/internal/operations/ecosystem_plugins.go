package operations

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"infinite-canvas/backend/internal/generation"
	"infinite-canvas/backend/internal/plugins"
	"infinite-canvas/backend/internal/protocol"
	"infinite-canvas/backend/internal/skills"
)

type pluginProtocolInstallArgs struct {
	Manifest json.RawMessage `json:"manifest"`
	FileName string          `json:"fileName,omitempty"`
	Readme   string          `json:"readme,omitempty"`
}

type pluginInstallArgs struct {
	Source   string `json:"source"`
	Registry string `json:"registry,omitempty"`
}

type skillMarketInstallArgs struct {
	SkillID   string `json:"skillId"`
	ReleaseID string `json:"releaseId"`
}

type skillGitHubInstallArgs struct {
	URL        string `json:"url"`
	Ref        string `json:"ref,omitempty"`
	Subdir     string `json:"subdir,omitempty"`
	Tag        string `json:"tag,omitempty"`
	AutoUpdate bool   `json:"autoUpdate,omitempty"`
}

var customPluginIDPattern = regexp.MustCompile(`^custom-[a-z0-9][a-z0-9-]{1,60}$`)

func decodeManifestRaw(raw json.RawMessage) ([]byte, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, InvalidArg("manifest_required", "必须提供插件 manifest JSON")
	}
	if trimmed[0] == '"' {
		var text string
		if err := json.Unmarshal(trimmed, &text); err != nil {
			return nil, InvalidArg("manifest_invalid", "manifest 字符串格式无效")
		}
		trimmed = bytes.TrimSpace([]byte(text))
	}
	if len(trimmed) == 0 || len(trimmed) > protocol.PluginManifestMaxBytes || !json.Valid(trimmed) {
		return nil, InvalidArg("manifest_invalid", "manifest 必须是合法且不超过 512KB 的 JSON 对象")
	}
	return trimmed, nil
}

func extractProtocolManifestIdentity(raw json.RawMessage) ([]byte, string, string, error) {
	manifestBytes, err := decodeManifestRaw(raw)
	if err != nil {
		return nil, "", "", err
	}
	var manifest protocol.Manifest
	if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
		return nil, "", "", InvalidArg("manifest_invalid", "解析插件 manifest 失败："+err.Error())
	}
	id := strings.TrimSpace(manifest.Metadata.ID)
	if id == "" {
		return nil, "", "", InvalidArg("manifest_invalid", "插件 manifest 缺少 id 字段")
	}
	return manifestBytes, id, strings.TrimSpace(manifest.Metadata.Name), nil
}

func packDeclarativePluginZip(manifestBytes []byte, readme string) ([]byte, error) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create("manifest.json")
	if err != nil {
		return nil, err
	}
	if _, err := w.Write(manifestBytes); err != nil {
		return nil, err
	}
	if trimmed := strings.TrimSpace(readme); trimmed != "" {
		rw, err := zw.Create("README.md")
		if err != nil {
			return nil, err
		}
		if _, err := rw.Write([]byte(trimmed)); err != nil {
			return nil, err
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func registerEcosystemPluginAndSkillOps(r *Registry) {
	r.Register(Op{
		ID:              "plugin.catalog",
		Category:        "workspace",
		Summary:         "查看已安装的协议插件与扩展插件包",
		ReadOnly:        true,
		AssistantCanvas: true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"q": {"type": "string", "description": "按 ID、名称或描述过滤"}
			},
			"additionalProperties": false
		}`),
		Handler: func(ctx *Context, raw json.RawMessage) (any, error) {
			if ctx.Ecosystem == nil || ctx.Ecosystem.Plugins() == nil {
				return nil, Unsupported("plugin_unavailable", "插件中心未初始化")
			}
			var args struct {
				Query string `json:"q"`
			}
			if err := decodeParams(raw, &args); err != nil {
				return nil, err
			}
			needle := strings.ToLower(strings.TrimSpace(args.Query))
			views := ctx.Ecosystem.Plugins().List()
			items := make([]map[string]any, 0, len(views))
			for _, v := range views {
				if needle != "" &&
					!strings.Contains(strings.ToLower(v.Manifest.ID), needle) &&
					!strings.Contains(strings.ToLower(v.Manifest.Name), needle) &&
					!strings.Contains(strings.ToLower(v.Manifest.Description), needle) {
					continue
				}
				providers := make([]map[string]any, 0, len(v.Manifest.Contributes.Providers))
				for _, p := range v.Manifest.Contributes.Providers {
					providers = append(providers, map[string]any{
						"id":           p.ID,
						"label":        p.Label,
						"capabilities": p.Capabilities,
						"baseUrl":      p.BaseURL,
					})
				}
				items = append(items, map[string]any{
					"id":          v.Manifest.ID,
					"name":        v.Manifest.Name,
					"version":     v.Manifest.Version,
					"description": v.Manifest.Description,
					"source":      v.Source,
					"status":      v.Status,
					"enabled":     v.Status == plugins.StatusEnabled,
					"providers":   providers,
				})
			}
			return map[string]any{"plugins": items, "total": len(items)}, nil
		},
	})

	r.Register(Op{
		ID:              "plugin.market.search",
		Category:        "workspace",
		Summary:         "搜索 BeefTV 插件市场与精选社区插件包",
		ReadOnly:        true,
		AssistantCanvas: true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"q": {"type": "string", "description": "搜索关键词"},
				"registry": {"type": "string", "description": "可选下载源（默认 npmmirror）"}
			},
			"additionalProperties": false
		}`),
		Handler: func(ctx *Context, raw json.RawMessage) (any, error) {
			if ctx.Ecosystem == nil || ctx.Ecosystem.Plugins() == nil {
				return nil, Unsupported("plugin_unavailable", "插件中心未初始化")
			}
			var args struct {
				Query    string `json:"q"`
				Registry string `json:"registry"`
			}
			if err := decodeParams(raw, &args); err != nil {
				return nil, err
			}
			items, err := ctx.Ecosystem.Plugins().SearchMarket(ctx.Context, strings.TrimSpace(args.Query), strings.TrimSpace(args.Registry))
			if err != nil {
				return nil, mapDomainError(err)
			}
			return map[string]any{"plugins": items, "total": len(items)}, nil
		},
	})

	r.Register(Op{
		ID:              "plugin.protocol.validate",
		Category:        "workspace",
		Summary:         "离线校验声明式协议插件 manifest.json（beeftv.plugin/v2），不发请求不落盘",
		ReadOnly:        true,
		AssistantCanvas: true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"manifest": {"description": "beeftv.plugin/v2 manifest JSON 对象或字符串"}
			},
			"required": ["manifest"],
			"additionalProperties": false
		}`),
		Handler: opPluginProtocolValidate,
	})

	r.Register(Op{
		ID:              "plugin.protocol.try",
		Category:        "workspace",
		Summary:         "离线试跑声明式协议插件，预览最终构造出的 HTTP Method/URL/Headers/Body/Auth，核对是否与第三方 API 文档一致",
		ReadOnly:        true,
		AssistantCanvas: true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"manifest": {"description": "beeftv.plugin/v2 manifest JSON 对象或字符串"},
				"interfaceId": {"type": "string", "description": "多接口插件时指定 providers[].id"},
				"model": {"type": "string", "description": "测试模型 ID，默认 test-model"},
				"prompt": {"type": "string", "description": "测试提示词"},
				"baseUrl": {"type": "string", "description": "可选覆盖 baseUrl"},
				"options": {"type": "object", "description": "可选 providerOptions 参数对象"}
			},
			"required": ["manifest"],
			"additionalProperties": false
		}`),
		Handler: opPluginProtocolTry,
	})

	r.Register(Op{
		ID:              "plugin.protocol.install",
		Category:        "workspace",
		Summary:         "将已校验的自定义声明式协议插件打包安装到工作区并立即热加载生效（要求 ID 以 custom- 开头，升级保留；内置助手需用户确认）",
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		ReplaySafe:      true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"manifest": {"description": "已通过 plugin.protocol.validate/try 校验的 beeftv.plugin/v2 manifest JSON 对象或字符串"},
				"fileName": {"type": "string", "description": "可选包文件名（默认 <id>.beeftv-plugin）"},
				"readme": {"type": "string", "description": "可选 README.md 说明文档"}
			},
			"required": ["manifest"],
			"additionalProperties": false
		}`),
		Handler: opPluginProtocolInstall,
	})

	r.Register(Op{
		ID:              "plugin.install",
		Category:        "workspace",
		Summary:         "从 BeefTV 插件市场、npm 包名或 github:owner/repo 安装社区插件包（升级保留；内置助手需用户确认）",
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		ReplaySafe:      true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"source": {"type": "string", "description": "市场插件 ID、npm 包名、github:owner/repo 或远程 .tgz 地址"},
				"registry": {"type": "string", "description": "可选 npm 源（默认 npmmirror）"}
			},
			"required": ["source"],
			"additionalProperties": false
		}`),
		Handler: func(ctx *Context, raw json.RawMessage) (any, error) {
			if ctx.Ecosystem == nil || ctx.Ecosystem.Plugins() == nil {
				return nil, Unsupported("plugin_unavailable", "插件中心未初始化")
			}
			var args pluginInstallArgs
			if err := decodeParams(raw, &args); err != nil {
				return nil, err
			}
			source := strings.TrimSpace(args.Source)
			if source == "" {
				return nil, InvalidArg("source_required", "插件安装来源不能为空")
			}
			if err := requireAndConsumeEcosystemApproval(ctx, "plugin.install", raw); err != nil {
				return nil, err
			}
			view, err := ctx.Ecosystem.Plugins().InstallPackageContext(ctx.Context, source, strings.TrimSpace(args.Registry))
			if err != nil {
				return nil, mapDomainError(err)
			}
			return map[string]any{"plugin": view}, nil
		},
	})

	r.Register(Op{
		ID:              "skill.market.install",
		Category:        "workspace",
		Summary:         "从 BeefTV 技能市场安装指定版本技能到当前工作区（升级保留；内置助手需用户确认）",
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		ReplaySafe:      true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"skillId": {"type": "string", "description": "技能市场 ID"},
				"releaseId": {"type": "string", "description": "发布版本 ID"}
			},
			"required": ["skillId", "releaseId"],
			"additionalProperties": false
		}`),
		Handler: func(ctx *Context, raw json.RawMessage) (any, error) {
			if ctx.Ecosystem == nil || ctx.Ecosystem.Skills() == nil {
				return nil, Unsupported("skill_unavailable", "技能服务未初始化")
			}
			var args skillMarketInstallArgs
			if err := decodeParams(raw, &args); err != nil {
				return nil, err
			}
			if strings.TrimSpace(args.SkillID) == "" || strings.TrimSpace(args.ReleaseID) == "" {
				return nil, InvalidArg("invalid_params", "skillId 和 releaseId 必填")
			}
			if err := requireAndConsumeEcosystemApproval(ctx, "skill.market.install", raw); err != nil {
				return nil, err
			}
			item, err := ctx.Ecosystem.Skills().InstallMarket(ctx.Context, ctx.UserID, strings.TrimSpace(args.SkillID), strings.TrimSpace(args.ReleaseID))
			if err != nil {
				return nil, mapSkillMarketError(err)
			}
			return map[string]any{"skill": item}, nil
		},
	})

	r.Register(Op{
		ID:              "skill.github.install",
		Category:        "workspace",
		Summary:         "从 GitHub 仓库安装技能到当前工作区（升级保留；内置助手需用户确认）",
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		ReplaySafe:      true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"url": {"type": "string", "description": "GitHub 仓库或子目录链接"},
				"ref": {"type": "string", "description": "可选分支或 tag"},
				"subdir": {"type": "string", "description": "可选子目录路径"},
				"tag": {"type": "string", "description": "可选技能分类标签"},
				"autoUpdate": {"type": "boolean", "description": "是否自动同步更新"}
			},
			"required": ["url"],
			"additionalProperties": false
		}`),
		Handler: func(ctx *Context, raw json.RawMessage) (any, error) {
			if ctx.Ecosystem == nil || ctx.Ecosystem.Skills() == nil {
				return nil, Unsupported("skill_unavailable", "技能服务未初始化")
			}
			var args skillGitHubInstallArgs
			if err := decodeParams(raw, &args); err != nil {
				return nil, err
			}
			if strings.TrimSpace(args.URL) == "" {
				return nil, InvalidArg("url_required", "GitHub 仓库地址不能为空")
			}
			if err := requireAndConsumeEcosystemApproval(ctx, "skill.github.install", raw); err != nil {
				return nil, err
			}
			item, err := ctx.Ecosystem.Skills().InstallGitHubSkill(ctx.UserID, skills.SkillGitHubInstallRequest{
				URL:        strings.TrimSpace(args.URL),
				Ref:        strings.TrimSpace(args.Ref),
				Subdir:     strings.TrimSpace(args.Subdir),
				Tag:        strings.TrimSpace(args.Tag),
				IsPrivate:  true,
				AutoUpdate: args.AutoUpdate,
			})
			if err != nil {
				return nil, mapDomainError(err)
			}
			return map[string]any{"skill": item}, nil
		},
	})
}

func opPluginProtocolValidate(_ *Context, raw json.RawMessage) (any, error) {
	var args struct {
		Manifest json.RawMessage `json:"manifest"`
	}
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	manifestBytes, err := decodeManifestRaw(args.Manifest)
	if err != nil {
		return nil, err
	}
	var manifest protocol.Manifest
	if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
		return nil, InvalidArg("manifest_invalid", "manifest 不是合法 JSON："+err.Error())
	}
	if err := protocol.ValidateManifest(manifest); err != nil {
		return nil, InvalidArg("manifest_invalid", "协议清单校验失败："+err.Error())
	}
	adapters, err := protocol.LoadInstalledProviders(manifestBytes)
	if err != nil {
		return nil, InvalidArg("manifest_invalid", "加载协议定义失败："+err.Error())
	}
	interfaces := make([]map[string]any, 0, len(adapters))
	for i, adapter := range adapters {
		meta := adapter.Metadata()
		caps := make([]string, 0, len(meta.Categories))
		for _, c := range meta.Categories {
			caps = append(caps, string(c))
		}
		entry := map[string]any{
			"id":           meta.ID,
			"label":        meta.Name,
			"capabilities": caps,
			"create":       meta.Create,
			"poll":         meta.Poll,
		}
		if i < len(manifest.Contributes.Providers) {
			p := manifest.Contributes.Providers[i]
			entry["label"] = p.Label
			entry["baseUrl"] = p.BaseURL
		}
		interfaces = append(interfaces, entry)
	}
	return map[string]any{
		"ok":         true,
		"id":         manifest.Metadata.ID,
		"version":    manifest.Metadata.Version,
		"interfaces": interfaces,
	}, nil
}

func validateCustomProtocolManifest(raw json.RawMessage) ([]byte, protocol.Manifest, error) {
	manifestBytes, manifestID, _, err := extractProtocolManifestIdentity(raw)
	if err != nil {
		return nil, protocol.Manifest{}, err
	}
	if !customPluginIDPattern.MatchString(manifestID) {
		return nil, protocol.Manifest{}, InvalidArg("custom_plugin_id_required", "自定义协议插件 ID 必须以 custom- 开头且仅含小写字母、数字和连字符（例如 custom-acme-video），避免与官方插件冲突")
	}
	var manifest protocol.Manifest
	if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
		return nil, protocol.Manifest{}, InvalidArg("manifest_invalid", "manifest 解析失败："+err.Error())
	}
	if err := protocol.ValidateManifest(manifest); err != nil {
		return nil, protocol.Manifest{}, InvalidArg("manifest_invalid", "协议清单校验失败："+err.Error())
	}
	for _, p := range manifest.Contributes.Providers {
		if strings.TrimSpace(p.Module) != "" {
			return nil, protocol.Manifest{}, InvalidArg("module_provider_unsupported", "plugin.protocol.install 仅支持纯声明式 JSON 协议插件，不能声明 JS module 字段")
		}
		pid := strings.TrimSpace(p.ID)
		if !customPluginIDPattern.MatchString(pid) {
			return nil, protocol.Manifest{}, InvalidArg("custom_provider_id_required", fmt.Sprintf("自定义协议插件的 provider id %q 必须以 custom- 开头，避免与官方内置协议冲突", pid))
		}
		for _, alias := range p.LegacyAliases {
			trimmed := strings.TrimSpace(alias)
			if trimmed != "" && !customPluginIDPattern.MatchString(trimmed) {
				return nil, protocol.Manifest{}, InvalidArg("custom_provider_id_required", fmt.Sprintf("自定义协议插件的 legacyAlias %q 必须以 custom- 开头，避免与官方内置协议冲突", trimmed))
			}
		}
	}
	if _, err := protocol.LoadInstalledProviders(manifestBytes); err != nil {
		return nil, protocol.Manifest{}, InvalidArg("manifest_invalid", "协议适配器校验失败："+err.Error())
	}
	return manifestBytes, manifest, nil
}

func redactDryRunHeaders(headers map[string]string) map[string]string {
	if len(headers) == 0 {
		return headers
	}
	out := make(map[string]string, len(headers))
	for k, v := range headers {
		lower := strings.ToLower(strings.TrimSpace(k))
		if lower == "authorization" || strings.Contains(lower, "key") || strings.Contains(lower, "token") || strings.Contains(lower, "secret") {
			out[k] = "[redacted]"
		} else {
			out[k] = v
		}
	}
	return out
}

func opPluginProtocolTry(_ *Context, raw json.RawMessage) (any, error) {
	var args struct {
		Manifest    json.RawMessage `json:"manifest"`
		InterfaceID string          `json:"interfaceId,omitempty"`
		Model       string          `json:"model,omitempty"`
		Prompt      string          `json:"prompt,omitempty"`
		BaseURL     string          `json:"baseUrl,omitempty"`
		Options     map[string]any  `json:"options,omitempty"`
	}
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	manifestBytes, err := decodeManifestRaw(args.Manifest)
	if err != nil {
		return nil, err
	}
	var manifest protocol.Manifest
	if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
		return nil, InvalidArg("manifest_invalid", "manifest 不是合法 JSON："+err.Error())
	}
	adapters, err := protocol.LoadInstalledProviders(manifestBytes)
	if err != nil {
		return nil, InvalidArg("manifest_invalid", "协议校验失败："+err.Error())
	}
	var adapter protocol.Adapter
	var provider protocol.ManifestProvider
	targetID := strings.TrimSpace(args.InterfaceID)
	for i, cand := range adapters {
		if (targetID == "" && len(adapters) == 1) || cand.Metadata().ID == targetID {
			adapter = cand
			if i < len(manifest.Contributes.Providers) {
				provider = manifest.Contributes.Providers[i]
			}
			break
		}
	}
	if adapter == nil {
		return nil, InvalidArg("interface_not_found", "未找到目标接口，多接口插件请指定 interfaceId")
	}
	if strings.TrimSpace(provider.Module) != "" {
		return nil, InvalidArg("module_provider_unsupported", "该接口依赖 JS 模块实现，不能离线试跑")
	}
	capKind := protocol.CapabilityText
	if cats := adapter.Metadata().Categories; len(cats) > 0 {
		capKind = cats[0]
	}
	modelID := strings.TrimSpace(args.Model)
	if modelID == "" {
		modelID = "test-model"
	}
	prompt := strings.TrimSpace(args.Prompt)
	if prompt == "" {
		prompt = "test prompt"
	}
	req := protocol.GenerationRequest{Capability: capKind, Model: modelID, Prompt: prompt}
	if len(args.Options) > 0 {
		req.ProviderOptions = map[string]map[string]any{adapter.Metadata().ID: args.Options}
	}
	spec, err := adapter.BuildCreate(context.Background(), protocol.RequestContext{
		BaseURL: strings.TrimSpace(args.BaseURL),
		Request: req,
	})
	if err != nil {
		return nil, InvalidArg("request_build_failed", "构造请求失败："+err.Error())
	}
	base := strings.TrimSpace(args.BaseURL)
	if base == "" {
		base = provider.BaseURL
	}
	target := spec.Path
	if base != "" {
		if resolved, rErr := generation.ProtocolRequestURL(base, spec); rErr == nil {
			target = resolved
		}
	}
	auth := spec.Auth
	if strings.TrimSpace(auth.Type) == "" {
		auth = provider.Auth
	}
	authDesc := "未声明"
	if strings.TrimSpace(auth.Type) != "" {
		authDesc = fmt.Sprintf("%s（读取配置字段 %s）", auth.Type, auth.Field)
	}
	return map[string]any{
		"interface":   adapter.Metadata().ID,
		"method":      spec.Method,
		"url":         target,
		"contentType": spec.ContentType,
		"headers":     redactDryRunHeaders(spec.Headers),
		"query":       spec.Query,
		"body":        spec.Body,
		"auth":        authDesc,
		"note":        "仅离线构造请求预览，未发出真实网络请求，也未使用密钥。",
	}, nil
}

func opPluginProtocolInstall(ctx *Context, raw json.RawMessage) (any, error) {
	if ctx.Ecosystem == nil || ctx.Ecosystem.Plugins() == nil {
		return nil, Unsupported("plugin_unavailable", "插件中心未初始化")
	}
	var args pluginProtocolInstallArgs
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	manifestBytes, manifest, err := validateCustomProtocolManifest(args.Manifest)
	if err != nil {
		return nil, err
	}
	manifestID := strings.TrimSpace(manifest.Metadata.ID)
	ps := ctx.Ecosystem.Plugins()
	for _, existing := range ps.List() {
		if existing.Manifest.ID == manifestID {
			continue
		}
		for _, ep := range existing.Manifest.Contributes.Providers {
			for _, np := range manifest.Contributes.Providers {
				if strings.EqualFold(ep.ID, np.ID) {
					return nil, Conflict("provider_id_conflict", fmt.Sprintf("协议 provider id %q 已被已安装插件 %q 占用", np.ID, existing.Manifest.ID), nil)
				}
			}
		}
	}
	if err := requireAndConsumeEcosystemApproval(ctx, "plugin.protocol.install", raw); err != nil {
		return nil, err
	}
	zipBytes, err := packDeclarativePluginZip(manifestBytes, args.Readme)
	if err != nil {
		return nil, mapDomainError(err)
	}
	fileName := strings.TrimSpace(args.FileName)
	if fileName == "" {
		fileName = manifestID + protocol.PluginPackageExtension
	}
	view, err := ps.InstallUploaded(ctx.UserID, zipBytes, fileName)
	if err != nil {
		return nil, mapDomainError(err)
	}
	return map[string]any{"plugin": view}, nil
}
