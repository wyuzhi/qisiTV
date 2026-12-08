package workspace

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestPreRenameRedactedConfigPreservesConfiguredSecret(t *testing.T) {
	old := map[string]any{"apiKey": "fixture-secret"}
	for _, placeholder := range []string{"__BEEFTV_REDACTED__", RedactedSecret} {
		incoming := map[string]any{"apiKey": placeholder}
		preserveSecrets(incoming, old)
		if incoming["apiKey"] != "fixture-secret" {
			t.Fatal("rename overwrote configured secret")
		}
	}
}

func TestProviderConfigMigratesLegacyBeefTVStateWithoutLosingLocalChoices(t *testing.T) {
	dir := t.TempDir()
	legacy := `{
        "channels":[{"id":"beeftv","name":"BeefTV old","baseUrl":"https://old.invalid","apiKey":"local-secret","headers":[{"name":"X-Site","value":"desktop"}],"enabled":false,"models":["legacy-model"],"modelProfiles":[{"model":"seedance-2.0-fast","protocol":"newapi-channel-1","capability":"video"}]}],
        "imageModel":"beeftv::gpt-image-2","videoModel":"beeftv::seedance-2.0-fast","textModel":"beeftv::gpt-5.6-sol","audioModel":"beeftv::minimax-music-v3.0"
    }`
	if err := os.WriteFile(filepath.Join(dir, LocalProviderConfigFile), []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	store, err := NewProviderConfig(dir)
	if err != nil {
		t.Fatal(err)
	}

	effective, health, err := store.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if health != ConfigHealthMigrated {
		t.Fatalf("health = %q", health)
	}
	channel := requireEffectiveChannel(t, effective, "beeftv")
	if channel["name"] != "BeefTV" || channel["baseUrl"] != "https://beeftv.cn" {
		t.Fatal("preset-owned identity was not repaired")
	}
	if channel["apiKey"] != "local-secret" || channel["enabled"] != false {
		t.Fatal("local channel state was not preserved")
	}
	headers, _ := channel["headers"].([]any)
	if len(headers) != 1 {
		t.Fatalf("local headers were not preserved: %#v", channel["headers"])
	}
	profiles, _ := channel["modelProfiles"].([]any)
	if len(profiles) != 1 {
		t.Fatalf("fetched model profiles were not preserved: %#v", profiles)
	}
	models, ok := channel["models"].([]any)
	if !ok || len(models) != 1 || models[0] != "legacy-model" {
		t.Fatalf("fetched model catalog was not preserved as JSON slice: %#v", channel["models"])
	}
	for key, want := range map[string]string{
		"imageModel": "beeftv::gpt-image-2", "videoModel": "beeftv::seedance-2.0-fast",
		"textModel": "beeftv::gpt-5.6-sol", "audioModel": "beeftv::minimax-music-v3.0",
	} {
		if effective.Config[key] != want {
			t.Fatalf("%s = %#v", key, effective.Config[key])
		}
	}
}

func TestProviderConfigSeedsPreferredServicesWhenLocalStateIsMissing(t *testing.T) {
	store, err := NewProviderConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	effective, health, err := store.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if health != ConfigHealthDefault {
		t.Fatalf("health = %q", health)
	}
	channel := requireEffectiveChannel(t, effective, "likeai")
	if channel["apiKey"] != "" || channel["enabled"] != true || len(effective.Config["channels"].([]any)) != 2 {
		t.Fatal("unexpected seeded local state")
	}
}

func TestProviderConfigRecoversLastValidBackup(t *testing.T) {
	dir := t.TempDir()
	store, err := NewProviderConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SaveLocalModelConfig([]byte(`{"channels":[{"id":"beeftv","apiKey":"first-secret","enabled":true}]}`)); err != nil {
		t.Fatal(err)
	}
	if err := store.SaveLocalModelConfig([]byte(`{"channels":[{"id":"beeftv","apiKey":"second-secret","enabled":true}]}`)); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, LocalProviderConfigFile), []byte(`{"schemaVersion":`), 0o600); err != nil {
		t.Fatal(err)
	}

	effective, health, err := store.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if health != ConfigHealthRecovered {
		t.Fatalf("health = %q", health)
	}
	if got := requireEffectiveChannel(t, effective, "beeftv")["apiKey"]; got != "first-secret" {
		t.Fatal("recovered credential does not match the last valid backup")
	}
}

func TestProviderConfigCommittedRevisionOnlyAdvancesAfterValidWrite(t *testing.T) {
	store, err := NewProviderConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SaveLocalModelConfig([]byte(`{"channels":[{"id":"beeftv","apiKey":"secret","enabled":true}]}`)); err != nil {
		t.Fatal(err)
	}
	first, _, err := store.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SaveLocalModelConfig([]byte(`{"channels":`)); err == nil {
		t.Fatal("invalid config was accepted")
	}
	second, _, err := store.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if first.Revision != 1 || second.Revision != first.Revision {
		t.Fatalf("revisions = %d then %d", first.Revision, second.Revision)
	}
}

