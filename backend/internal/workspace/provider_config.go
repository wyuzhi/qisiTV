package workspace

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"

	"infinite-canvas/backend/internal/localcrypto"
	"infinite-canvas/backend/internal/providerpreset"
)

const (
	LocalProviderConfigFile = "local-model-config.json"
	RedactedSecret          = "__BEEFTV_REDACTED__"
)

// ProviderConfig owns the local provider snapshot. It has no database or
// hosted-service dependency and can therefore be reused by CLI/desktop shells.
// Mutation is serialized per canonical workspace directory so separately
// constructed handles to the same path share CAS and secret preservation.
type ProviderConfig struct {
	dataDir string
	mu      *sync.Mutex
}

var (
	ErrProviderConfigRevisionConflict = errors.New("本地模型配置已被其他写入更新")
	ErrUnmatchedRedactedSecret        = errors.New("本地模型配置包含无法对应的脱敏密钥，请重新填写该密钥")
	ErrInvalidProviderIdentity        = errors.New("本地模型配置包含无效或重复的渠道 ID")
	ErrMalformedProviderConfig        = errors.New("本地模型配置损坏")
	ErrProviderConfigNotObject        = errors.New("本地模型配置必须是 JSON 对象")
	ErrProviderConfigInvalidSize      = errors.New("本地模型配置大小无效")
	ErrProviderConfigLocked           = errors.New("本地模型配置文件正被其他程序占用，请稍后重试")
	ErrProviderConfigPermission       = errors.New("无法读写本地模型配置文件，请检查工作区目录权限")
	ErrProviderConfigKeyUnavailable   = errors.New("本地工作区密钥缺失或无法解密模型配置，请检查工作区目录")
	ErrProviderConfigHealthy          = errors.New("本地模型配置当前正常，无需重置")
)

var providerConfigGuards sync.Map // canonical data dir -> *sync.Mutex

func NewProviderConfig(dataDir string) (*ProviderConfig, error) {
	dataDir = strings.TrimSpace(dataDir)
	if dataDir == "" {
		return nil, errors.New("本地工作区数据目录不能为空")
	}
	canonical, err := canonicalWorkspacePath(dataDir)
	if err != nil {
		return nil, err
	}
	return &ProviderConfig{dataDir: canonical, mu: mutexFor(canonical)}, nil
}

func canonicalWorkspacePath(dataDir string) (string, error) {
	abs, err := filepath.Abs(dataDir)
	if err != nil {
		return "", fmt.Errorf("解析本地工作区数据目录失败: %w", err)
	}
	abs = filepath.Clean(abs)
	existing, missing, err := splitExistingPrefix(abs)
	if err != nil {
		return "", fmt.Errorf("解析本地工作区数据目录失败: %w", err)
	}
	resolved, err := filepath.EvalSymlinks(existing)
	if err != nil {
		return "", fmt.Errorf("解析本地工作区数据目录失败: %w", err)
	}
	if len(missing) == 0 {
		return resolved, nil
	}
	return filepath.Join(append([]string{resolved}, missing...)...), nil
}

func splitExistingPrefix(path string) (existing string, missing []string, err error) {
	current := path
	var suffix []string
	for {
		_, statErr := os.Lstat(current)
		if statErr == nil {
			if len(suffix) == 0 {
				return current, nil, nil
			}
			missing = make([]string, 0, len(suffix))
			for i := len(suffix) - 1; i >= 0; i-- {
				missing = append(missing, suffix[i])
			}
			return current, missing, nil
		}
		if !errors.Is(statErr, os.ErrNotExist) {
			return "", nil, statErr
		}
		parent := filepath.Dir(current)
		if parent == current {
			return "", nil, statErr
		}
		suffix = append(suffix, filepath.Base(current))
		current = parent
	}
}

func mutexFor(canonical string) *sync.Mutex {
	if existing, ok := providerConfigGuards.Load(canonical); ok {
		return existing.(*sync.Mutex)
	}
	fresh := &sync.Mutex{}
	actual, _ := providerConfigGuards.LoadOrStore(canonical, fresh)
	return actual.(*sync.Mutex)
}

