package operations

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"infinite-canvas/backend/internal/mediatools"
)

const imageGridSplitOpTimeout = 45 * time.Second
const canvasGridSplitGap = 96.0

func registerCanvasImageDeriveOps(r *Registry) {
	r.Register(Op{
		AssistantCanvas: true,
		ReplaySafe:      true,
		ID:              "canvas.image.split_grid",
		Category:        "media",
		Summary:         "把画布上的宫格拼图/多视图角色卡（如 2×2、3×3）免费无损拆分为独立图片节点放上画布（供视频首帧或单视角参考使用）",
		Scope:           ScopeCanvas,
		Params: json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{` +
			`"canvasId":{"type":"string"},` +
			`"nodeId":{"type":"string","description":"源图片节点 ID"},` +
			`"expectedRevision":{"type":"integer","minimum":0},` +
			`"rows":{"type":"integer","minimum":1,"maximum":5,"description":"宫格行数（1–5，rows×columns ≥ 2）"},` +
			`"columns":{"type":"integer","minimum":1,"maximum":5,"description":"宫格列数（1–5，rows×columns ≥ 2）"},` +
			`"cells":{"type":"array","items":{"type":"integer","minimum":1,"maximum":25},"minItems":1,"maxItems":25,"description":"可选，只提取指定 1-based 格号（按行优先，如 2×2 里 [1,2] 表示上排两格）；省略则拆全格"},` +
			`"trimBorderPx":{"type":"integer","minimum":0,"maximum":32,"description":"可选，每格四边内缩裁边像素（0–32），用于去掉拼图白边/分割线"},` +
			`"titles":{"type":"array","items":{"type":"string"},"description":"可选自定义图片节点标题列表，按输出顺序对应"}` +
			`},"required":["canvasId","nodeId","expectedRevision","rows","columns"]}`),
		Handler: opCanvasImageSplitGrid,
	})
}

func opCanvasImageSplitGrid(ctx *Context, raw json.RawMessage) (any, error) {
	var args struct {
		CanvasID         string   `json:"canvasId"`
		NodeID           string   `json:"nodeId"`
		ExpectedRevision *int64   `json:"expectedRevision"`
		Rows             int      `json:"rows"`
		Columns          int      `json:"columns"`
		Cells            []int    `json:"cells"`
		TrimBorderPx     int      `json:"trimBorderPx"`
		Titles           []string `json:"titles"`
	}
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	args.CanvasID = strings.TrimSpace(args.CanvasID)
	args.NodeID = strings.TrimSpace(args.NodeID)
	if args.CanvasID == "" || args.NodeID == "" || args.ExpectedRevision == nil || *args.ExpectedRevision < 0 {
		return nil, InvalidArg("invalid_params", "canvasId、nodeId 和 expectedRevision 必填")
	}
	if args.Cells != nil && len(args.Cells) == 0 {
		return nil, InvalidArg("invalid_params", "cells 至少需要包含 1 个格号；若要拆全格请省略该字段")
	}
	normalized, _, err := mediatools.NormalizeImageGridSplitOptions(mediatools.ImageGridSplitOptions{
		Rows:         args.Rows,
		Columns:      args.Columns,
		Cells:        args.Cells,
		TrimBorderPx: args.TrimBorderPx,
	})
	if err != nil {
		return nil, InvalidArg("invalid_params", err.Error())
	}
	if ctx.MediaDeriver == nil {
		return nil, Unsupported("media_derive_unavailable", "当前工作区未启用本地图片拆图能力")
	}

	doc, sourceNode, resourceID, err := resolveOwnedMediaNodeAtRevision(
		ctx, args.CanvasID, args.NodeID, *args.ExpectedRevision,
		"image", "源图片节点不在当前画布", "只能对图片节点执行宫格拆图",
	)
	if err != nil {
		return nil, err
	}

	deriveCtx, cancel := context.WithTimeout(ctx.Context, imageGridSplitOpTimeout)
	defer cancel()
	split, err := ctx.MediaDeriver.SplitImageGrid(deriveCtx, ctx.UserID, resourceID, normalized, ctx.OperationID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	if split == nil || len(split.Cells) == 0 {
		return nil, newError(CodeInternal, "media_derive_empty", "本地拆图未返回有效图片结果", nil)
	}
	if err := verifyTurnOpenBeforeDeriveCommit(ctx, args.CanvasID); err != nil {
		return nil, err
	}

	baseTitle := strings.TrimSpace(digestString(sourceNode, "title"))
	if baseTitle == "" {
		baseTitle = "图片"
	}
	srcX, srcY, srcW, _ := nodeGeometry(sourceNode, "image")

	// Compute compact grid layout matching frontend layoutGridSplitCells (96px gap).
	uniqueRows := make([]int, 0, normalized.Rows)
	uniqueCols := make([]int, 0, normalized.Columns)
	cellSizes := make([][2]float64, len(split.Cells))
	for i, cell := range split.Cells {
		w, h := derivedMediaNodeSize("image", cell.Resource)
		cellSizes[i] = [2]float64{w, h}
		if !slices.Contains(uniqueRows, cell.Row) {
			uniqueRows = append(uniqueRows, cell.Row)
		}
		if !slices.Contains(uniqueCols, cell.Column) {
			uniqueCols = append(uniqueCols, cell.Column)
		}
	}
	slices.Sort(uniqueRows)
	slices.Sort(uniqueCols)
	rowRank := make(map[int]int, len(uniqueRows))
	for i, r := range uniqueRows {
		rowRank[r] = i
	}
	colRank := make(map[int]int, len(uniqueCols))
	for i, c := range uniqueCols {
		colRank[c] = i
	}
	colMaxW := make([]float64, len(uniqueCols))
	rowMaxH := make([]float64, len(uniqueRows))
	for i, cell := range split.Cells {
		cr := colRank[cell.Column]
		rr := rowRank[cell.Row]
		if cellSizes[i][0] > colMaxW[cr] {
			colMaxW[cr] = cellSizes[i][0]
		}
		if cellSizes[i][1] > rowMaxH[rr] {
			rowMaxH[rr] = cellSizes[i][1]
		}
	}
	colX := make([]float64, len(uniqueCols))
	curX := srcX + srcW + canvasGridSplitGap
	for i, w := range colMaxW {
		colX[i] = curX
		curX += w + canvasGridSplitGap
	}
	rowY := make([]float64, len(uniqueRows))
	curY := srcY
	for i, h := range rowMaxH {
		rowY[i] = curY
		curY += h + canvasGridSplitGap
	}

	nodes := canvasNodes(doc)
	doc["nodes"] = nodes
	outCells := make([]map[string]any, 0, len(split.Cells))
	for i, cell := range split.Cells {
		requestedTitle := ""
		if i < len(args.Titles) {
			requestedTitle = strings.TrimSpace(args.Titles[i])
		}
		if requestedTitle == "" {
			requestedTitle = fmt.Sprintf("%s · 第%d格", baseTitle, cell.Index)
		}
		title := canvasDeliveryTitle(doc, requestedTitle)
		nodeID := newDerivedNodeID("grid")
		x := colX[colRank[cell.Column]]
		y := rowY[rowRank[cell.Row]]
		w, h := cellSizes[i][0], cellSizes[i][1]
		nodes = append(nodes, buildDerivedMediaNode(nodeID, "image", title, x, y, w, h, cell.Resource, args.NodeID, map[string]any{
			"derivedKind":     "image_grid_split",
			"gridSplitRows":   normalized.Rows,
			"gridSplitCols":   normalized.Columns,
			"gridSplitIndex":  cell.Index,
			"gridSplitRow":    cell.Row + 1,
			"gridSplitColumn": cell.Column + 1,
		}))
		doc["nodes"] = nodes
		outCells = append(outCells, map[string]any{
			"index":      cell.Index,
			"row":        cell.Row + 1,
			"column":     cell.Column + 1,
			"nodeId":     nodeID,
			"title":      title,
			"resourceId": cell.Resource.ID,
			"mimeType":   cell.Resource.MimeType,
			"width":      cell.Resource.Width,
			"height":     cell.Resource.Height,
		})
	}

	encoded, err := json.Marshal(doc)
	if err != nil {
		return nil, AsError(err)
	}
	summary, _, err := ctx.Domain.CommitUserCanvasDocument(ctx.UserID, args.CanvasID, *args.ExpectedRevision, encoded)
	if err != nil {
		return nil, mapDomainError(err)
	}
	return map[string]any{
		"canvasId":     args.CanvasID,
		"sourceNodeId": args.NodeID,
		"rows":         normalized.Rows,
		"columns":      normalized.Columns,
		"trimBorderPx": normalized.TrimBorderPx,
		"sourceWidth":  split.SourceWidth,
		"sourceHeight": split.SourceHeight,
		"revision":     summary.Revision,
		"cells":        outCells,
		"local":        true,
		"charged":      false,
	}, nil
}
