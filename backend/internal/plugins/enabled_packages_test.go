package plugins

import (
	"testing"
)

func TestEnabledPackagesIncludesPackageSHA256AcrossSameVersionReload(t *testing.T) {
	rt, err := NewRuntime(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	svc := New(rt, nil)
	svc.SetPackageFetcher(copyPackageFetcher)

	src := t.TempDir()
	writePluginFolder(t, src, map[string]string{
		"package.json": `{"name":"beeftv-plugin-sha-reload","version":"0.1.0","beeftv":{"name":"SHA Reload","client":"./client.js"}}`,
		"client.js":    "export function activate() { return 1; }\n",
	})
	if _, err := svc.InstallPackage(src, ""); err != nil {
		t.Fatalf("first InstallPackage failed: %v", err)
	}
	first := findEnabledPackage(svc.EnabledPackages(), "beeftv-plugin-sha-reload")
	if first == nil || len(first.PackageSHA256) != 64 {
		t.Fatalf("expected 64-hex PackageSHA256 on EnabledPackageView, got %+v", first)
	}

	writePluginFolder(t, src, map[string]string{
		"package.json": `{"name":"beeftv-plugin-sha-reload","version":"0.1.0","beeftv":{"name":"SHA Reload","client":"./client.js"}}`,
		"client.js":    "export function activate() { return 2; }\n",
	})
	if _, err := svc.InstallPackage(src, ""); err != nil {
		t.Fatalf("second InstallPackage failed: %v", err)
	}
	second := findEnabledPackage(svc.EnabledPackages(), "beeftv-plugin-sha-reload")
	if second == nil || len(second.PackageSHA256) != 64 {
		t.Fatalf("expected 64-hex PackageSHA256 after reload, got %+v", second)
	}
	if first.PackageSHA256 == second.PackageSHA256 {
		t.Fatalf("expected PackageSHA256 to change on same-version content update, both were %q", second.PackageSHA256)
	}
}

func findEnabledPackage(items []EnabledPackageView, id string) *EnabledPackageView {
	for i := range items {
		if items[i].ID == id {
			return &items[i]
		}
	}
	return nil
}
