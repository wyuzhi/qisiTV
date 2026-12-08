package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var pluginPackageNamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,62}$`)

func normalizeInitPluginName(raw string) (string, error) {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	trimmed = strings.ReplaceAll(trimmed, "_", "-")
	trimmed = strings.ReplaceAll(trimmed, " ", "-")
	if trimmed == "" {
		return "", &cliError{code: exitUsage, reason: "plugin_name_required", msg: "请提供插件名称，例如：beeftv plugin init my-subtitle-tools"}
	}
	if !strings.HasPrefix(trimmed, "beeftv-plugin-") {
		trimmed = "beeftv-plugin-" + trimmed
	}
	if !pluginPackageNamePattern.MatchString(trimmed) {
		return "", &cliError{code: exitBadRequest, reason: "plugin_name_invalid", msg: "插件名只能包含小写字母、数字和连字符：" + trimmed}
	}
	return trimmed, nil
}

func runPluginInit(args []string) error {
	if len(args) == 0 || strings.HasPrefix(args[0], "-") {
		return &cliError{code: exitUsage, reason: "plugin_name_required", msg: pluginUsage}
	}
	pkgName, err := normalizeInitPluginName(args[0])
	if err != nil {
		return err
	}
	flags := flag.NewFlagSet("plugin init", flag.ContinueOnError)
	templateName := flags.String("template", "timeline", "模板类型：timeline | canvas-node | provider")
	targetDir := flags.String("dir", "", "输出目录（默认当前目录下的插件名目录）")
	if err := flags.Parse(args[1:]); err != nil {
		return flagError(err)
	}
	if flags.NArg() != 0 {
		return &cliError{code: exitUsage, reason: "unexpected_argument", msg: pluginUsage}
	}
	tpl := strings.ToLower(strings.TrimSpace(*templateName))
	if tpl != "timeline" && tpl != "canvas-node" && tpl != "provider" {
		return &cliError{code: exitBadRequest, reason: "plugin_template_invalid", msg: "不支持的模板：" + tpl + "（可选：timeline、canvas-node、provider）"}
	}

	outDir := strings.TrimSpace(*targetDir)
	if outDir == "" {
		outDir = pkgName
	}
	absDir, err := filepath.Abs(outDir)
	if err != nil {
		return &cliError{code: exitBadRequest, reason: "plugin_dir_invalid", msg: err.Error()}
	}
	if entries, readErr := os.ReadDir(absDir); readErr == nil && len(entries) > 0 {
		return &cliError{code: exitBadRequest, reason: "plugin_dir_not_empty", msg: "目标目录非空，请换一个目录：" + absDir}
	}

	files, err := buildPluginScaffoldFiles(pkgName, tpl)
	if err != nil {
		return err
	}
	created := make([]string, 0, len(files))
	for rel, content := range files {
		full := filepath.Join(absDir, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			return &cliError{code: exitInternal, reason: "plugin_init_write_failed", msg: err.Error()}
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			return &cliError{code: exitInternal, reason: "plugin_init_write_failed", msg: err.Error()}
		}
		created = append(created, rel)
	}

	return emitJSON(map[string]any{
		"ok":       true,
		"name":     pkgName,
		"template": tpl,
		"dir":      absDir,
		"files":    created,
		"nextSteps": []string{
			fmt.Sprintf("beeftv plugin validate %s", absDir),
			"在 qisiTV 本机引擎的「插件 → 安装 → 本地目录」中选择该目录即可实时调试",
		},
	})
}

func buildPluginScaffoldFiles(pkgName, template string) (map[string]string, error) {
	shortID := strings.TrimPrefix(pkgName, "beeftv-plugin-")
	switch template {
	case "timeline":
		pkgJSON, err := marshalPrettyJSON(map[string]any{
			"name":        pkgName,
			"version":     "0.1.0",
			"description": "qisiTV 时间线扩展插件模板：注册时间线工具栏按钮与自定义导出格式。",
			"type":        "module",
			"keywords":    []string{"beeftv-plugin", "timeline"},
			"devDependencies": map[string]string{
				"@beeftv/plugin-sdk": "^0.2.0",
			},
			"beeftv": map[string]any{
				"name":        shortID,
				"client":      "./client/index.js",
				"surfaces":    []string{"fullscreen"},
				"permissions": []string{"ui.slot", "timeline.read", "timeline.write", "export.run", "media.read"},
			},
		})
		if err != nil {
			return nil, err
		}
		clientJS := fmt.Sprintf(`/** @param {import("@beeftv/plugin-sdk").BeefTVPluginHost} host */