func (s *ProviderConfig) ReadLocalModelConfig() ([]byte, error) {
	effective, _, err := s.LoadEffectiveModelConfig()
	if err != nil {
		return nil, err
	}
	return json.Marshal(effective.Config)
}

func (s *ProviderConfig) ReadRedactedModelConfig() ([]byte, error) {
	body, err := s.ReadLocalModelConfig()
	if err != nil || len(body) == 0 {
		return body, err
	}
	var value any
	if err := json.Unmarshal(body, &value); err != nil {
		return nil, fmt.Errorf("本地模型配置损坏: %w", err)
	}
	redactSecrets(value)
	return json.Marshal(value)
}

func (s *ProviderConfig) SaveLocalModelConfig(body []byte) error {
	unlock, err := s.lock(true)
	if err != nil {
		return err
	}
	defer unlock()
	existingDocument, err := s.loadPrimaryDocument()
	if err != nil {
		return err
	}
	_, err = s.saveLocalModelConfig(body, existingDocument)
	return err
}

func (s *ProviderConfig) SaveLocalModelConfigRevision(body []byte, expectedRevision int64) (int64, error) {
	unlock, err := s.lock(true)
	if err != nil {
		return 0, err
	}
	defer unlock()
	existingDocument, err := s.loadPrimaryDocument()
	if err != nil {
		return 0, err
	}
	if existingDocument.Revision != expectedRevision {
		return existingDocument.Revision, ErrProviderConfigRevisionConflict
	}
	return s.saveLocalModelConfig(body, existingDocument)
}

func savedModelSelection(config map[string]any, key string) string {
	if config == nil {
		return ""
	}
	value, _ := config[key].(string)
	return strings.TrimSpace(value)
}

func (s *ProviderConfig) saveLocalModelConfig(body []byte, existingDocument ProviderStateDocument) (int64, error) {
	if len(body) == 0 || len(body) > 2<<20 {
		return existingDocument.Revision, ErrProviderConfigInvalidSize
	}
	incoming, err := decodeIncomingConfig(body)
	if err != nil {
		return existingDocument.Revision, err
	}
	if existingDocument.Config != nil {
		if err := preserveSecrets(incoming, existingDocument.Config); err != nil {
			return existingDocument.Revision, err
		}
	}
	revision := existingDocument.Revision
	if !reflect.DeepEqual(incoming, existingDocument.Config) {
		revision++
	}
	document := newProviderState(incoming, revision)
	document.AssistantDefaultAuthorization = existingDocument.AssistantDefaultAuthorization
	document.MediaReviewDefaultInitialized = existingDocument.MediaReviewDefaultInitialized ||
		savedModelSelection(incoming, "mediaReviewModel") != "" ||
		savedModelSelection(existingDocument.Config, "mediaReviewModel") != ""
	// Authorization initialization and encryption migration still persist even
	// when generation settings have not changed.
	if err := s.writeDocument(document); err != nil {
		return existingDocument.Revision, err
	}
	return revision, nil
}

func (s *ProviderConfig) path() string { return filepath.Join(s.dataDir, LocalProviderConfigFile) }

func (s *ProviderConfig) backupPath() string { return s.path() + ".bak" }

