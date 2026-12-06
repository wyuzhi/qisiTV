package operations

import (
	"encoding/json"
	"strings"

	"infinite-canvas/backend/internal/creativebible"
)

func registerCreativeBibleOps(r *Registry) {
	r.Register(Op{
		AssistantCanvas: true,
		ReadOnly:        true,
		ReplaySafe:      true,
		ID:              "project.bible.get",
		Summary:         "读取当前项目或画布共享的创作设定集（角色外观、画风、色彩、场景、镜头规范与创作禁忌）",
		Scope:           ScopeCanvas,
		Params: json.RawMessage(`{"type":"object","properties":{` +
			`"canvasId":{"type":"string","description":"当前画布 ID（自动解析所属项目的共享设定集）"},` +
			`"projectId":{"type":"string","description":"可选项目 ID（未传 canvasId 时使用）"}` +
			`}}`),
		Handler: opCreativeBibleGet,
	})
	r.Register(Op{
		AssistantCanvas: true,
		ReplaySafe:      true,
		ID:              "project.bible.update",
		Summary:         "创建或局部更新当前项目/画布的创作设定集（支持 expectedRevision 防覆盖；内置助手与外部 MCP 共享）",
		Scope:           ScopeCanvas,
		Params: json.RawMessage(`{"type":"object","properties":{` +
			`"canvasId":{"type":"string","description":"当前画布 ID（自动写入所属项目的共享设定集）"},` +
			`"projectId":{"type":"string","description":"可选项目 ID（未传 canvasId 时使用）"},` +
			`"expectedRevision":{"type":"integer","minimum":0,"description":"期望版本号，首次写入可传 0"},` +
			`"title":{"type":"string"},` +
			`"logline":{"type":"string"},` +
			`"visualStyle":{"type":"string"},` +
			`"colorPalette":{"type":"string"},` +
			`"cameraRules":{"type":"string"},` +
			`"taboos":{"type":"string"},` +
			`"characters":{"type":"array","items":{"type":"object","properties":{"id":{"type":"string"},"name":{"type":"string"},"appearance":{"type":"string"},"wardrobe":{"type":"string"},"voice":{"type":"string"},"notes":{"type":"string"},"referenceNodeId":{"type":"string"},"referenceAssetId":{"type":"string"}},"required":["name"]}},` +
			`"locations":{"type":"array","items":{"type":"object","properties":{"id":{"type":"string"},"name":{"type":"string"},"description":{"type":"string"},"lighting":{"type":"string"},"notes":{"type":"string"},"referenceNodeId":{"type":"string"},"referenceAssetId":{"type":"string"}},"required":["name"]}},` +
			`"productionPolicy":{"type":"object","description":"整剧模型分工锁定、一手母图铁律与多人空间调度规则","properties":{"primaryVideoModel":{"type":"string","description":"本剧锁定的主力视频模型键"},"draftVideoModel":{"type":"string","description":"低价试片/过场视频模型键"},"imageModel":{"type":"string","description":"定妆与首帧图片模型键"},"audioModel":{"type":"string","description":"旁白/配乐音频模型键"},"auxiliaryNotes":{"type":"string","description":"高光特写、12s双镜或首尾帧转场辅助模型说明"},"firstHandAnchorsOnly":{"type":"boolean","description":"是否强制仅挂一手角色/场景母图，禁止链式二次参考"},"stagingRules":{"type":"string","description":"双角色/多角色180度轴线、左右屏站位、主光方位与反应先后规则"}}},` +
			`"locked":{"type":"boolean","description":"是否定稿锁定（锁定后内置助手只读遵守，不可再修改）"},` +
			`"lockNote":{"type":"string"}` +
			`}}`),
		Handler: opCreativeBibleUpdate,
	})
}

func resolveBibleScopeFromOp(ctx *Context, canvasID, projectID string) (string, string, error) {
	db := ctx.DB()
	if db == nil {
		return "", "", Unsupported("bible_unavailable", "当前工作区暂不支持创作设定集")
	}
	cleanCanvas := strings.TrimSpace(canvasID)
	cleanProject := strings.TrimSpace(projectID)
	if cleanCanvas != "" {
		// Verify canvas ownership through Domain (respects assistant turn scope too).
		if _, err := ctx.Domain.UserCanvasProject(ctx.UserID, cleanCanvas); err != nil {
			return "", "", mapDomainError(err)
		}
		scopeKind, scopeID, err := creativebible.ResolveScopeForCanvas(db, ctx.UserID, cleanCanvas)
		if err != nil {
			return "", "", mapDomainError(err)
		}
		return scopeKind, scopeID, nil
	}
	if cleanProject != "" {
		if err := creativebible.VerifyProjectOwnership(db, ctx.UserID, cleanProject); err != nil {
			return "", "", mapDomainError(err)
		}
		return creativebible.ScopeProject, cleanProject, nil
	}
	return "", "", InvalidArg("invalid_params", "canvasId 或 projectId 至少填写一项")
}

