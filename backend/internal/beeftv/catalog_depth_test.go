package beeftv

import "testing"

func TestCatalogClearsGenerationForDepthCaptureToolOnlyModel(t *testing.T) {
	model := CatalogModel{
		ID:                       "video-depth-anything-small-beeftv",
		MediaCapabilitiesVersion: "v1",
		MediaCapabilities: map[string]MediaCapability{
			"video": {
				Operations:     []string{"depth_capture"},
				Options:        []string{},
				ReferenceKinds: []string{"video"},
				MaxOutputs:     1,
			},
		},
	}
	if !catalogClearsGeneration(model) {
		t.Fatal("expected dedicated depth_capture model to clear generic generation capability")
	}
}
