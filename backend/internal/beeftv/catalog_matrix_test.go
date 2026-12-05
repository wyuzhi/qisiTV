package beeftv

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"infinite-canvas/backend/internal/workspace"
)

func TestFetchedBeefTVCatalogEveryModelHasTheCorrectGenerationFamily(t *testing.T) {
	raw, err := os.ReadFile("../../../fixtures/model-catalog/beeftv-20261013.json")
	if err != nil {
		t.Fatal(err)
	}
	var models []struct {
		ID        string   `json:"id"`
		Endpoints []string `json:"supported_endpoint_types"`
	}
	if err := json.Unmarshal(raw, &models); err != nil {
		t.Fatal(err)
	}
	if len(models) != 47 {
		t.Fatalf("fixture size %d", len(models))
	}
	for _, model := range models {
		want := "text"
		switch {
		case model.ID == "hy-asr-3.0-preview":
			want = ""
		case strings.Contains(model.ID, "image"):
			want = "image"
		case strings.Contains(model.ID, "speech") || strings.Contains(model.ID, "music"):
			want = "audio"
		case strings.Contains(model.ID, "video") || strings.HasPrefix(model.ID, "seedance-") || model.ID == "minimax-h3-max-turbo":
			want = "video"
		}
		capability, protocol := catalogCapabilityAndProtocol(CatalogModel{ID: model.ID, SupportedEndpointTypes: model.Endpoints})
		if capability != want || (want != "" && protocol == "") {
			t.Fatalf("%s: capability=%s protocol=%s expected=%s", model.ID, capability, protocol, want)
		}
	}
}

// 默认值必须落在真实目录里的对话模型上，否则新用户连上后没有可用的助手模型。
func TestFetchedBeefTVCatalogInitializesDeepSeekAssistantDefault(t *testing.T) {
	raw, err := os.ReadFile("../../../fixtures/model-catalog/beeftv-20261013.json")
	if err != nil {
		t.Fatal(err)
	}
	var wire []struct {
		ID        string   `json:"id"`
		Endpoints []string `json:"supported_endpoint_types"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil {
		t.Fatal(err)
	}
	models := make([]CatalogModel, 0, len(wire))
	for _, model := range wire {
		models = append(models, CatalogModel{ID: model.ID, SupportedEndpointTypes: model.Endpoints})
	}
	store, err := workspace.NewProviderConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := applyCatalog(store, models, "", "42", "9001"); err != nil {
		t.Fatal(err)
	}
	current, _, err := store.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if current.Config["assistantModel"] != "beeftv::"+DefaultManagedAssistantModel {
		t.Fatalf("assistant default = %v, want beeftv::%s", current.Config["assistantModel"], DefaultManagedAssistantModel)
	}
	if DefaultManagedAssistantModel != "deepseek-v4.1-flash" {
		t.Fatalf("assistant default moved to %q", DefaultManagedAssistantModel)
	}
}

func TestApplyCatalogInitializesOmniMediaReviewDefaultOnceAndPreservesUserChoice(t *testing.T) {
	if DefaultManagedMediaReviewModel != "qwen3.8-omni-flash" {
		t.Fatalf("media review default = %q, want qwen3.8-omni-flash", DefaultManagedMediaReviewModel)
	}
	omniCatalog := []CatalogModel{
		{
			ID:                     DefaultManagedAssistantModel,
			SupportedEndpointTypes: []string{"openai"},
		},
		{
			ID:                     DefaultManagedMediaReviewModel,
			SupportedEndpointTypes: []string{"openai"},
			InputModalities:        []string{"text", "image", "audio", "video"},
		},
	}

	// 1. Fresh authorization initializes both assistantModel and mediaReviewModel.
	freshStore, err := workspace.NewProviderConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := applyCatalog(freshStore, omniCatalog, "", "42", "auth-1"); err != nil {
		t.Fatal(err)
	}
	freshCfg, _, err := freshStore.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if got := freshCfg.Config["mediaReviewModel"]; got != "beeftv::"+DefaultManagedMediaReviewModel {
		t.Fatalf("fresh mediaReviewModel = %#v, want beeftv::%s", got, DefaultManagedMediaReviewModel)
	}

	// 2. Existing connected user upgrading (authorizationID == "", mediaReviewModel == "")
	// also receives the one-time Omni default when the catalog advertises full modalities.
	existingStore, err := workspace.NewProviderConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := existingStore.SaveLocalModelConfig([]byte(`{"assistantModel":"beeftv::deepseek-v4.1-flash","mediaReviewModel":"","channels":[{"id":"beeftv","models":["deepseek-v4.1-flash"]}]}`)); err != nil {
		t.Fatal(err)
	}
	if err := applyCatalog(existingStore, omniCatalog, "42", "42", ""); err != nil {
		t.Fatal(err)
	}
	upgradedCfg, _, err := existingStore.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if got := upgradedCfg.Config["mediaReviewModel"]; got != "beeftv::"+DefaultManagedMediaReviewModel {
		t.Fatalf("upgraded mediaReviewModel = %#v, want beeftv::%s", got, DefaultManagedMediaReviewModel)
	}

	// 3. Explicit clear by user after initialization must survive future refreshes.
	if err := existingStore.SaveLocalModelConfig([]byte(`{"assistantModel":"beeftv::deepseek-v4.1-flash","mediaReviewModel":"","channels":[{"id":"beeftv","models":["deepseek-v4.1-flash","qwen3.8-omni-flash"]}]}`)); err != nil {
		t.Fatal(err)
	}
	if err := applyCatalog(existingStore, omniCatalog, "42", "42", ""); err != nil {
		t.Fatal(err)
	}
	afterClearCfg, _, err := existingStore.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if got := afterClearCfg.Config["mediaReviewModel"]; got != "" {
		t.Fatalf("explicit clear overwritten on refresh: %#v", got)
	}

	// 4. Incomplete modality declaration (missing audio) must NOT auto-enable mediaReviewModel.
	partialStore, err := workspace.NewProviderConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	partialCatalog := []CatalogModel{
		{
			ID:                     DefaultManagedMediaReviewModel,
			SupportedEndpointTypes: []string{"openai"},
			InputModalities:        []string{"text", "image"},
		},
	}
	if err := applyCatalog(partialStore, partialCatalog, "", "42", "auth-2"); err != nil {
		t.Fatal(err)
	}
	partialCfg, _, err := partialStore.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := partialCfg.Config["mediaReviewModel"].(string); got != "" {
		t.Fatalf("partial-modality model should not auto-initialize mediaReviewModel, got %q", got)
	}

	// 5. Saved modelAliases on builtin beeftv channel survive preset merge and resolve
	// DefaultManagedMediaReviewModel to the aliased upstream model ID.
	aliasStore, err := workspace.NewProviderConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := aliasStore.SaveLocalModelConfig([]byte(`{"channels":[{"id":"beeftv","modelAliases":{"qwen3.8-omni-flash":"ali-omni-alias"}}]}`)); err != nil {
		t.Fatal(err)
	}
	aliasedCatalog := []CatalogModel{
		{
			ID:                     "ali-omni-alias",
			SupportedEndpointTypes: []string{"openai"},
			InputModalities:        []string{"text", "image", "audio", "video"},
		},
	}
	if err := applyCatalog(aliasStore, aliasedCatalog, "", "42", "auth-alias"); err != nil {
		t.Fatal(err)
	}
	aliasCfg, _, err := aliasStore.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if got := aliasCfg.Config["mediaReviewModel"]; got != "beeftv::ali-omni-alias" {
		t.Fatalf("aliased mediaReviewModel = %#v, want beeftv::ali-omni-alias", got)
	}
}
