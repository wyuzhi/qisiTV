package operations

import (
	"encoding/json"
	"strings"

	"infinite-canvas/backend/internal/modelcatalog"
)

type ModelCatalogReader interface {
	AgentModelCatalog() (*modelcatalog.CatalogResponse, error)
}

func registerModelCatalogOp(r *Registry) {
	r.Register(Op{AssistantCanvas: true, ID: "model.catalog", Summary: "按类型查询可用模型、参考能力与导演指引（传 model 查单模型完整配置）", ReadOnly: true, Scope: ScopeWorkspaceRead,
		Params: json.RawMessage(`{"type":"object","properties":{"capability":{"type":"string","enum":["text","image","video","audio"]},"capabilities":{"type":"array","items":{"type":"string","enum":["text","image","video","audio"]}},"model":{"type":"string","description":"可选，单模型键查完整配置"}}}`),
		Handler: func(ctx *Context, raw json.RawMessage) (any, error) {
			var args struct {
				Capability   string   `json:"capability"`
				Capabilities []string `json:"capabilities"`
				Model        string   `json:"model"`
			}
			if err := decodeParams(raw, &args); err != nil {
				return nil, err
			}
			if args.Capability != "" && len(args.Capabilities) > 0 {
				return nil, InvalidArg("invalid_capability", "capability 与 capabilities 请选择一种")
			}
			if args.Capability != "" {
				args.Capabilities = []string{args.Capability}
			}
			wanted := map[string]bool{}
			for _, capability := range args.Capabilities {
				switch capability {
				case "text", "image", "video", "audio":
					wanted[capability] = true
				default:
					return nil, InvalidArg("invalid_capability", "请选择 text、image、video 或 audio")
				}
			}
			reader, ok := ctx.Domain.(ModelCatalogReader)
			if !ok {
				return nil, Unsupported("model_catalog_unavailable", "当前工作区无法读取模型目录")
			}
			catalog, err := reader.AgentModelCatalog()
			if err != nil || catalog == nil {
				return catalog, mapDomainError(err)
			}
			all := len(wanted) == 0
			modelFilter := strings.TrimSpace(args.Model)
			detailed := modelFilter != ""
			filtered := modelcatalog.NewCatalogResponse(catalog.Source, nil, nil)
			for _, item := range catalog.Models {
				if (all || wanted[item.Capability]) && matchesModelFilter("", item.Code, item.ID, modelFilter) {
					filtered.Models = append(filtered.Models, item)
				}
			}
			for _, channel := range catalog.Channels {
				models := []modelcatalog.PublicChannelModel{}
				for _, item := range channel.Models {
					if !(all || wanted[item.Capability]) {
						continue
					}
					if !matchesModelFilter(channel.ID, item.ModelKey, item.ID, modelFilter) {
						continue
					}
					// 先从真实能力与价表提炼紧凑的导演选模指引，再清掉冗长的原始价表。
					if item.DirectorGuidance == nil {
						item.DirectorGuidance = modelcatalog.BuildDirectorGuidance(item)
					}
					// Costs reach callers through generation.estimate and proposals;
					// raw price rows would only enlarge every catalog read.
					// VideoPricing stays on direct Go catalog reads (agent-host canvasWriteView strips it for assistants).
					item.Pricing = nil
					models = append(models, item)
				}
				if len(models) > 0 || (all && !detailed && len(channel.Models) == 0) {
					channel.Models = models
					filtered.Channels = append(filtered.Channels, channel)
				}
			}
			if !detailed {
				return modelcatalog.CompactCatalogForList(&filtered, modelcatalog.DefaultAgentCatalogMaxBytes), nil
			}
			return &filtered, nil
		}})
}

func matchesModelFilter(channelID, modelKey, id, filter string) bool {
	if filter == "" {
		return true
	}
	if strings.EqualFold(filter, modelKey) || strings.EqualFold(filter, id) {
		return true
	}
	if channelID != "" && (strings.EqualFold(filter, channelID+"::"+modelKey) || strings.EqualFold(filter, channelID+"::"+id)) {
		return true
	}
	return false
}