func TestProviderConfigIdenticalSaveKeepsRevision(t *testing.T) {
	store, err := NewProviderConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	body := []byte(`{"channels":[{"id":"custom","apiKey":"test-secret","enabled":true}]}`)
	revision, err := store.SaveLocalModelConfigRevision(body, 0)
	if err != nil {
		t.Fatal(err)
	}
	repeated, err := store.SaveLocalModelConfigRevision([]byte(`{"channels":[{"enabled":true,"apiKey":"__BEEFTV_REDACTED__","id":"custom"}]}`), revision)
	if err != nil {
		t.Fatal(err)
	}
	if repeated != revision {
		t.Fatalf("unchanged settings advanced revision: %d -> %d", revision, repeated)
	}
	revision, _, err = store.UpdateCatalog("", func(map[string]any) (CatalogDefaults, error) { return CatalogDefaults{}, nil })
	if err != nil {
		t.Fatal(err)
	}
	if _, changed, err := store.UpdateCatalog("connection", func(map[string]any) (CatalogDefaults, error) { return CatalogDefaults{}, nil }); err != nil || changed {
		t.Fatalf("no-op catalog update failed or changed: changed=%v err=%v", changed, err)
	}
	doc, err := store.loadPrimaryDocument()
	if err != nil {
		t.Fatal(err)
	}
	if doc.Revision != revision || doc.AssistantDefaultAuthorization != "connection" {
		t.Fatalf("no-op catalog lost initialization or changed revision: revision=%d marker=%q", doc.Revision, doc.AssistantDefaultAuthorization)
	}
	if _, changed, err := store.UpdateCatalog("connection", func(map[string]any) (CatalogDefaults, error) { return CatalogDefaults{}, nil }); err != nil || changed {
		t.Fatalf("repeated catalog update failed or changed: changed=%v err=%v", changed, err)
	}
	doc, err = store.loadPrimaryDocument()
	if err != nil {
		t.Fatal(err)
	}
	if doc.Revision != revision {
		t.Fatalf("repeated catalog advanced revision: %d -> %d", revision, doc.Revision)
	}
}

func TestCatalogConnectionPreservesLatestAssistantSelectionAndClear(t *testing.T) {
	store, err := NewProviderConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	channel := `"channels":[{"id":"independent","apiKey":"test-secret","models":["chosen-model"]}]`

	for _, selection := range []string{`,"assistantModel":"independent::chosen-model"`, `,"assistantModel":""`, ""} {
		if err := store.SaveLocalModelConfig([]byte(`{` + channel + selection + `}`)); err != nil {
			t.Fatal(err)
		}
		before, err := store.loadPrimaryDocument()
		if err != nil {
			t.Fatal(err)
		}
		if _, _, err := store.UpdateCatalog("new-connection"+selection, func(config map[string]any) (CatalogDefaults, error) {
			config["assistantModel"] = "other::model"
			return CatalogDefaults{AssistantModel: "other::model"}, nil
		}); err != nil {
			t.Fatal(err)
		}
		after, err := store.loadPrimaryDocument()
		if err != nil {
			t.Fatal(err)
		}
		if after.Config["assistantModel"] != before.Config["assistantModel"] {
			t.Fatal("catalog overwrote a newer assistant selection", selection)
		}
	}
}

func TestProviderConfigSeparateHandlesSharePathMutexAndCAS(t *testing.T) {
	dir := t.TempDir()
	first, err := NewProviderConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	second, err := NewProviderConfig(filepath.Join(dir, "."))
	if err != nil {
		t.Fatal(err)
	}
	if first.mu == nil || first.mu != second.mu {
		t.Fatal("handles for one workspace path must share a mutex")
	}
	if err := first.SaveLocalModelConfig([]byte(`{"channels":[{"id":"direct","apiKey":"kept-secret"}]}`)); err != nil {
		t.Fatal(err)
	}
	effective, _, err := first.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	revision := effective.Revision

	var (
		wg       sync.WaitGroup
		success  atomic.Int32
		conflict atomic.Int32
		other    atomic.Int32
	)
	start := make(chan struct{})
	for _, store := range []*ProviderConfig{first, second} {
		store := store
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			_, saveErr := store.SaveLocalModelConfigRevision([]byte(`{"channels":[{"id":"direct","apiKey":"kept-secret","label":"updated"}]}`), revision)
			switch {
			case saveErr == nil:
				success.Add(1)
			case errors.Is(saveErr, ErrProviderConfigRevisionConflict):
				conflict.Add(1)
			default:
				other.Add(1)
			}
		}()
	}
	close(start)
	wg.Wait()
	if success.Load() != 1 || conflict.Load() != 1 || other.Load() != 0 {
		t.Fatalf("concurrent CAS results: success=%d conflict=%d other=%d", success.Load(), conflict.Load(), other.Load())
	}
	raw, err := first.ReadLocalModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(raw, []byte("kept-secret")) {
		t.Fatal("committed config dropped the credential")
	}
}

