package main

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func capturePluginCommand(t *testing.T, args ...string) (map[string]any, error) {
	t.Helper()
	original := os.Stdout
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout = writer
	runErr := runPlugin(args)
	writer.Close()
	os.Stdout = original
	var buffer bytes.Buffer
	if _, err := io.Copy(&buffer, reader); err != nil {
		t.Fatal(err)
	}
	if runErr != nil {
		return nil, runErr
	}
	var out map[string]any
	if err := json.Unmarshal(buffer.Bytes(), &out); err != nil {
		t.Fatalf("output is not JSON: %v\n%s", err, buffer.String())
	}
	return out, nil
}

func TestPluginTryBuildsTheRequestWithoutSendingIt(t *testing.T) {
	out, err := capturePluginCommand(t, "try", filepath.Join("..", "..", "..", "plugin-packages", "openai-chat-completions"),
		"--base-url", "https://openrouter.ai/api/v1", "--model", "m-1", "--prompt", "你好", "--options", `{"temperature":0.3}`)
	if err != nil {
		t.Fatal(err)
	}
	if out["method"] != "POST" || out["url"] != "https://openrouter.ai/api/v1/chat/completions" {
		t.Fatalf("request = %#v", out)
	}
	body, _ := out["body"].(map[string]any)
	messages, _ := body["messages"].([]any)
	if body["model"] != "m-1" || body["temperature"] != 0.3 || len(messages) != 1 {
		t.Fatalf("body = %#v", body)
	}
}

func TestPluginValidateReportsTheBrokenField(t *testing.T) {
	dir := t.TempDir()
	manifest := `{"apiVersion":"beeftv.plugin/v2","id":"demo","name":"Demo","version":"0.1.0","contributes":{"providers":[{"id":"demo-chat","label":"Demo","capabilities":["text"],"scopes":["user.custom-channel"],"presets":[{"id":"x","label":"X","baseUrl":"ftp://bad"}],"create":{"method":"POST","path":"/v1/chat/completions"},"response":{"textPaths":["choices.0.message.content"]}}]}}`
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(manifest), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := capturePluginCommand(t, "validate", dir)
	if err == nil || !strings.Contains(err.Error(), "presets[0].baseUrl") {
		t.Fatalf("expected the failing field to be named, got %v", err)
	}
}

func TestPluginValidateAcceptsEveryShippedInterface(t *testing.T) {
	root := filepath.Join("..", "..", "..", "plugin-packages")
	manifests, err := filepath.Glob(filepath.Join(root, "*", "manifest.json"))
	if err != nil || len(manifests) == 0 {
		t.Fatalf("no protocol manifests to ship: %v", err)
	}
	for _, manifest := range manifests {
		path := filepath.Join(root, filepath.Base(filepath.Dir(manifest))+".qisitv-plugin")
		if _, err := capturePluginCommand(t, "validate", path); err != nil {
			t.Fatalf("%s: %v", filepath.Base(path), err)
		}
	}
}

func TestPluginValidateRejectsInvalidPackageJsonWriting(t *testing.T) {
	dir := t.TempDir()
	pkg := `{"name":"beeftv-plugin-bad-keys","version":"0.1.0","beeftv":{"id":"duplicate-id","apiVersion":"beeftv.plugin/v2","client":"./client.js"}}`
	if err := os.WriteFile(filepath.Join(dir, "package.json"), []byte(pkg), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "client.js"), []byte("export function activate(){}"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := capturePluginCommand(t, "validate", dir)
	if err == nil || !strings.Contains(err.Error(), "beeftv.id") {
		t.Fatalf("expected package.json writing error naming beeftv.id, got %v", err)
	}
}

func TestPluginInitTemplatesPassValidate(t *testing.T) {
	for _, tpl := range []string{"timeline", "canvas-node", "provider"} {
		t.Run(tpl, func(t *testing.T) {
			outDir := filepath.Join(t.TempDir(), "scaffold-"+tpl)
			out, err := capturePluginCommand(t, "init", "demo-"+tpl, "--template", tpl, "--dir", outDir)
			if err != nil {
				t.Fatalf("plugin init %s failed: %v", tpl, err)
			}
			if out["ok"] != true || out["name"] != "beeftv-plugin-demo-"+tpl {
				t.Fatalf("unexpected init output: %#v", out)
			}
			val, err := capturePluginCommand(t, "validate", outDir)
			if err != nil {
				t.Fatalf("plugin validate failed on %s scaffold: %v", tpl, err)
			}
			if val["ok"] != true {
				t.Fatalf("expected validate ok=true, got %#v", val)
			}
		})
	}
}

func TestPluginValidateAcceptsReferenceTimelinePlugin(t *testing.T) {
	refDir := filepath.Join("..", "..", "..", "plugin-packages", "beeftv-plugin-timeline-subtitle-tools")
	val, err := capturePluginCommand(t, "validate", refDir)
	if err != nil {
		t.Fatalf("reference plugin failed validate: %v", err)
	}
	if val["ok"] != true || val["id"] != "beeftv-plugin-timeline-subtitle-tools" {
		t.Fatalf("unexpected validate output: %#v", val)
	}
}

func TestPluginValidateReportsConsumedInputsAndRejectsBrokenPoll(t *testing.T) {
	out, err := capturePluginCommand(t, "validate", filepath.Join("..", "..", "..", "plugin-packages", "seedance-videos-compatible"))
	if err != nil {
		t.Fatalf("validate seedance-videos-compatible failed: %v", err)
	}
	interfaces, _ := out["interfaces"].([]any)
	if len(interfaces) != 1 {
		t.Fatalf("interfaces = %#v", interfaces)
	}
	first, _ := interfaces[0].(map[string]any)
	consumed, _ := first["consumedInputs"].(map[string]any)
	if consumed["images"] != true || consumed["multiImage"] != true || consumed["lastFrame"] == true {
		t.Fatalf("consumedInputs = %#v", consumed)
	}

	dir := t.TempDir()
	brokenPoll := `{"apiVersion":"beeftv.plugin/v2","id":"broken-poll","name":"Broken Poll","version":"0.1.0","contributes":{"providers":[{"id":"broken-poll","label":"Broken Poll","capabilities":["video"],"scopes":["user.custom-channel"],"create":{"method":"POST","path":"/v1/videos","body":{"model":{"$ref":"request.model"},"prompt":{"$ref":"request.prompt"}}},"poll":{"method":"GET","path":"/v1/get_result"},"response":{"taskId":{"$ref":"response.id"},"status":{"$ref":"response.status"},"videos":{"$ref":"response.url"}}}]}}`
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(brokenPoll), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = capturePluginCommand(t, "validate", dir)
	if err == nil || !strings.Contains(err.Error(), "taskId") {
		t.Fatalf("expected broken poll rejection naming taskId, got %v", err)
	}
}
