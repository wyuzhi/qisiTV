package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"infinite-canvas/backend/internal/localipc"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type businessTool struct {
	ID                string         `json:"id"`
	Category          string         `json:"category,omitempty"`
	Summary           string         `json:"summary"`
	Method            string         `json:"method"`
	Path              string         `json:"path"`
	ReadOnly          bool           `json:"readOnly"`
	SubmitsGeneration bool           `json:"submitsGeneration"`
	Cost              string         `json:"cost,omitempty"`
	Params            map[string]any `json:"params"`
}
type businessArgs struct {
	Path        map[string]string `json:"path"`
	Query       map[string]string `json:"query"`
	Body        json.RawMessage   `json:"body"`
	FilePath    string            `json:"filePath"`
	OperationID string            `json:"operationId"`
	File        *struct {
		Name     string `json:"name"`
		MimeType string `json:"mimeType"`
		Data     string `json:"data"`
	} `json:"file"`
}

func (c *client) businessTools(ctx context.Context) ([]businessTool, error) {
	raw, err := c.do(ctx, "GET", "/business/tools", nil)
	if err != nil {
		return nil, err
	}
	var data struct {
		Tools []businessTool `json:"tools"`
	}
	err = json.Unmarshal(raw, &data)
	return data.Tools, err
}
func (c *client) callBusiness(ctx context.Context, tool businessTool, args businessArgs) (json.RawMessage, error) {
	path := tool.Path
	for _, segment := range strings.Split(path, "/") {
		if strings.HasPrefix(segment, ":") {
			key := segment[1:]
			value := args.Path[key]
			if value == "" || value == "." || value == ".." || strings.ContainsAny(value, "/\\%?#") {
				return nil, fmt.Errorf("invalid path parameter %s", key)
			}
			path = strings.ReplaceAll(path, segment, url.PathEscape(value))
		}
	}
	query := url.Values{}
	for k, v := range args.Query {
		query.Set(k, v)
	}
	if len(query) > 0 {
		path += "?" + query.Encode()
	}
	if tool.Method == http.MethodPost && tool.Path == "/tasks" && args.OperationID != "" {
		body, err := withTaskClientOperationID(args.Body, args.OperationID)
		if err != nil {
			return nil, err
		}
		args.Body = body
	}
	var reader io.Reader = bytes.NewReader(args.Body)
	contentType := "application/json"
	if args.FilePath != "" || args.File != nil {
		if args.FilePath != "" && args.File != nil {
			return nil, fmt.Errorf("provide filePath or file, not both")
		}
		chunk := tool.Method == "PUT" && strings.HasPrefix(tool.Path, "/resources/uploads/") && strings.Contains(tool.Path, "/chunks/")
		if !(tool.Method == "POST" && (tool.Path == "/resources" || tool.Path == "/skills/install" || tool.Path == "/plugins")) && !chunk {
			return nil, fmt.Errorf("this handler does not accept file uploads")
		}
		var data []byte
		var name string
		var err error
		if args.FilePath != "" {
			f, e := os.Open(args.FilePath)
			if e != nil {
				return nil, e
			}
			defer f.Close()
			data, err = io.ReadAll(io.LimitReader(f, 64<<20+1))
			name = filepath.Base(args.FilePath)
		} else {
			data, err = base64.StdEncoding.DecodeString(args.File.Data)
			name = filepath.Base(args.File.Name)
		}
		if err != nil {
			return nil, err
		}
		if len(data) > 64<<20 {
			return nil, fmt.Errorf("upload exceeds 64 MiB; use chunked resource upload")
		}
		if name == "." || name == "" {
			return nil, fmt.Errorf("file name is required")
		}
		if chunk {
			reader = bytes.NewReader(data)
			contentType = "application/octet-stream"
		} else {
			var buffer bytes.Buffer
			writer := multipart.NewWriter(&buffer)
			part, e := writer.CreateFormFile("file", name)
			if e != nil {
				return nil, e
			}
			if _, e = part.Write(data); e != nil {
				return nil, e
			}
			fields := map[string]any{}
			if len(args.Body) > 0 {
				if e = json.Unmarshal(args.Body, &fields); e != nil {
					return nil, e
				}
			}
			for key, value := range fields {
				if e = writer.WriteField(key, fmt.Sprint(value)); e != nil {
					return nil, e
				}
			}
			if e = writer.Close(); e != nil {
				return nil, e
			}
			reader = &buffer
			contentType = writer.FormDataContentType()
		}
	}
	base, pipe := c.currentEndpoint()
	if base == "" {
		return nil, &cliError{code: exitTransportFailure, reason: "runtime_not_found", msg: "未发现运行中的 BeefTV 工作区，请先打开 BeefTV"}
	}
	if pipe != "" {
		ctx = localipc.WithRequiredEndpoint(ctx, pipe)
	}
	req, err := http.NewRequestWithContext(ctx, tool.Method, base+path, reader)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", contentType)
	if c.servingMCP {
		req.Header.Set("X-BeefTV-MCP", "1")
	}
	req.Header.Set("X-Beeftv-Client", c.clientID)
	req.Header.Set("Authorization", "Bearer "+c.token)
	if c.ownerToken != "" {
		req.Header.Set("X-Beeftv-Owner", c.ownerToken)
	}
	if c.desktopToken != "" {
		req.Header.Set("X-Desktop-Token", c.desktopToken)
	}
	if args.OperationID != "" {
		req.Header.Set("X-Idempotency-Key", args.OperationID)
	}
	response, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(response.Body, 64<<20+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > 64<<20 {
		return nil, fmt.Errorf("response exceeds 64 MiB")
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		var failure struct {
			Reason  string         `json:"reason"`
			Msg     string         `json:"msg"`
			Details map[string]any `json:"details"`
		}
		_ = json.Unmarshal(raw, &failure)
		return nil, mapEnvelopeError(response.StatusCode, failure.Reason, failure.Msg, failure.Details)
	}
	if !strings.Contains(response.Header.Get("Content-Type"), "application/json") {
		return json.Marshal(map[string]any{"mimeType": response.Header.Get("Content-Type"), "data": base64.StdEncoding.EncodeToString(raw)})
	}
	var envelope struct {
		Code   int             `json:"code"`
		Data   json.RawMessage `json:"data"`
		Reason string          `json:"reason"`
		Msg    string          `json:"msg"`
	}
	if err = json.Unmarshal(raw, &envelope); err != nil {
		return nil, err
	}
	if envelope.Code != 0 {
		return nil, mapEnvelopeError(envelope.Code, envelope.Reason, envelope.Msg, nil)
	}
	return envelope.Data, nil
}

func runBusiness(c *client, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("business requires discover, call or upload")
	}
	fs := flag.NewFlagSet("business "+args[0], flag.ContinueOnError)
	id := fs.String("tool", "", "discovered business tool ID")
	params := fs.String("params", "{}", "JSON path/query/body/file parameters")
	file := fs.String("file", "", "local file to upload; read by CLI, never server")
	target := fs.String("target", "resource", "resource, skill or plugin")
	operationID := fs.String("operation-id", "", "stable idempotency key; reuse the same value when retrying (required when submitting paid generation)")
	_ = fs.Bool("json", true, "JSON output")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	tools, err := c.businessTools(context.Background())
	if err != nil {
		return err
	}
	if args[0] == "discover" {
		return emitJSON(tools)
	}
	var input businessArgs
	if err = json.Unmarshal([]byte(*params), &input); err != nil {
		return err
	}
	if flagID := strings.TrimSpace(*operationID); flagID != "" {
		if input.OperationID != "" && input.OperationID != flagID {
			return &cliError{code: exitBadRequest, reason: "operation_id_conflict", msg: "--operation-id 与 --params 里的 operationId 不一致"}
		}
		input.OperationID = flagID
	}
	if args[0] == "upload" {
		if *file == "" {
			return fmt.Errorf("--file is required")
		}
		input.FilePath = *file
		switch *target {
		case "resource":
			*id = "business_post_resources"
		case "skill":
			*id = "business_post_skills_install"
		case "plugin":
			*id = "business_post_plugins"
		default:
			return fmt.Errorf("unknown upload target")
		}
	} else if args[0] != "call" {
		return fmt.Errorf("unknown business subcommand")
	}
	for _, tool := range tools {
		if tool.ID == *id {
			// Scripts may upload or edit without a key, but a paid submission
			// retried without one would create and charge a second task.
			if tool.SubmitsGeneration && strings.TrimSpace(input.OperationID) == "" {
				return &cliError{code: exitBadRequest, reason: "missing_operation_id", msg: "提交生成会扣费，必须用 --operation-id 提供幂等键，重试时复用同一个值"}
			}
			result, err := c.callBusiness(context.Background(), tool, input)
			if err != nil {
				return err
			}
			return emitJSON(result)
		}
	}
	return fmt.Errorf("unknown business tool %q; run business discover", *id)
}
func runOpsCall(c *client, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("ops call requires an operation ID")
	}
	operation := args[0]
	fs := flag.NewFlagSet("ops call", flag.ContinueOnError)
	params := fs.String("params", "{}", "operation JSON parameters")
	key := fs.String("operation-id", "", "stable write idempotency key")
	_ = fs.Bool("json", true, "JSON output")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	if !json.Valid([]byte(*params)) {
		return fmt.Errorf("invalid JSON params")
	}
	result, err := c.callOp(operation, *key, json.RawMessage(*params))
	if err != nil {
		return err
	}
	return emitJSON(result)
}
func registerBusinessMCP(server *mcp.Server, c *client, tools []businessTool, readOnly bool, aliases map[string]string) {
	for _, tool := range tools {
		descriptor := tool
		if readOnly && !tool.ReadOnly {
			continue
		}
		properties, _ := descriptor.Params["properties"].(map[string]any)
		_, acceptsFile := properties["file"]
		if acceptsFile || descriptor.Method == "PUT" && strings.HasPrefix(descriptor.Path, "/resources/uploads/") && strings.Contains(descriptor.Path, "/chunks/") {
			properties["filePath"] = map[string]any{"type": "string", "description": "Local file read by this external CLI, subject to the external agent's filesystem approval"}
		}
		properties["operationId"] = map[string]any{"type": "string", "description": "Stable idempotency key where supported by the business handler"}
		toolName := mcpToolName(descriptor.ID)
		if aliases != nil && toolName != descriptor.ID {
			aliases[descriptor.ID] = toolName
		}
		server.AddTool(&mcp.Tool{Name: toolName, Description: descriptor.Summary, InputSchema: descriptor.Params, Annotations: &mcp.ToolAnnotations{ReadOnlyHint: descriptor.ReadOnly}}, func(ctx context.Context, request *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			if request == nil || request.Params == nil {
				return toolError(fmt.Errorf("missing tool arguments")), nil
			}
			var args businessArgs
			raw, err := json.Marshal(request.Params.Arguments)
			if err == nil {
				err = json.Unmarshal(raw, &args)
			}
			if err != nil {
				return toolError(err), nil
			}
			if err := requireBusinessOperationID(descriptor, args); err != nil {
				return toolError(err), nil
			}
			data, err := c.callBusiness(ctx, descriptor, args)
			if err != nil {
				return toolError(err), nil
			}
			return &mcp.CallToolResult{Content: businessToolContent(data)}, nil
		})
	}
}