// UpdateCatalog loads the latest saved provider document under the workspace
// lock, applies mutate to a fresh effective config snapshot, preserves user
// assistant and media-review selection semantics, and saves atomically so
// concurrent user PUTs to other settings or channels are never reverted.
// Managed defaults only fill an uninitialized gap and never overwrite an
// explicit user selection or an explicit clear after initialization.
func (s *ProviderConfig) UpdateCatalog(authorizationID string, mutate func(config map[string]any) (CatalogDefaults, error)) (int64, bool, error) {
	if s == nil || s.mu == nil || strings.TrimSpace(s.dataDir) == "" {
		return 0, false, nil
	}
	unlock, err := s.lock(true)
	if err != nil {
		return 0, false, err
	}
	defer unlock()
	document, err := s.loadPrimaryDocument()
	if err != nil {
		return 0, false, err
	}
	effective, err := effectiveProviderState(document)
	if err != nil {
		return document.Revision, false, fmt.Errorf("合并内置模型配置失败: %w", err)
	}
	config := effective.Config
	defaults, err := mutate(config)
	if err != nil {
		return document.Revision, false, err
	}
	if authorizationID != "" && document.AssistantDefaultAuthorization != authorizationID {
		if saved := savedModelSelection(document.Config, "assistantModel"); saved != "" {
			config["assistantModel"] = saved
		} else if defaults.AssistantModel != "" {
			config["assistantModel"] = defaults.AssistantModel
		}
		document.AssistantDefaultAuthorization = authorizationID
	} else if document.Config != nil {
		if selected, exists := document.Config["assistantModel"]; exists {
			config["assistantModel"] = selected
		} else {
			delete(config, "assistantModel")
		}
	}
	if !document.MediaReviewDefaultInitialized {
		if saved := savedModelSelection(document.Config, "mediaReviewModel"); saved != "" {
			config["mediaReviewModel"] = saved
			document.MediaReviewDefaultInitialized = true
		} else if defaults.MediaReviewModel != "" {
			config["mediaReviewModel"] = defaults.MediaReviewModel
			document.MediaReviewDefaultInitialized = true
		} else if document.Config != nil {
			if selected, exists := document.Config["mediaReviewModel"]; exists {
				config["mediaReviewModel"] = selected
			} else {
				delete(config, "mediaReviewModel")
			}
		}
	} else if document.Config != nil {
		if selected, exists := document.Config["mediaReviewModel"]; exists {
			config["mediaReviewModel"] = selected
		} else {
			delete(config, "mediaReviewModel")
		}
	}
	body, err := json.Marshal(config)
	if err != nil {
		return document.Revision, false, err
	}
	rev, err := s.saveLocalModelConfig(body, document)
	return rev, err == nil && rev > document.Revision, err
}

func (s *ProviderConfig) LoadEffectiveModelConfig() (EffectiveModelConfig, ConfigHealth, error) {
	unlock, err := s.lock(false)
	if err != nil {
		return EffectiveModelConfig{}, ConfigHealthReady, err
	}
	defer unlock()
	document, health, err := s.loadDocument()
	if err != nil {
		return EffectiveModelConfig{}, health, err
	}
	effective, err := effectiveProviderState(document)
	if err != nil {
		return EffectiveModelConfig{}, health, fmt.Errorf("合并内置模型配置失败: %w", err)
	}
	return effective, health, nil
}

// SavedProtocolReferences counts the protocol IDs saved in local channels and
// model profiles. Bootstrap uses it to keep an official protocol plugin alive
// while a saved connection still executes with it.
//
// The audit is read-only on purpose: it decodes the stored document without
// rewriting it, never returns a credential value, and leaves repair and
// migration to the normal read path.
func (s *ProviderConfig) SavedProtocolReferences() (map[string]int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	body, err := s.readAuditDocument()
	if err != nil {
		return nil, err
	}
	if body == nil {
		return map[string]int64{}, nil
	}
	document, _, decodeErr := s.decodeStoredDocument(body)
	if decodeErr != nil {
		return nil, fmt.Errorf("本地模型配置无法解析，保留全部官方协议: %w", decodeErr)
	}
	return savedProtocolCounts(document.Config), nil
}

