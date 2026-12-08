package handler

import (
	"fmt"
	"github.com/goccy/go-yaml"
	"infinite-canvas/backend/internal/asset"
	"infinite-canvas/backend/internal/task"
	"reflect"
	"strings"
)

// The mounted route graph owns availability; OpenAPI contributes schemas only.
// Legacy hosted paths in the document cannot become external tools by themselves.
func enrichBusinessSchemas(catalog *BusinessCatalog) {
	var spec map[string]any
	if yaml.Unmarshal(openAPISpec, &spec) != nil {
		return
	}
	paths, _ := spec["paths"].(map[string]any)
	var resolve func(any, int) any
	resolve = func(value any, depth int) any {
		if depth > 12 {
			return map[string]any{"type": "object"}
		}
		switch v := value.(type) {
		case map[string]any:
			if ref, ok := v["$ref"].(string); ok && strings.HasPrefix(ref, "#/") {
				var target any = spec
				for _, part := range strings.Split(ref[2:], "/") {
					m, ok := target.(map[string]any)
					if !ok {
						return map[string]any{}
					}
					target = m[part]
				}
				return resolve(target, depth+1)
			}
			out := map[string]any{}
			for k, x := range v {
				out[k] = resolve(x, depth+1)
			}
			return out
		case []any:
			out := make([]any, len(v))
			for i, x := range v {
				out[i] = resolve(x, depth+1)
			}
			return out
		default:
			return v
		}
	}
	for i := range catalog.Tools {
		t := &catalog.Tools[i]
		parts := strings.Split(t.Path, "/")
		for n, p := range parts {
			if strings.HasPrefix(p, ":") {
				parts[n] = "{" + p[1:] + "}"
			}
		}
		path, _ := paths[strings.Join(parts, "/")].(map[string]any)
		operation, _ := path[strings.ToLower(t.Method)].(map[string]any)
		if operation == nil {
			continue
		}
		if summary, ok := operation["summary"].(string); ok {
			t.Summary = summary + " (" + t.Method + " " + t.Path + ")"
		}
		for _, container := range []map[string]any{path, operation} {
			parameters, _ := container["parameters"].([]any)
			for _, raw := range parameters {
				parameter, _ := resolve(raw, 0).(map[string]any)
				if parameter["in"] != "query" {
					continue
				}
				name, _ := parameter["name"].(string)
				if name == "" {
					continue
				}
				properties := t.Params["properties"].(map[string]any)
				query := properties["query"].(map[string]any)
				fields, _ := query["properties"].(map[string]any)
				if fields == nil {
					fields = map[string]any{}
					query["properties"] = fields
				}
				description, _ := parameter["description"].(string)
				schema, _ := resolve(parameter["schema"], 0).(map[string]any)
				fields[name] = map[string]any{"type": "string", "description": description, "x-value-schema": schema}
				if schema["default"] != nil {
					fields[name].(map[string]any)["default"] = fmt.Sprint(schema["default"])
				}
				if parameter["required"] == true {
					required, _ := query["required"].([]string)
					query["required"] = append(required, name)
				}
			}
		}
		request, _ := operation["requestBody"].(map[string]any)
		content, _ := request["content"].(map[string]any)
		jsonBody, _ := content["application/json"].(map[string]any)
		if schema, ok := jsonBody["schema"]; ok {
			properties, _ := t.Params["properties"].(map[string]any)
			properties["body"] = resolve(schema, 0)
		}
	}
	for i := range catalog.Tools {
		t := &catalog.Tools[i]
		enrichBusinessQueries(t)
		enrichBuiltinBusinessSummaries(t)
		var request any
		switch t.Method + " " + t.Path {
		case "POST /tasks":
			request = task.CreateRequest{}
		case "POST /timeline/renders":
			request = task.TimelineRenderCreateRequest{}
		case "POST /timeline/transcriptions":
			request = task.TimelineTranscriptionCreateRequest{}
		case "POST /depth-captures":
			request = task.DepthCaptureCreateRequest{}
		case "POST /resources/:id/frames":
			request = asset.ExtractVideoFramesRequest{}
		case "POST /resources/:id/crop":
			request = asset.CropVideoRequest{}
		case "POST /resources/:id/trim":
			request = asset.TrimVideoRequest{}
		case "POST /resources/merge":
			request = asset.MergeVideosRequest{}
		case "PUT /workspace/model-config":
			request = struct {
				Config           map[string]any `json:"config"`
				ExpectedRevision int64          `json:"expectedRevision"`
			}{}
		case "POST /resources":
			request = struct {
				Kind       string `json:"kind"`
				Width      int    `json:"width"`
				Height     int    `json:"height"`
				DurationMs int64  `json:"durationMs"`
			}{}
		}
		if request != nil {
			properties, _ := t.Params["properties"].(map[string]any)
			properties["body"] = businessGoSchema(reflect.TypeOf(request), 0)
		}
	}
}

