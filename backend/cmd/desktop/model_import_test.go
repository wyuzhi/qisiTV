package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"infinite-canvas/backend/internal/bootstrap"
)

func TestImportLocalModelCancelReturnsCleanlyWithoutError(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	app.wailsCtx = context.Background()
	importCalled := false
	app.importLocalModelFn = func(string) (bootstrap.ImportedLocalModel, error) {
		importCalled = true
		return bootstrap.ImportedLocalModel{}, nil
	}
	for _, cancelledPath := range []string{"", "   ", "\t\n"} {
		app.chooseOpenModelPath = func(context.Context) (string, error) { return cancelledPath, nil }
		result, err := app.ImportLocalModel()
		if err != nil {
			t.Fatalf("cancelled path %q returned error: %v", cancelledPath, err)
		}
		if !result.Cancelled || result.ResourceID != "" || importCalled {
			t.Fatalf("cancelled path %q = %+v, importCalled=%v", cancelledPath, result, importCalled)
		}
	}
}

func TestImportLocalModelRejectsWhenNotReadyOrCancelledContext(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	if _, err := app.ImportLocalModel(); err == nil {
		t.Fatal("expected error when wailsCtx is nil")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	app.wailsCtx = ctx
	if _, err := app.ImportLocalModel(); err == nil {
		t.Fatal("expected error when wailsCtx is already cancelled")
	}
}

func TestImportLocalModelImportsValidGLBAndGLTFAndRejectsInvalidFiles(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	if err := app.start(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer app.stop(context.Background())
	app.wailsCtx = context.Background()

	dir := t.TempDir()
	glbPath := filepath.Join(dir, "hero_actor.glb")
	glbBytes := []byte("glTF\x02\x00\x00\x00\x14\x00\x00\x00\x00\x00\x00\x00")
	if err := os.WriteFile(glbPath, glbBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	app.chooseOpenModelPath = func(context.Context) (string, error) { return glbPath, nil }
	res, err := app.ImportLocalModel()
	if err != nil {
		t.Fatalf("ImportLocalModel(.glb) failed: %v", err)
	}
	if res.Cancelled || res.ResourceID == "" || res.FileName != "hero_actor.glb" || res.Size != int64(len(glbBytes)) || res.MimeType != "model/gltf-binary" {
		t.Fatalf("unexpected glb result: %+v", res)
	}
	storedPath := desktopResourcePath(t, app, res.ResourceID)
	gotBytes, err := os.ReadFile(storedPath)
	if err != nil || string(gotBytes) != string(glbBytes) {
		t.Fatalf("stored glb mismatch: err=%v len=%d", err, len(gotBytes))
	}

	gltfPath := filepath.Join(dir, "prop.gltf")
	gltfBytes := []byte(`{"asset":{"version":"2.0"}}`)
	if err := os.WriteFile(gltfPath, gltfBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	app.chooseOpenModelPath = func(context.Context) (string, error) { return gltfPath, nil }
	gltfRes, err := app.ImportLocalModel()
	if err != nil {
		t.Fatalf("ImportLocalModel(.gltf) failed: %v", err)
	}
	if gltfRes.Cancelled || gltfRes.ResourceID == "" || gltfRes.FileName != "prop.gltf" || gltfRes.MimeType != "model/gltf+json" {
		t.Fatalf("unexpected gltf result: %+v", gltfRes)
	}

	badExtPath := filepath.Join(dir, "picture.png")
	if err := os.WriteFile(badExtPath, []byte("png"), 0o600); err != nil {
		t.Fatal(err)
	}
	emptyGLBPath := filepath.Join(dir, "empty.glb")
	if err := os.WriteFile(emptyGLBPath, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		path string
		want string
	}{
		{name: "unsupported ext", path: badExtPath, want: ".glb"},
		{name: "directory", path: dir, want: ".glb"},
		{name: "missing file", path: filepath.Join(dir, "missing.glb"), want: "无法读取"},
		{name: "empty glb", path: emptyGLBPath, want: "为空"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			app.chooseOpenModelPath = func(context.Context) (string, error) { return tc.path, nil }
			if _, err := app.ImportLocalModel(); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("ImportLocalModel(%s) err = %v, want substring %q", tc.name, err, tc.want)
			}
		})
	}
}

func TestImportLocalModelPreventsConcurrentDialogStacking(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	app.wailsCtx = context.Background()
	started := make(chan struct{})
	release := make(chan struct{})
	app.chooseOpenModelPath = func(context.Context) (string, error) {
		close(started)
		<-release
		return "", nil
	}

	done := make(chan ImportedLocalModelResult, 1)
	go func() {
		res, _ := app.ImportLocalModel()
		done <- res
	}()
	<-started

	second, err := app.ImportLocalModel()
	if err != nil || !second.Cancelled {
		t.Fatalf("concurrent ImportLocalModel = (%+v, %v), want cancelled no-op", second, err)
	}
	close(release)
	first := <-done
	if !first.Cancelled {
		t.Fatalf("first ImportLocalModel = %+v, want cancelled", first)
	}
}

func TestModelOpenDialogOptionsProvidesPlatformFiltersAndExistingDir(t *testing.T) {
	dir := t.TempDir()
	for _, platform := range []string{"windows", "darwin", "linux"} {
		opts := modelOpenDialogOptions(dir, platform)
		if opts.Title != "选择 3D 模型文件" || opts.DefaultDirectory != dir {
			t.Fatalf("%s options = %+v", platform, opts)
		}
		if len(opts.Filters) != 1 || opts.Filters[0].Pattern != "*.glb;*.gltf" {
			t.Fatalf("%s filters = %+v", platform, opts.Filters)
		}
	}
}