// requireBusinessOperationID matches the workspace operations: every MCP write
// carries a stable idempotency key so a retried call is not executed twice.
func requireBusinessOperationID(tool businessTool, args businessArgs) error {
	if tool.ReadOnly || strings.TrimSpace(args.OperationID) != "" {
		return nil
	}
	return &cliError{code: exitBadRequest, reason: "missing_operation_id", msg: "写接口必须在参数里提供 operationId，并在重试时复用同一个值"}
}

// businessToolContent returns image and audio file responses as MCP content
// blocks. callBusiness wraps non-JSON bodies as {"mimeType","data"}; left as
// text the client cannot see the picture and the bytes fill its context.
func businessToolContent(data json.RawMessage) []mcp.Content {
	plain := []mcp.Content{&mcp.TextContent{Text: string(data)}}
	var file struct {
		MimeType string `json:"mimeType"`
		Data     string `json:"data"`
	}
	if json.Unmarshal(data, &file) != nil || file.Data == "" {
		return plain
	}
	isImage, isAudio := strings.HasPrefix(file.MimeType, "image/"), strings.HasPrefix(file.MimeType, "audio/")
	if !isImage && !isAudio {
		return plain
	}
	decoded, err := base64.StdEncoding.DecodeString(file.Data)
	if err != nil || len(decoded) == 0 {
		return plain
	}
	facts, _ := json.Marshal(map[string]any{"mimeType": file.MimeType, "bytes": len(decoded)})
	block := mcp.Content(&mcp.ImageContent{Data: decoded, MIMEType: file.MimeType})
	if isAudio {
		block = &mcp.AudioContent{Data: decoded, MIMEType: file.MimeType}
	}
	return []mcp.Content{&mcp.TextContent{Text: string(facts)}, block}
}