func enrichBuiltinBusinessSummaries(t *BusinessTool) {
	if t == nil || t.Summary != t.Method+" "+t.Path {
		return
	}
	summaries := map[string]string{
		"POST /resources/:id/frames":          "从视频资源提取首帧、尾帧或指定毫秒画面帧（免费本地 FFmpeg）",
		"POST /resources/:id/separate-audio":  "将视频资源分离为独立音频与静音视频（免费本地 FFmpeg）",
		"POST /resources/:id/crop":            "按像素区域裁切视频画面（免费本地 FFmpeg）",
		"POST /resources/:id/trim":            "按一个或多个时间区间剪辑/分段视频（免费本地 FFmpeg）",
		"POST /resources/merge":               "按顺序合并多个视频资源为单个 MP4（免费本地 FFmpeg）",
		"GET /media-upscale/capabilities":     "查询当前可用的图片与视频超分模型能力",
		"GET /video-subtitle-erase/capabilities": "查询当前可用的视频智能去字幕能力",
		"GET /canvas-workflows":               "列出画布工作流模板",
		"POST /canvas-workflows":              "新建画布工作流",
		"GET /canvas-workflows/:id":           "读取画布工作流详情",
		"PUT /canvas-workflows/:id":           "更新画布工作流",
		"DELETE /canvas-workflows/:id":        "删除画布工作流",
		"POST /canvas-workflows/:id/runs":     "启动画布工作流执行",
		"GET /canvas-workflow-runs/:id":       "查询画布工作流执行状态",
		"GET /canvas-projects/:id/history":    "查看画布历史快照列表",
		"POST /canvas-projects/:id/history/:snapshotId/restore": "恢复画布到指定历史快照",
		"POST /projects/:id/characters":       "在项目中创建角色档案",
		"GET /projects/:id/characters/:assetId": "读取项目角色档案详情",
		"PATCH /projects/:id/characters/:assetId": "更新项目角色档案",
	}
	if desc, ok := summaries[t.Method+" "+t.Path]; ok {
		t.Summary = desc + " (" + t.Method + " " + t.Path + ")"
	}
}

func businessGoSchema(t reflect.Type, depth int) map[string]any {
	if depth > 8 {
		return map[string]any{"type": "object"}
	}
	if t.Kind() == reflect.Pointer {
		return businessGoSchema(t.Elem(), depth+1)
	}
	switch t.Kind() {
	case reflect.Struct:
		props := map[string]any{}
		for i := 0; i < t.NumField(); i++ {
			field := t.Field(i)
			if !field.IsExported() {
				continue
			}
			name := strings.Split(field.Tag.Get("json"), ",")[0]
			if name == "-" {
				continue
			}
			if name == "" {
				name = field.Name
			}
			props[name] = businessGoSchema(field.Type, depth+1)
		}
		return map[string]any{"type": "object", "properties": props, "additionalProperties": false}
	case reflect.String:
		return map[string]any{"type": "string"}
	case reflect.Bool:
		return map[string]any{"type": "boolean"}
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64, reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return map[string]any{"type": "integer"}
	case reflect.Float32, reflect.Float64:
		return map[string]any{"type": "number"}
	case reflect.Array, reflect.Slice:
		return map[string]any{"type": "array", "items": businessGoSchema(t.Elem(), depth+1)}
	case reflect.Map:
		return map[string]any{"type": "object", "additionalProperties": true}
	default:
		return map[string]any{}
	}
}