func opCreativeBibleGet(ctx *Context, raw json.RawMessage) (any, error) {
	var args struct {
		CanvasID  string `json:"canvasId"`
		ProjectID string `json:"projectId"`
	}
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	var bible creativebible.Bible
	if cleanCanvas := strings.TrimSpace(args.CanvasID); cleanCanvas != "" {
		if _, err := ctx.Domain.UserCanvasProject(ctx.UserID, cleanCanvas); err != nil {
			return nil, mapDomainError(err)
		}
		db := ctx.DB()
		if db == nil {
			return nil, Unsupported("bible_unavailable", "当前工作区暂不支持创作设定集")
		}
		var getErr error
		bible, getErr = creativebible.GetForCanvas(db, ctx.UserID, cleanCanvas)
		if getErr != nil {
			return nil, mapDomainError(getErr)
		}
	} else {
		scopeKind, scopeID, err := resolveBibleScopeFromOp(ctx, args.CanvasID, args.ProjectID)
		if err != nil {
			return nil, err
		}
		var getErr error
		bible, getErr = creativebible.Get(ctx.DB(), ctx.UserID, scopeKind, scopeID)
		if getErr != nil {
			return nil, mapDomainError(getErr)
		}
	}
	return map[string]any{
		"bible":  bible,
		"digest": creativebible.FormatDigest(bible),
		"empty":  bible.IsEmpty(),
	}, nil
}

func opCreativeBibleUpdate(ctx *Context, raw json.RawMessage) (any, error) {
	var args struct {
		CanvasID         string                          `json:"canvasId"`
		ProjectID        string                          `json:"projectId"`
		ExpectedRevision *int64                          `json:"expectedRevision"`
		Title            *string                         `json:"title"`
		Logline          *string                         `json:"logline"`
		VisualStyle      *string                         `json:"visualStyle"`
		ColorPalette     *string                         `json:"colorPalette"`
		CameraRules      *string                         `json:"cameraRules"`
		Taboos           *string                         `json:"taboos"`
		Characters       *[]creativebible.CharacterEntry       `json:"characters"`
		Locations        *[]creativebible.LocationEntry        `json:"locations"`
		ProductionPolicy *creativebible.ProductionPolicyUpdate `json:"productionPolicy"`
		Locked           *bool                                 `json:"locked"`
		LockNote         *string                         `json:"lockNote"`
	}
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	input := creativebible.UpdateInput{
		ExpectedRevision: args.ExpectedRevision,
		Title:            args.Title,
		Logline:          args.Logline,
		VisualStyle:      args.VisualStyle,
		ColorPalette:     args.ColorPalette,
		CameraRules:      args.CameraRules,
		Taboos:           args.Taboos,
		Characters:       args.Characters,
		Locations:        args.Locations,
		ProductionPolicy: args.ProductionPolicy,
		Locked:           args.Locked,
		LockNote:         args.LockNote,
		EnforceLock:      ctx.Caller.Kind != CallerManual,
	}
	var saved creativebible.Bible
	if cleanCanvas := strings.TrimSpace(args.CanvasID); cleanCanvas != "" {
		if _, err := ctx.Domain.UserCanvasProject(ctx.UserID, cleanCanvas); err != nil {
			return nil, mapDomainError(err)
		}
		db := ctx.DB()
		if db == nil {
			return nil, Unsupported("bible_unavailable", "当前工作区暂不支持创作设定集")
		}
		var saveErr error
		saved, saveErr = creativebible.SaveForCanvas(db, ctx.UserID, cleanCanvas, input)
		if saveErr != nil {
			return nil, mapDomainError(saveErr)
		}
	} else {
		scopeKind, scopeID, err := resolveBibleScopeFromOp(ctx, args.CanvasID, args.ProjectID)
		if err != nil {
			return nil, err
		}
		var saveErr error
		saved, saveErr = creativebible.Save(ctx.DB(), ctx.UserID, scopeKind, scopeID, input)
		if saveErr != nil {
			return nil, mapDomainError(saveErr)
		}
	}
	return map[string]any{
		"bible":  saved,
		"digest": creativebible.FormatDigest(saved),
		"empty":  saved.IsEmpty(),
	}, nil
}

// creativeBibleDigestForCanvas returns a compact digest string when the canvas
// (or its owning project) has a non-empty Creative Bible, or "" otherwise.
func creativeBibleDigestForCanvas(ctx *Context, canvasID string) string {
	db := ctx.DB()
	if db == nil {
		return ""
	}
	bible, err := creativebible.GetForCanvas(db, ctx.UserID, canvasID)
	if err != nil {
		return ""
	}
	return creativebible.FormatDigest(bible)
}
