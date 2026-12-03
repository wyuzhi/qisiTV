package localmount

import (
	"os/exec"
	"strings"
	"testing"
)

func TestLocalMountDoesNotDependOnApp(t *testing.T) {
	cmd := exec.Command("go", "list", "-deps", "./internal/localmount")
	cmd.Dir = "../.."
	output, err := cmd.Output()
	if err != nil {
		t.Fatalf("list localmount dependencies: %v", err)
	}
	for _, dep := range strings.Fields(string(output)) {
		if dep == "infinite-canvas/backend/internal/app" {
			t.Fatal("localmount package must never import internal/app")
		}
	}
}