// savedProtocolCounts counts, per protocol ID, the saved channels and models
// that execute with it. A model's protocol is decided by
// providerpreset.SavedModelProtocol, the same rule the client submits with, so
// a profile that omits the field is counted under the legacy default it has
// always run with (an audio profile under openai-audio) rather than not at all.
func savedProtocolCounts(config map[string]any) map[string]int64 {
	counts := make(map[string]int64)
	channels, _ := config["channels"].([]any)
	for _, entry := range channels {
		channel, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		// interfaceType keeps the protocol of channels that were configured
		// before per-model profiles existed.
		countProtocolReference(counts, channel["interfaceType"])
		countProtocolReference(counts, channel["protocol"])
		saved := providerpreset.SavedChannel{
			Scope:         stringField(channel, "scope"),
			APIFormat:     stringField(channel, "apiFormat"),
			InterfaceType: stringField(channel, "interfaceType"),
		}
		profiles, _ := channel["modelProfiles"].([]any)
		seen := make(map[string]struct{}, len(profiles))
		for _, profile := range profiles {
			item, ok := profile.(map[string]any)
			if !ok {
				continue
			}
			model := stringField(item, "model")
			seen[model] = struct{}{}
			pending, _ := item["protocolPending"].(bool)
			countProtocolReference(counts, providerpreset.SavedModelProtocol(saved, providerpreset.SavedModel{
				Model: model, Capability: stringField(item, "capability"), Protocol: stringField(item, "protocol"),
				ProtocolPending: pending,
			}))
		}
		// A listed model without a profile runs with the channel protocol or the
		// legacy default, so it needs that protocol just as much.
		for _, model := range ChannelModelIDs(channel["models"]) {
			if _, profiled := seen[model]; profiled {
				continue
			}
			countProtocolReference(counts, providerpreset.SavedModelProtocol(saved, providerpreset.SavedModel{Model: model}))
		}
	}
	return counts
}

func stringField(values map[string]any, key string) string {
	text, _ := values[key].(string)
	return strings.TrimSpace(text)
}

// readAuditDocument returns the configuration bytes the audit should count,
// without repairing, migrating or rewriting anything.
//
// The normal read path recovers a lost primary file from its backup, so a
// missing primary is not the same as "no configuration": silently reporting an
// empty inventory there would delete the plugins the recovered connections
// need. A first run (neither file) is genuinely empty; an unreadable pair is
// reported as an error so bootstrap keeps everything.
func (s *ProviderConfig) readAuditDocument() ([]byte, error) {
	body, err := os.ReadFile(s.path())
	if err == nil {
		return body, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("读取本地模型配置失败: %w", err)
	}
	backup, backupErr := os.ReadFile(s.backupPath())
	if errors.Is(backupErr, os.ErrNotExist) {
		return nil, nil
	}
	if backupErr != nil {
		return nil, fmt.Errorf("读取本地模型配置备份失败: %w", backupErr)
	}
	return backup, nil
}

func countProtocolReference(counts map[string]int64, value any) {
	text, ok := value.(string)
	if !ok {
		return
	}
	text = strings.TrimSpace(text)
	if text == "" {
		return
	}
	counts[text]++
}

func (s *ProviderConfig) readDocumentWithBackup() (ProviderStateDocument, ConfigHealth, bool, error) {
	body, err := os.ReadFile(s.path())
	if errors.Is(err, os.ErrNotExist) {
		backup, backupErr := os.ReadFile(s.backupPath())
		if errors.Is(backupErr, os.ErrNotExist) {
			return newProviderState(map[string]any{}, 0), ConfigHealthDefault, false, nil
		}
		if backupErr != nil {
			return ProviderStateDocument{}, ConfigHealthReady, false, wrapConfigIOError("读取模型配置备份失败", backupErr)
		}
		document, _, decodeErr := s.decodeStoredDocument(backup)
		if decodeErr != nil {
			if isNonCorruptBackupDecodeError(decodeErr) {
				return ProviderStateDocument{}, ConfigHealthReady, false, decodeErr
			}
			return ProviderStateDocument{}, ConfigHealthReady, false, wrapCorruptConfigError("模型配置缺失且备份损坏", decodeErr)
		}
		return document, ConfigHealthRecovered, false, nil
	}
	if err != nil {
		return ProviderStateDocument{}, ConfigHealthReady, false, wrapConfigIOError("读取本地模型配置失败", err)
	}
	document, migrated, decodeErr := s.decodeStoredDocument(body)
	if decodeErr == nil {
		return document, ConfigHealthReady, migrated, nil
	}
	if isNonCorruptPrimaryDecodeError(decodeErr) {
		return ProviderStateDocument{}, ConfigHealthReady, false, decodeErr
	}
	// 主文件损坏但存在有效备份时，读写共用同一份备份基线：
	// 读取降级为 recovered，写入基于备份继续校验 CAS 与脱敏密钥并在写盘前隔离损坏主文件。
	backup, backupErr := os.ReadFile(s.backupPath())
	if backupErr != nil {
		if !errors.Is(backupErr, os.ErrNotExist) && (isConfigFileInUse(backupErr) || isConfigPermissionError(backupErr)) {
			return ProviderStateDocument{}, ConfigHealthReady, false, wrapConfigIOError("读取模型配置备份失败", backupErr)
		}
		return ProviderStateDocument{}, ConfigHealthReady, false, wrapCorruptConfigError("本地模型配置损坏且无可用备份", decodeErr)
	}
	recovered, _, backupDecodeErr := s.decodeStoredDocument(backup)
	if backupDecodeErr != nil {
		if isNonCorruptBackupDecodeError(backupDecodeErr) {
			return ProviderStateDocument{}, ConfigHealthReady, false, backupDecodeErr
		}
		return ProviderStateDocument{}, ConfigHealthReady, false, wrapCorruptConfigError("本地模型配置及备份均损坏", decodeErr)
	}
	return recovered, ConfigHealthRecovered, false, nil
}

