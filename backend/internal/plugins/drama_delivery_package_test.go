package plugins_test

import (
	"path/filepath"
	"testing"

	"infinite-canvas/backend/internal/protocol"
)

func TestOfficialDramaDeliveryPluginPackageValid(t *testing.T) {
	pkgDir, err := filepath.Abs(filepath.Join("..", "..", "..", "plugin-packages", "beeftv-plugin-drama-delivery"))
	if err != nil {
		t.Fatal(err)
	}
	pkg, err := protocol.ParsePluginPackageDir(pkgDir)
	if err != nil {
		t.Fatalf("ParsePluginPackageDir(beeftv-plugin-drama-delivery) failed: %v", err)
	}
	if pkg.Manifest.Metadata.ID != "beeftv-plugin-drama-delivery" {
		t.Fatalf("unexpected plugin id: %q", pkg.Manifest.Metadata.ID)
	}
	if pkg.Manifest.Client != "./client/index.js" {
		t.Fatalf("unexpected client entry: %q", pkg.Manifest.Client)
	}
	if len(pkg.SkillDirs) == 0 {
		t.Fatalf("expected pi.skills entry for beeftv-drama-delivery")
	}
}