export function activate(host) {
  host.contribute("timeline.toolbar", {
    id: "%s-action",
    label: "示例时间线动作",
    title: "在时间线内对当前片段执行批处理（支持 Ctrl/Cmd+Z 撤销）",
    order: 50,
    onClick: (ctx) => {
      const count = ctx.timeline?.clips?.length ?? 0;
      host.ui.notify("当前时间线共有 " + count + " 个片段，播放头位于 " + Math.round(ctx.playheadMs) + "ms", "info");
    },
  });

  host.contribute("timeline.export", {
    id: "%s-export-txt",
    label: "导出时间线摘要 (.txt)",
    description: "将当前时间线片段清单导出为纯文本",
    order: 50,
    onExport: async (ctx) => {
      const lines = (ctx.timeline?.clips ?? []).map(
        (clip, idx) => (idx + 1) + ". [" + clip.kind + "] " + (clip.text || clip.name || clip.id) + " (" + clip.startMs + "ms - " + (clip.startMs + clip.durationMs) + "ms)",
      );
      const blob = new Blob([lines.join("\n") || "空时间线"], { type: "text/plain;charset=utf-8" });
      if (host.media?.saveBlobToDisk) {
        await host.media.saveBlobToDisk((ctx.projectTitle || "timeline") + "-summary.txt", blob);
      }
      host.ui.notify("已导出时间线摘要", "success");
    },
  });
}
`, shortID, shortID)
		return map[string]string{
			"package.json":    pkgJSON,
			"client/index.js": clientJS,
			"README.md":       fmt.Sprintf("# %s\n\nqisiTV 时间线插件模板。在 qisiTV「插件 → 安装 → 本地目录」中选择本目录即可加载，打开任意项目时间线即可看到工具栏按钮和导出菜单项。\n", pkgName),
		}, nil

	case "canvas-node":
		pkgJSON, err := marshalPrettyJSON(map[string]any{
			"name":        pkgName,
			"version":     "0.1.0",
			"description": "qisiTV 画布节点插件模板：添加自定义画布节点与命令面板动作。",
			"type":        "module",
			"keywords":    []string{"beeftv-plugin"},
			"devDependencies": map[string]string{
				"@beeftv/plugin-sdk": "^0.2.0",
			},
			"beeftv": map[string]any{
				"name":        shortID,
				"client":      "./client/index.js",
				"surfaces":    []string{"node"},
				"permissions": []string{"ui.slot", "canvas.read", "canvas.write"},
				"contributes": map[string]any{
					"canvasNodes": []map[string]any{
						{
							"id":           shortID + "-card",
							"label":        shortID + " 卡片",
							"defaultTitle": shortID + " 卡片",
							"renderer":     "client",
							"defaultSize":  map[string]int{"width": 260, "height": 180},
						},
					},
				},
			},
		})
		if err != nil {
			return nil, err
		}
		clientJS := fmt.Sprintf(`/** @param {import("@beeftv/plugin-sdk").BeefTVPluginHost} host */