func (s *ProviderConfig) loadDocument() (ProviderStateDocument, ConfigHealth, error) {
	document, health, migrated, err := s.readDocumentWithBackup()
	if err != nil {
		return ProviderStateDocument{}, ConfigHealthReady, err
	}
	if migrated {
		if err := s.writeDocument(document); err != nil {
			return ProviderStateDocument{}, ConfigHealthReady, fmt.Errorf("加密旧模型配置失败: %w", err)
		}
		return document, ConfigHealthMigrated, nil
	}
	return document, health, nil
}

func (s *ProviderConfig) loadPrimaryDocument() (ProviderStateDocument, error) {
	document, _, _, err := s.readDocumentWithBackup()
	return document, err
}

func decodeProviderDocument(body []byte) (ProviderStateDocument, bool, error) {
	body = bytes.TrimSpace(body)
	if len(body) == 0 {
		return ProviderStateDocument{}, false, ErrMalformedProviderConfig
	}
	var raw any
	if err := json.Unmarshal(body, &raw); err != nil {
		var syntax *json.SyntaxError
		if errors.As(err, &syntax) {
			return ProviderStateDocument{}, false, errors.New("本地模型配置必须是有效 JSON")
		}
		return ProviderStateDocument{}, false, ErrMalformedProviderConfig
	}
	object, ok := raw.(map[string]any)
	if !ok || object == nil {
		return ProviderStateDocument{}, false, ErrProviderConfigNotObject
	}
	if _, versioned := object["schemaVersion"]; versioned {
		document, err := decodeVersionedProviderDocument(body, object)
		return document, false, err
	}
	return newProviderState(object, 0), true, nil
}

func decodeVersionedProviderDocument(body []byte, object map[string]any) (ProviderStateDocument, error) {
	schemaVersion, ok := jsonNonNegativeInt(object["schemaVersion"])
	if !ok || schemaVersion != providerStateSchemaVersion {
		return ProviderStateDocument{}, ErrMalformedProviderConfig
	}
	if _, exists := object["revision"]; !exists || object["revision"] == nil {
		return ProviderStateDocument{}, ErrMalformedProviderConfig
	}
	if _, ok := jsonNonNegativeInt(object["revision"]); !ok {
		return ProviderStateDocument{}, ErrMalformedProviderConfig
	}
	config, ok := object["config"].(map[string]any)
	if !ok || config == nil {
		return ProviderStateDocument{}, ErrMalformedProviderConfig
	}
	var document ProviderStateDocument
	if err := json.Unmarshal(body, &document); err != nil {
		return ProviderStateDocument{}, ErrMalformedProviderConfig
	}
	if document.SchemaVersion != providerStateSchemaVersion || document.Config == nil || document.Revision < 0 {
		return ProviderStateDocument{}, ErrMalformedProviderConfig
	}
	return document, nil
}