// withTaskClientOperationID copies a caller's operationId into the field task
// creation actually deduplicates on (input.metadata.clientOperationId). The
// X-Idempotency-Key header alone is ignored by POST /tasks, so a retried paid
// submission would otherwise create a second task. An explicit value in the
// body wins; a different explicit value is rejected rather than overwritten.
func withTaskClientOperationID(body json.RawMessage, operationID string) (json.RawMessage, error) {
	invalid := &cliError{code: exitBadRequest, reason: "invalid_body", msg: "提交任务的 body 必须是 JSON 对象，input 和 input.metadata 也必须是对象"}
	var request map[string]any
	if trimmed := bytes.TrimSpace(body); len(trimmed) > 0 && json.Unmarshal(trimmed, &request) != nil {
		return nil, invalid
	}
	if request == nil {
		request = map[string]any{}
	}
	input, ok := objectField(request, "input")
	if !ok {
		return nil, invalid
	}
	metadata, ok := objectField(input, "metadata")
	if !ok {
		return nil, invalid
	}
	switch existing, _ := metadata["clientOperationId"].(string); {
	case existing == "":
		metadata["clientOperationId"] = operationID
	case existing != operationID:
		return nil, &cliError{code: exitBadRequest, reason: "operation_id_conflict", msg: "operationId 与 body.input.metadata.clientOperationId 不一致"}
	}
	input["metadata"] = metadata
	request["input"] = input
	return json.Marshal(request)
}

// objectField returns parent[key] as an object, creating it when absent or
// null; ok is false when the field holds something other than an object.
func objectField(parent map[string]any, key string) (map[string]any, bool) {
	switch value := parent[key].(type) {
	case nil:
		return map[string]any{}, true
	case map[string]any:
		return value, true
	default:
		return nil, false
	}
}