func TestProviderConfigRedactedUpdatePreservesCredentialsAcrossHandles(t *testing.T) {
	dir := t.TempDir()
	writer, err := NewProviderConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := writer.SaveLocalModelConfig([]byte(`{"channels":[{"id":"direct","apiKey":"kept-secret"}]}`)); err != nil {
		t.Fatal(err)
	}
	reader, err := NewProviderConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	redacted, err := reader.ReadRedactedModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(redacted, []byte("kept-secret")) || !bytes.Contains(redacted, []byte(RedactedSecret)) {
		t.Fatal("redacted view leaked or dropped the secret marker")
	}
	var view map[string]any
	if err := json.Unmarshal(redacted, &view); err != nil {
		t.Fatal(err)
	}
	view["label"] = "from-other-handle"
	updated, err := json.Marshal(view)
	if err != nil {
		t.Fatal(err)
	}
	if err := reader.SaveLocalModelConfig(updated); err != nil {
		t.Fatal(err)
	}
	raw, err := writer.ReadLocalModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(raw, []byte("kept-secret")) || !bytes.Contains(raw, []byte("from-other-handle")) {
		t.Fatal("redacted update did not preserve the credential")
	}
}

func TestProviderConfigCorruptExistingFileWithoutBackupIsUnchanged(t *testing.T) {
	dir := t.TempDir()
	store, err := NewProviderConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SaveLocalModelConfig([]byte(`{"channels":[{"id":"direct","apiKey":"kept-secret"}]}`)); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(dir, LocalProviderConfigFile+".bak")); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, LocalProviderConfigFile)
	corrupt := []byte(`{"schemaVersion":`)
	if err := os.WriteFile(path, corrupt, 0o600); err != nil {
		t.Fatal(err)
	}
	requireSafeError(t, store.SaveLocalModelConfig([]byte(`{"channels":[{"id":"direct","apiKey":"replacement"}]}`)), ErrMalformedProviderConfig, "kept-secret", "replacement")
	other, err := NewProviderConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	_, revErr := other.SaveLocalModelConfigRevision([]byte(`{"channels":[]}`), 1)
	requireSafeError(t, revErr, ErrMalformedProviderConfig)
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(after, corrupt) {
		t.Fatal("corrupt existing file was modified")
	}
}