func jsonNonNegativeInt(value any) (int64, bool) {
	switch typed := value.(type) {
	case float64:
		n := int64(typed)
		if typed != float64(n) || n < 0 {
			return 0, false
		}
		return n, true
	case json.Number:
		n, err := typed.Int64()
		if err != nil || n < 0 {
			return 0, false
		}
		return n, true
	default:
		return 0, false
	}
}

func decodeIncomingConfig(body []byte) (map[string]any, error) {
	document, _, err := decodeProviderDocument(body)
	if err != nil {
		return nil, err
	}
	if document.Config == nil {
		return nil, ErrProviderConfigNotObject
	}
	return document.Config, nil
}

// Keep the public/in-memory config shape unchanged; only its disk envelope is
// encrypted. This also protects custom header credentials and legacy fields.
func (s *ProviderConfig) encodeStoredDocument(document ProviderStateDocument) ([]byte, error) {
	body, err := json.Marshal(document)
	if err != nil {
		return nil, err
	}
	ciphertext, err := localcrypto.Encrypt(s.dataDir, string(body))
	if err != nil {
		return nil, wrapConfigKeyError("加密本地模型配置失败", err)
	}
	return json.Marshal(map[string]any{"schemaVersion": 2, "encryptedConfig": ciphertext})
}