export function activate(host) {
  const h = host.React.createElement;

  function CustomCard(props) {
    const note = String(props?.node?.metadata?.pluginData?.note || "点击此处记录创作备忘");
    return h(
      "div",
      {
        style: {
          height: "100%%",
          padding: 14,
          paddingTop: 34,
          boxSizing: "border-box",
          display: "flex",
          flexDirection: "column",
          gap: 8,
          fontSize: 12,
        },
      },
      h("div", { style: { fontWeight: 600 } }, props.selected ? "已选中 · %s" : "%s"),
      h("textarea", {
        value: note,
        onChange: (e) => props.updateNodeData?.({ note: e.target.value }),
        style: { flex: 1, resize: "none", background: "transparent", border: "1px solid currentColor", borderRadius: 6, padding: 6 },
      }),
    );
  }

  host.contribute("canvas.node", {
    id: "%s-card",
    type: "%s-card",
    label: "%s 卡片",
    defaultTitle: "%s 卡片",
    defaultSize: { width: 260, height: 180 },
    renderer: "client",
    render: CustomCard,
  });

  host.contribute("app.command", {
    id: "%s-hello",
    label: "%s：测试命令",
    onSelect: () => host.ui.notify("来自 %s 插件的问候", "success"),
  });
}
`, shortID, shortID, shortID, shortID, shortID, shortID, shortID, shortID, pkgName)
		return map[string]string{
			"package.json":    pkgJSON,
			"client/index.js": clientJS,
			"README.md":       fmt.Sprintf("# %s\n\nqisiTV 画布节点插件模板。在 qisiTV「插件 → 安装 → 本地目录」中选择本目录即可加载。\n", pkgName),
		}, nil

	default: // provider
		pkgJSON, err := marshalPrettyJSON(map[string]any{
			"name":        pkgName,
			"version":     "0.1.0",
			"description": "qisiTV 生成服务插件模板：用 JS 模块接入第三方或本地图片生成接口。",
			"type":        "module",
			"keywords":    []string{"beeftv-plugin"},
			"devDependencies": map[string]string{
				"@beeftv/plugin-sdk": "^0.2.0",
			},
			"beeftv": map[string]any{
				"name": shortID,
				"contributes": map[string]any{
					"providers": []map[string]any{
						{
							"id":           shortID + "-image",
							"label":        shortID + " 图片服务",
							"capabilities": []string{"image"},
							"scopes":       []string{"user.custom-channel"},
							"baseUrl":      "https://api.example.com",
							"auth":         map[string]string{"type": "bearer", "field": "apiKey"},
							"module":       "./provider.js",
						},
					},
				},
			},
		})
		if err != nil {
			return nil, err
		}
		providerJS := `/** @type {import("@beeftv/plugin-sdk").ProviderModule["submit"]} */
export async function submit(request, ctx) {
  const baseUrl = String(ctx.config.baseUrl || "https://api.example.com").replace(/\/+$/, "");
  const response = await fetch(baseUrl + "/v1/images/tasks", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(ctx.config.apiKey ? { Authorization: "Bearer " + ctx.config.apiKey } : {}),
    },
    body: JSON.stringify({ model: request.model, prompt: request.prompt }),
    signal: ctx.signal,
  });
  if (!response.ok) {
    return { status: "failed", message: "服务商返回 HTTP " + response.status };
  }
  const payload = await response.json();
  return { taskId: String(payload.id || ""), status: "pending" };
}

/** @type {import("@beeftv/plugin-sdk").ProviderModule["query"]} */
export async function query(taskId, _request, ctx) {
  const baseUrl = String(ctx.config.baseUrl || "https://api.example.com").replace(/\/+$/, "");
  const response = await fetch(baseUrl + "/v1/images/tasks/" + encodeURIComponent(taskId), {
    headers: ctx.config.apiKey ? { Authorization: "Bearer " + ctx.config.apiKey } : {},
    signal: ctx.signal,
  });
  if (!response.ok) {
    throw new Error("查询任务失败：HTTP " + response.status);
  }
  const payload = await response.json();
  if (payload.status === "succeeded") {
    return { taskId, status: "succeeded", result: { images: [{ url: payload.url }] } };
  }
  if (payload.status === "failed") {
    return { taskId, status: "failed", message: payload.message || "生成失败" };
  }
  return { taskId, status: "processing" };
}
`
		return map[string]string{
			"package.json": pkgJSON,
			"provider.js":  providerJS,
			"README.md":    fmt.Sprintf("# %s\n\nqisiTV JS 生成服务插件模板。装入 qisiTV 后可在「模型服务 → 选择服务商」中直接配置使用。\n", pkgName),
		}, nil
	}
}

func marshalPrettyJSON(v any) (string, error) {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return "", err
	}
	return string(data) + "\n", nil
}
