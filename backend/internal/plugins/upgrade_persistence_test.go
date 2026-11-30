package plugins

import (
	"archive/zip"
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func packProtocolPluginZipForTest(t *testing.T, manifestJSON string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create("manifest.json")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write([]byte(manifestJSON)); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestUserPluginsSurviveStorageMigrationAndCleanup(t *testing.T) {
	oldDataDir := filepath.Join(t.TempDir(), "old-data")
	newDataDir := filepath.Join(t.TempDir(), "new-data")

	rt, err := NewRuntime(oldDataDir)
	if err != nil {
		t.Fatalf("NewRuntime(old): %v", err)
	}

	// 1. Install a user package plugin with bundled skill dir.
	pkgSrc := filepath.Join(t.TempDir(), "community-pkg")
	writePluginFolder(t, pkgSrc, map[string]string{
		"package.json": `{
			"name": "custom-community-tool",
			"version": "1.2.3",
			"beeftv": {
				"name": "Community Tool",
				"client": "./client/index.js"
			},
			"pi": {
				"skills": ["./skills"]
			}
		}`,
		"client/index.js":            "export function activate() {}\n",
		"skills/demo-skill/SKILL.md": "---\nname: Demo Skill\ndescription: Community skill\n---\nUse demo skill.\n",
	})
	rt.SetPackageFetcher(func(_ context.Context, _ string, _ string, prefixDir string) (string, error) {
		dst := filepath.Join(prefixDir, "node_modules", "custom-community-tool")
		copyTreeForTest(t, pkgSrc, dst)
		return dst, nil
	})
	installedPkg, err := rt.InstallPackage("custom-community-tool", "")
	if err != nil {
		t.Fatalf("InstallPackage: %v", err)
	}
	if !strings.HasPrefix(installedPkg.PackageDir, oldDataDir) {
		t.Fatalf("expected packageDir under oldDataDir, got %q", installedPkg.PackageDir)
	}

	// 2. Install a user custom uploaded declarative protocol plugin.
	manifest := `{
		"apiVersion": "beeftv.plugin/v2",
		"id": "custom-acme-image",
		"name": "Acme Image API",
		"version": "1.0.0",
		"description": "Custom declarative protocol plugin for migration test",
		"permissions": ["generation.run"],
		"configuration": {
			"fields": [
				{"name": "apiKey", "type": "secret", "label": "API Key", "required": true}
			]
		},
		"contributes": {
			"providers": [{
				"id": "custom-acme-image",
				"label": "Acme Image",
				"capabilities": ["image"],
				"scopes": ["user.custom-channel", "canvas", "creation", "agent"],
				"baseUrl": "https://api.acme.example/v1",
				"auth": {"type": "bearer", "field": "apiKey"},
				"create": {
					"method": "POST",
					"path": "/images/generate",
					"body": {
						"model": {"$ref": "request.model"},
						"prompt": {"$ref": "request.prompt"}
					}
				},
				"response": {
					"images": {"$ref": "response.data.0.url"}
				}
			}]
		}
	}`
	if _, err := rt.Install(packProtocolPluginZipForTest(t, manifest), "custom-acme-image.beeftv-plugin"); err != nil {
		t.Fatalf("Install custom protocol plugin: %v", err)
	}

	// Simulate desktop storage migration followed by cleanup of the old directory.
	copyTreeForTest(t, oldDataDir, newDataDir)
	if err := os.RemoveAll(oldDataDir); err != nil {
		t.Fatalf("remove oldDataDir: %v", err)
	}

	// Boot runtime on the migrated dataDir (as happens after migration + app upgrade).
	rtMigrated, err := NewRuntime(newDataDir)
	if err != nil {
		t.Fatalf("NewRuntime(new): %v", err)
	}

	views := rtMigrated.List()
	pkgView, ok := ByID(views, "custom-community-tool")
	if !ok {
		t.Fatalf("expected custom-community-tool to survive migration")
	}
	if pkgView.Status != StatusEnabled {
		t.Fatalf("expected custom-community-tool enabled, got status=%q err=%q", pkgView.Status, pkgView.Error)
	}
	if !dirWithinRoot(newDataDir, pkgView.PackageDir) {
		t.Fatalf("expected packageDir relocated into newDataDir %q, got %q", newDataDir, pkgView.PackageDir)
	}
	if len(pkgView.SkillDirs) == 0 || !dirWithinRoot(newDataDir, pkgView.SkillDirs[0]) {
		t.Fatalf("expected SkillDirs relocated into newDataDir %q, got %v", newDataDir, pkgView.SkillDirs)
	}

	protoView, ok := ByID(views, "custom-acme-image")
	if !ok || protoView.Status != StatusEnabled || protoView.Source != OriginUploaded {
		t.Fatalf("expected custom-acme-image uploaded protocol plugin to survive migration, got %+v", protoView)
	}
	if _, ok := rtMigrated.Registry().Resolve("custom-acme-image"); !ok {
		t.Fatalf("expected custom-acme-image protocol adapter active in registry after migration")
	}
}