func (s *ProviderConfig) decodeStoredDocument(body []byte) (ProviderStateDocument, bool, error) {
	var envelope struct {
		SchemaVersion   int    `json:"schemaVersion"`
		EncryptedConfig string `json:"encryptedConfig"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return ProviderStateDocument{}, false, fmt.Errorf("%w: %w", ErrMalformedProviderConfig, err)
	}
	if envelope.EncryptedConfig == "" {
		if envelope.SchemaVersion == 2 {
			return ProviderStateDocument{}, false, fmt.Errorf("%w: 本地模型配置密文缺失", ErrMalformedProviderConfig)
		}
		document, _, err := decodeProviderDocument(body)
		return document, true, err
	}
	plain, err := localcrypto.Decrypt(s.dataDir, envelope.EncryptedConfig)
	if err != nil {
		if errors.Is(err, localcrypto.ErrInvalidCiphertextFormat) || errors.Is(err, localcrypto.ErrInvalidCiphertextLength) {
			return ProviderStateDocument{}, false, fmt.Errorf("%w: %w", ErrMalformedProviderConfig, err)
		}
		return ProviderStateDocument{}, false, wrapConfigKeyError("解密本地模型配置失败", err)
	}
	return decodeProviderDocument([]byte(plain))
}

func redactSecrets(value any) {
	switch typed := value.(type) {
	case map[string]any:
		for key, child := range typed {
			if key == "headers" {
				headers, _ := child.([]any)
				for _, raw := range headers {
					if header, ok := raw.(map[string]any); ok && header["value"] != nil && header["value"] != "" {
						header["value"] = RedactedSecret
					}
				}
				continue
			}
			if isSecretKey(key) && child != nil && fmt.Sprint(child) != "" {
				typed[key] = RedactedSecret
				continue
			}
			redactSecrets(child)
		}
	case []any:
		for _, child := range typed {
			redactSecrets(child)
		}
	}
}

func preserveSecrets(incoming, existing any) error {
	switch next := incoming.(type) {
	case map[string]any:
		previous, _ := existing.(map[string]any)
		for key, value := range next {
			if key == "headers" {
				incomingHeaders, _ := value.([]any)
				oldHeaders, _ := previous[key].([]any)
				for _, raw := range incomingHeaders {
					header, ok := raw.(map[string]any)
					if !ok || header["value"] != RedactedSecret {
						continue
					}
					matched := false
					for _, old := range oldHeaders {
						oldHeader, ok := old.(map[string]any)
						if ok && strings.EqualFold(fmt.Sprint(header["name"]), fmt.Sprint(oldHeader["name"])) && usableStoredSecret(oldHeader["value"]) {
							header["value"] = oldHeader["value"]
							matched = true
							break
						}
					}
					if !matched {
						return ErrUnmatchedRedactedSecret
					}
				}
				continue
			}
			if isSecretKey(key) && isRedactedMarker(value) {
				if previous == nil {
					return ErrUnmatchedRedactedSecret
				}
				old, ok := previous[key]
				if !ok || !usableStoredSecret(old) {
					return ErrUnmatchedRedactedSecret
				}
				next[key] = old
				continue
			}
			var old any
			if previous != nil {
				old = previous[key]
			}
			if err := preserveSecrets(value, old); err != nil {
				return err
			}
		}
		return nil
	case []any:
		previous, _ := existing.([]any)
		return preserveSecretList(next, previous)
	default:
		return nil
	}
}

func preserveSecretList(next, previous []any) error {
	if !containsRedactedSecret(next) {
		return nil
	}
	incoming := inspectArrayIdentity(next)
	if incoming.invalid || incoming.duplicate {
		return ErrInvalidProviderIdentity
	}
	stored := inspectArrayIdentity(previous)
	if incoming.keyed && stored.duplicate {
		return ErrInvalidProviderIdentity
	}
	positional := !incoming.keyed && !stored.keyed
	previousByID := map[string]any{}
	if incoming.keyed {
		for _, item := range previous {
			id, has, valid := objectStringID(item)
			if has && valid {
				previousByID[id] = item
			}
		}
	}
	for index, value := range next {
		var old any
		id, has, valid := objectStringID(value)
		switch {
		case has && valid:
			old = previousByID[id]
		case positional && index < len(previous):
			old = previous[index]
		}
		if err := preserveSecrets(value, old); err != nil {
			return err
		}
	}
	return nil
}

func containsRedactedSecret(value any) bool {
	switch typed := value.(type) {
	case map[string]any:
		for key, child := range typed {
			if strings.EqualFold(key, "headers") {
				switch headers := child.(type) {
				case []any:
					for _, raw := range headers {
						if header, ok := raw.(map[string]any); ok && isRedactedMarker(header["value"]) {
							return true
						}
					}
				case map[string]any:
					for _, raw := range headers {
						if isRedactedMarker(raw) {
							return true
						}
					}
				}
				continue
			}
			if isSecretKey(key) && isRedactedMarker(child) {
				return true
			}
			if containsRedactedSecret(child) {
				return true
			}
		}
		return false
	case []any:
		for _, child := range typed {
			if containsRedactedSecret(child) {
				return true
			}
		}
		return false
	default:
		return false
	}
}

type arrayIdentity struct {
	keyed     bool
	duplicate bool
	invalid   bool
}

func inspectArrayIdentity(items []any) arrayIdentity {
	seen := map[string]int{}
	var info arrayIdentity
	for _, item := range items {
		id, has, valid := objectStringID(item)
		if !has {
			continue
		}
		if !valid {
			info.invalid = true
			continue
		}
		info.keyed = true
		seen[id]++
		if seen[id] > 1 {
			info.duplicate = true
		}
	}
	return info
}

func objectStringID(value any) (id string, has bool, valid bool) {
	object, ok := value.(map[string]any)
	if !ok {
		return "", false, true
	}
	raw, exists := object["id"]
	if !exists {
		return "", false, true
	}
	id, ok = raw.(string)
	if !ok || id == "" {
		return "", true, false
	}
	return id, true, true
}

func isRedactedMarker(value any) bool {
	text, ok := value.(string)
	return ok && text == RedactedSecret
}

func usableStoredSecret(value any) bool {
	if value == nil || isRedactedMarker(value) {
		return false
	}
	text, ok := value.(string)
	return !ok || text != ""
}

func isSecretKey(key string) bool {
	key = strings.ToLower(strings.ReplaceAll(strings.TrimSpace(key), "_", ""))
	return key == "apikey" || key == "secretkey" || key == "token" || key == "secret" || strings.HasSuffix(key, "token") || strings.HasSuffix(key, "secret")
}