func TestProviderConfigMalformedRevisionRejectsMutation(t *testing.T) {
	dir := t.TempDir()
	store, err := NewProviderConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, LocalProviderConfigFile)
	malformed := []byte(`{"schemaVersion":1,"revision":-1,"config":{"channels":[]}}`)
	if err := os.WriteFile(path, malformed, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.LoadEffectiveModelConfig(); err == nil {
		t.Fatal("negative revision was accepted")
	}
	if err := store.SaveLocalModelConfig([]byte(`{"channels":[]}`)); err == nil {
		t.Fatal("malformed revision was overwritten")
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(after, malformed) {
		t.Fatal("malformed revision file was modified")
	}
}

func TestProviderConfigCrossWorkspaceSavesAreIndependent(t *testing.T) {
	leftDir := t.TempDir()
	rightDir := t.TempDir()
	left, err := NewProviderConfig(leftDir)
	if err != nil {
		t.Fatal(err)
	}
	right, err := NewProviderConfig(rightDir)
	if err != nil {
		t.Fatal(err)
	}
	if left.mu == right.mu {
		t.Fatal("distinct workspace paths must not share a mutex")
	}

	left.mu.Lock()
	done := make(chan error, 1)
	go func() {
		done <- right.SaveLocalModelConfig([]byte(`{"channels":[{"id":"right","apiKey":"right-secret"}]}`))
	}()
	select {
	case err := <-done:
		left.mu.Unlock()
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		left.mu.Unlock()
		t.Fatal("save on another workspace blocked behind an unrelated mutex")
	}

	if err := left.SaveLocalModelConfig([]byte(`{"channels":[{"id":"left","apiKey":"left-secret"}]}`)); err != nil {
		t.Fatal(err)
	}
	leftRaw, err := left.ReadLocalModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	rightRaw, err := right.ReadLocalModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(leftRaw, []byte("left-secret")) || bytes.Contains(leftRaw, []byte("right-secret")) {
		t.Fatal("left workspace mixed credentials")
	}
	if !bytes.Contains(rightRaw, []byte("right-secret")) || bytes.Contains(rightRaw, []byte("left-secret")) {
		t.Fatal("right workspace mixed credentials")
	}
}

func TestProviderConfigInterruptedTempDoesNotReplaceLiveFile(t *testing.T) {
	dir := t.TempDir()
	store, err := NewProviderConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SaveLocalModelConfig([]byte(`{"channels":[{"id":"direct","apiKey":"kept-secret"}]}`)); err != nil {
		t.Fatal(err)
	}
	live := filepath.Join(dir, LocalProviderConfigFile)
	before, err := os.ReadFile(live)
	if err != nil {
		t.Fatal(err)
	}
	leftover := filepath.Join(dir, ".local-model-config-interrupted")
	if err := os.WriteFile(leftover, []byte(`{"schemaVersion":1,"revision":99,"config":{"channels":[{"id":"direct","apiKey":"replacement"}]}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	raw, err := store.ReadLocalModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(raw, []byte("kept-secret")) {
		t.Fatal("live config was not retained")
	}
	after, err := os.ReadFile(live)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(before, after) {
		t.Fatal("leftover temp replaced the live config")
	}
}

func TestProviderConfigRemoveChannelDoesNotCopySecretToNewID(t *testing.T) {
	dir := t.TempDir()
	store, err := NewProviderConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SaveLocalModelConfig([]byte(`{"channels":[{"id":"channel-a","apiKey":"secret-a"}]}`)); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, LocalProviderConfigFile)
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	redacted := []byte(`{"channels":[{"id":"channel-b","apiKey":"` + RedactedSecret + `"}]}`)
	err = store.SaveLocalModelConfig(redacted)
	requireSafeError(t, err, ErrUnmatchedRedactedSecret, "secret-a")
	requireFileUnchanged(t, path, before)

	if err := store.SaveLocalModelConfig([]byte(`{"channels":[{"id":"channel-b","apiKey":"secret-b"}]}`)); err != nil {
		t.Fatal(err)
	}
	raw, err := store.ReadLocalModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(raw, []byte("secret-a")) || !bytes.Contains(raw, []byte("secret-b")) {
		t.Fatal("new channel inherited another channel's credential")
	}
}

func TestProviderConfigReorderedIDsPreserveOwnSecrets(t *testing.T) {
	dir := t.TempDir()
	store, err := NewProviderConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SaveLocalModelConfig([]byte(`{"channels":[{"id":"channel-a","apiKey":"secret-a"},{"id":"channel-b","apiKey":"secret-b"}]}`)); err != nil {
		t.Fatal(err)
	}
	reordered := []byte(`{"channels":[{"id":"channel-b","apiKey":"` + RedactedSecret + `"},{"id":"channel-a","apiKey":"` + RedactedSecret + `"}]}`)
	if err := store.SaveLocalModelConfig(reordered); err != nil {
		t.Fatal(err)
	}
	body, err := os.ReadFile(filepath.Join(dir, LocalProviderConfigFile))
	if err != nil {
		t.Fatal(err)
	}
	document, _, err := store.decodeStoredDocument(body)
	if err != nil {
		t.Fatal(err)
	}
	channels, _ := document.Config["channels"].([]any)
	if len(channels) != 2 {
		t.Fatalf("stored channel count = %d", len(channels))
	}
	first, _ := channels[0].(map[string]any)
	second, _ := channels[1].(map[string]any)
	if first["id"] != "channel-b" || first["apiKey"] != "secret-b" {
		t.Fatal("reordered channel-b lost its own credential")
	}
	if second["id"] != "channel-a" || second["apiKey"] != "secret-a" {
		t.Fatal("reordered channel-a lost its own credential")
	}
}

func TestProviderConfigDuplicateAndInvalidIDsDoNotAlias(t *testing.T) {
	dir := t.TempDir()
	store, err := NewProviderConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SaveLocalModelConfig([]byte(`{"channels":[{"id":"channel-a","apiKey":"secret-a"},{"id":"channel-b","apiKey":"secret-b"}]}`)); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, LocalProviderConfigFile)
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	duplicate := []byte(`{"channels":[{"id":"channel-a","apiKey":"` + RedactedSecret + `"},{"id":"channel-a","apiKey":"` + RedactedSecret + `"}]}`)
	requireSafeError(t, store.SaveLocalModelConfig(duplicate), ErrInvalidProviderIdentity, "secret-a", "secret-b")
	requireFileUnchanged(t, path, before)

	for _, body := range [][]byte{
		[]byte(`{"channels":[{"id":1,"apiKey":"` + RedactedSecret + `"}]}`),
		[]byte(`{"channels":[{"id":"","apiKey":"` + RedactedSecret + `"}]}`),
		[]byte(`{"channels":[{"id":null,"apiKey":"` + RedactedSecret + `"}]}`),
		[]byte(`{"channels":[{"id":{"nested":true},"apiKey":"` + RedactedSecret + `"}]}`),
	} {
		requireSafeError(t, store.SaveLocalModelConfig(body), ErrInvalidProviderIdentity, "secret-a", "secret-b")
		requireFileUnchanged(t, path, before)
	}

	storedDuplicate := []byte(`{"schemaVersion":1,"revision":2,"config":{"channels":[{"id":"channel-a","apiKey":"secret-a"},{"id":"channel-a","apiKey":"secret-other"}]},"presetVersions":{}}`)
	if err := os.WriteFile(path, storedDuplicate, 0o600); err != nil {
		t.Fatal(err)
	}
	incoming := []byte(`{"channels":[{"id":"channel-a","apiKey":"` + RedactedSecret + `"}]}`)
	requireSafeError(t, store.SaveLocalModelConfig(incoming), ErrInvalidProviderIdentity, "secret-a", "secret-other")
	requireFileUnchanged(t, path, storedDuplicate)
}

func TestProviderConfigNullPrimaryWithoutBackupIsUnchanged(t *testing.T) {
	dir := t.TempDir()
	store, err := NewProviderConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SaveLocalModelConfig([]byte(`{"channels":[{"id":"direct","apiKey":"first-secret"}]}`)); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(dir, LocalProviderConfigFile+".bak")); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, LocalProviderConfigFile)
	if err := os.WriteFile(path, []byte("null"), 0o600); err != nil {
		t.Fatal(err)
	}
	requireSafeError(t, store.SaveLocalModelConfig([]byte(`{"channels":[{"id":"direct","apiKey":"replacement"}]}`)), ErrProviderConfigNotObject, "first-secret", "replacement")
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(bytes.TrimSpace(after)) != "null" {
		t.Fatal("null primary was modified")
	}

	envelope := []byte(`{"schemaVersion":1,"revision":1,"config":null}`)
	if err := os.WriteFile(path, envelope, 0o600); err != nil {
		t.Fatal(err)
	}
	requireSafeError(t, store.SaveLocalModelConfig([]byte(`{"channels":[]}`)), ErrMalformedProviderConfig)
	requireFileUnchanged(t, path, envelope)
}

func TestProviderConfigRejectsNullIncomingWithoutReplacingSecrets(t *testing.T) {
	dir := t.TempDir()
	store, err := NewProviderConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SaveLocalModelConfig([]byte(`{"channels":[{"id":"direct","apiKey":"kept-secret"}]}`)); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, LocalProviderConfigFile)
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	requireSafeError(t, store.SaveLocalModelConfig([]byte("null")), ErrProviderConfigNotObject, "kept-secret")
	requireSafeError(t, store.SaveLocalModelConfig([]byte(`["channels"]`)), ErrProviderConfigNotObject, "kept-secret")
	requireFileUnchanged(t, path, before)
	raw, err := store.ReadLocalModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(raw, []byte("kept-secret")) {
		t.Fatal("null incoming replaced stored credentials")
	}
}

func TestProviderConfigSymlinkAliasSharesLock(t *testing.T) {
	base := t.TempDir()
	real := filepath.Join(base, "real")
	if err := os.Mkdir(real, 0o700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(base, "alias")
	if err := os.Symlink(real, alias); err != nil {
		t.Fatal(err)
	}
	first, err := NewProviderConfig(real)
	if err != nil {
		t.Fatal(err)
	}
	second, err := NewProviderConfig(alias)
	if err != nil {
		t.Fatal(err)
	}
	if first.mu == nil || first.mu != second.mu || first.dataDir != second.dataDir {
		t.Fatal("symlink alias did not share the canonical workspace lock")
	}
	nested, err := NewProviderConfig(filepath.Join(alias, "child"))
	if err != nil {
		t.Fatal(err)
	}
	otherNested, err := NewProviderConfig(filepath.Join(real, "child"))
	if err != nil {
		t.Fatal(err)
	}
	if nested.mu != otherNested.mu {
		t.Fatal("missing suffix under a symlink alias used a different lock")
	}
}

func TestProviderConfigSymlinkLoopFailsSafely(t *testing.T) {
	dir := t.TempDir()
	left := filepath.Join(dir, "left")
	right := filepath.Join(dir, "right")
	if err := os.Symlink(right, left); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(left, right); err != nil {
		t.Fatal(err)
	}
	_, err := NewProviderConfig(left)
	if err == nil {
		t.Fatal("symlink loop was accepted")
	}
	if strings.Contains(err.Error(), RedactedSecret) || strings.Contains(err.Error(), "apiKey") {
		t.Fatal("path error exposed a credential")
	}

	blocked := filepath.Join(dir, "file")
	if err := os.WriteFile(blocked, []byte("not-a-dir"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = NewProviderConfig(filepath.Join(blocked, "child"))
	if err == nil {
		t.Fatal("path through a file was accepted")
	}
}

func requireSafeError(t *testing.T, err, want error, secrets ...string) {
	t.Helper()
	if err == nil {
		t.Fatal("expected error")
	}
	if want != nil && !errors.Is(err, want) {
		t.Fatalf("error type mismatch")
	}
	text := err.Error()
	if strings.Contains(text, RedactedSecret) {
		t.Fatal("error exposed the redaction marker")
	}
	for _, secret := range secrets {
		if secret != "" && strings.Contains(text, secret) {
			t.Fatal("error exposed a credential")
		}
	}
}

func requireFileUnchanged(t *testing.T, path string, before []byte) {
	t.Helper()
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(after, before) {
		t.Fatal("existing config file was modified")
	}
}

func requireEffectiveChannel(t *testing.T, effective EffectiveModelConfig, id string) map[string]any {
	t.Helper()
	raw, ok := effective.Config["channels"].([]any)
	if !ok {
		body, _ := json.Marshal(effective.Config["channels"])
		t.Fatalf("channels are not an array: %s", body)
	}
	for _, item := range raw {
		channel, _ := item.(map[string]any)
		if channel["id"] == id {
			return channel
		}
	}
	t.Fatalf("channel %q missing", id)
	return nil
}

// 新授权只补空缺：已保存的助手选择只要还在本次写入的目录里就保留，
// 重连和换账号都不能把用户选过的模型改成默认值，即使该模型已不在新目录里：
// 这时保留原值、由界面提示重新选择，而不是自动换一个模型。
func TestUpdateCatalogPreservesSavedSelection(t *testing.T) {
	for _, tc := range []struct {
		name     string
		saved    string
		channels string
		want     string
	}{
		{
			name:     "saved model still listed",
			saved:    "beeftv::claude-opus-5-5",
			channels: `[{"id":"beeftv","models":["deepseek-v4.1-flash","claude-opus-5-5"]}]`,
			want:     "beeftv::claude-opus-5-5",
		},
		{
			name:     "saved model only through alias",
			saved:    "beeftv::upstream-flash",
			channels: `[{"id":"beeftv","models":["deepseek-v4.1-flash"],"modelAliases":{"deepseek-v4.1-flash":"upstream-flash"}}]`,
			want:     "beeftv::upstream-flash",
		},
		{
			name:     "saved custom channel model",
			saved:    "custom::chat-x",
			channels: `[{"id":"beeftv","models":["deepseek-v4.1-flash"]},{"id":"custom","models":["chat-x"]}]`,
			want:     "custom::chat-x",
		},
		{
			name:     "saved model gone from catalog",
			saved:    "beeftv::claude-opus-5-5",
			channels: `[{"id":"beeftv","models":["deepseek-v4.1-flash"]}]`,
			want:     "beeftv::claude-opus-5-5",
		},
		{
			name:     "saved model gone and no default available",
			saved:    "beeftv::claude-opus-5-5",
			channels: `[{"id":"beeftv","models":[]}]`,
			want:     "beeftv::claude-opus-5-5",
		},
		{
			name:     "no saved choice",
			saved:    "",
			channels: `[{"id":"beeftv","models":["deepseek-v4.1-flash"]}]`,
			want:     "",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store, err := NewProviderConfig(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			seed := `{"assistantModel":` + strconv.Quote(tc.saved) + `,"channels":[{"id":"beeftv","models":["gpt-6-astra"]}]}`
			if err := store.SaveLocalModelConfig([]byte(seed)); err != nil {
				t.Fatal(err)
			}
			var incomingChannels []any
			if err := json.Unmarshal([]byte(tc.channels), &incomingChannels); err != nil {
				t.Fatal(err)
			}
			if _, _, err := store.UpdateCatalog("auth-1", func(config map[string]any) (CatalogDefaults, error) {
				config["assistantModel"] = ""
				config["channels"] = incomingChannels
				return CatalogDefaults{AssistantModel: "beeftv::deepseek-v4.1-flash"}, nil
			}); err != nil {
				t.Fatal(err)
			}
			effective, _, err := store.LoadEffectiveModelConfig()
			if err != nil {
				t.Fatal(err)
			}
			if got := effective.Config["assistantModel"]; got != tc.want {
				t.Fatalf("assistantModel = %v, want %q", got, tc.want)
			}
			document, err := store.loadPrimaryDocument()
			if err != nil {
				t.Fatal(err)
			}
			if document.AssistantDefaultAuthorization != "auth-1" {
				t.Fatalf("initialization marker = %q", document.AssistantDefaultAuthorization)
			}
		})
	}
}

func TestUpdateCatalogInitializesMediaReviewDefaultOnceAndRespectsExplicitClear(t *testing.T) {
	store, err := NewProviderConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	// Seed an already-connected workspace with empty mediaReviewModel and no init flag.
	if err := store.SaveLocalModelConfig([]byte(`{"assistantModel":"beeftv::deepseek-v4.1-flash","mediaReviewModel":"","channels":[{"id":"beeftv","models":["deepseek-v4.1-flash"]}]}`)); err != nil {
		t.Fatal(err)
	}

	// Catalog refresh without a proposed mediaReviewModel must NOT flip the init marker yet.
	if _, _, err := store.UpdateCatalog("", func(config map[string]any) (CatalogDefaults, error) {
		return CatalogDefaults{}, nil
	}); err != nil {
		t.Fatal(err)
	}
	doc, err := store.loadPrimaryDocument()
	if err != nil {
		t.Fatal(err)
	}
	if doc.MediaReviewDefaultInitialized {
		t.Fatal("init marker should remain false when no default mediaReviewModel was available")
	}

	// Once a catalog refresh proposes beeftv::qwen3.8-omni-flash (even with authorizationID == ""
	// for an existing upgraded user), it initializes once and flips the marker.
	if _, changed, err := store.UpdateCatalog("", func(config map[string]any) (CatalogDefaults, error) {
		return CatalogDefaults{MediaReviewModel: "beeftv::qwen3.8-omni-flash"}, nil
	}); err != nil || !changed {
		t.Fatalf("expected one-time mediaReviewModel init to persist: changed=%v err=%v", changed, err)
	}
	effective, _, err := store.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if got := effective.Config["mediaReviewModel"]; got != "beeftv::qwen3.8-omni-flash" {
		t.Fatalf("mediaReviewModel = %#v, want beeftv::qwen3.8-omni-flash", got)
	}
	doc, err = store.loadPrimaryDocument()
	if err != nil {
		t.Fatal(err)
	}
	if !doc.MediaReviewDefaultInitialized {
		t.Fatal("expected MediaReviewDefaultInitialized=true after initialization")
	}

	// User explicitly clears mediaReviewModel ("不使用独立多模态模型"); SaveLocalModelConfig
	// must preserve the init marker so future catalog refreshes never overwrite the clear.
	if err := store.SaveLocalModelConfig([]byte(`{"assistantModel":"beeftv::deepseek-v4.1-flash","mediaReviewModel":"","channels":[{"id":"beeftv","models":["qwen3.8-omni-flash"]}]}`)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.UpdateCatalog("auth-reconnect", func(config map[string]any) (CatalogDefaults, error) {
		return CatalogDefaults{
			AssistantModel:   "beeftv::deepseek-v4.1-flash",
			MediaReviewModel: "beeftv::qwen3.8-omni-flash",
		}, nil
	}); err != nil {
		t.Fatal(err)
	}
	effective, _, err = store.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if got := effective.Config["mediaReviewModel"]; got != "" {
		t.Fatalf("explicit clear was overwritten on subsequent catalog refresh: %#v", got)
	}

	// Pre-existing user selection is preserved and marks initialized immediately on save;
	// even if the user explicitly clears it before the next catalog sync, refresh never overwrites "".
	storeWithChoice, err := NewProviderConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := storeWithChoice.SaveLocalModelConfig([]byte(`{"mediaReviewModel":"custom::my-vl","channels":[{"id":"custom","models":["my-vl"]}]}`)); err != nil {
		t.Fatal(err)
	}
	choiceDoc, err := storeWithChoice.loadPrimaryDocument()
	if err != nil {
		t.Fatal(err)
	}
	if !choiceDoc.MediaReviewDefaultInitialized {
		t.Fatal("expected SaveLocalModelConfig with non-empty mediaReviewModel to mark initialized")
	}
	if _, _, err := storeWithChoice.UpdateCatalog("", func(config map[string]any) (CatalogDefaults, error) {
		return CatalogDefaults{MediaReviewModel: "beeftv::qwen3.8-omni-flash"}, nil
	}); err != nil {
		t.Fatal(err)
	}
	effectiveChoice, _, err := storeWithChoice.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if got := effectiveChoice.Config["mediaReviewModel"]; got != "custom::my-vl" {
		t.Fatalf("existing user mediaReviewModel = %#v, want custom::my-vl", got)
	}

	// Legacy workspace with saved selection (no init marker on disk) that clears mediaReviewModel
	// via SaveLocalModelConfig BEFORE any catalog sync must also stay cleared on subsequent sync.
	legacyDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(legacyDir, LocalProviderConfigFile), []byte(`{"mediaReviewModel":"custom::legacy-vl","channels":[{"id":"custom","models":["legacy-vl"]}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	legacyStore, err := NewProviderConfig(legacyDir)
	if err != nil {
		t.Fatal(err)
	}
	if err := legacyStore.SaveLocalModelConfig([]byte(`{"mediaReviewModel":"","channels":[{"id":"custom","models":["legacy-vl"]}]}`)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := legacyStore.UpdateCatalog("", func(config map[string]any) (CatalogDefaults, error) {
		return CatalogDefaults{MediaReviewModel: "beeftv::qwen3.8-omni-flash"}, nil
	}); err != nil {
		t.Fatal(err)
	}
	legacyEff, _, err := legacyStore.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if got := legacyEff.Config["mediaReviewModel"]; got != "" {
		t.Fatalf("explicit clear of pre-migration mediaReviewModel was overwritten: %#v", got)
	}

	// Saving an unrelated field while mediaReviewModel is still empty must NOT mark initialized,
	// so the next catalog refresh still initializes the managed default.
	unrelatedStore, err := NewProviderConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := unrelatedStore.SaveLocalModelConfig([]byte(`{"textModel":"custom::t","mediaReviewModel":"","channels":[{"id":"custom","models":["t"]}]}`)); err != nil {
		t.Fatal(err)
	}
	unrelatedDoc, err := unrelatedStore.loadPrimaryDocument()
	if err != nil {
		t.Fatal(err)
	}
	if unrelatedDoc.MediaReviewDefaultInitialized {
		t.Fatal("unrelated save with empty mediaReviewModel should not mark initialized")
	}
	if _, _, err := unrelatedStore.UpdateCatalog("", func(config map[string]any) (CatalogDefaults, error) {
		return CatalogDefaults{MediaReviewModel: "beeftv::qwen3.8-omni-flash"}, nil
	}); err != nil {
		t.Fatal(err)
	}
	unrelatedEff, _, err := unrelatedStore.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	if got := unrelatedEff.Config["mediaReviewModel"]; got != "beeftv::qwen3.8-omni-flash" {
		t.Fatalf("unrelated save blocked mediaReviewModel init: %#v", got)
	}
}

func TestProviderConfigSaveIgnoresNonRedactedWorkflowArraysWithNumericIDs(t *testing.T) {
	store, err := NewProviderConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	seed := `{
		"channels":[
			{"id":"beeftv","apiKey":"real-secret"},
			{"id":"header-only","headers":[{"name":"Authorization","value":"Bearer header-secret"}]}
		],
		"extension":{
			"apiKey":"extension-secret",
			"workflows":[
				{
					"id":"wf-1",
					"fields":[{"id":"prompt","nodeId":"1"},{"id":"prompt","nodeId":"2"}],
					"workflowJson":{"nodes":[{"id":1,"type":"KSampler"},{"id":2,"type":"SaveImage"}]}
				}
			]
		}
	}`
	if err := store.SaveLocalModelConfig([]byte(seed)); err != nil {
		t.Fatalf("initial save failed: %v", err)
	}
	update := `{
		"channels":[
			{"id":"beeftv","apiKey":"real-secret"},
			{"id":"header-only","headers":[{"name":"Authorization","value":"` + RedactedSecret + `"}]}
		],
		"extension":{
			"apiKey":"` + RedactedSecret + `",
			"workflows":[
				{
					"id":"wf-1",
					"fields":[{"id":"prompt","nodeId":"1"},{"id":"prompt","nodeId":"2"}],
					"workflowJson":{"nodes":[{"id":1,"type":"KSampler"},{"id":2,"type":"SaveImage"}]}
				}
			]
		}
	}`
	if err := store.SaveLocalModelConfig([]byte(update)); err != nil {
		t.Fatalf("redacted update with workflow arrays failed: %v", err)
	}
	effective, _, err := store.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	channel := requireEffectiveChannel(t, effective, "beeftv")
	if channel["apiKey"] != "real-secret" {
		t.Fatalf("channel apiKey = %v, want real-secret", channel["apiKey"])
	}
	headerOnly := requireEffectiveChannel(t, effective, "header-only")
	headers, _ := headerOnly["headers"].([]any)
	firstHeader, _ := headers[0].(map[string]any)
	if firstHeader["value"] != "Bearer header-secret" {
		t.Fatalf("header-only Authorization = %v, want Bearer header-secret", firstHeader["value"])
	}
	extension, _ := effective.Config["extension"].(map[string]any)
	if extension["apiKey"] != "extension-secret" {
		t.Fatalf("extension apiKey = %v, want extension-secret", extension["apiKey"])
	}
}
