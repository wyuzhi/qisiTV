package operations

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"regexp"
	"sort"
	"strings"

	"gorm.io/gorm"

	"infinite-canvas/backend/internal/assistantturns"
	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/generation"
	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/modelcatalog"
	"infinite-canvas/backend/internal/protocol"
)

// ExternalAssetTargetRef freezes an inline @[external:<id>] reference inside a
// GenerationTarget so proposal, UI confirmation, and submission hash identically.
type ExternalAssetTargetRef struct {
	ID            string                      `json:"id"`
	Title         string                      `json:"title,omitempty"`
	Kind          string                      `json:"kind"`
	ProviderAsset generation.ProviderAssetRef `json:"providerAsset"`
	MimeType      string                      `json:"mimeType,omitempty"`
	Width         int                         `json:"width,omitempty"`
	Height        int                         `json:"height,omitempty"`
	DurationMs    int64                       `json:"durationMs,omitempty"`
}

// ExternalAssetResolver resolves backend-validated external assets bound to the
// current assistant turn or session. Models cannot supply URIs directly.
type ExternalAssetResolver interface {
	ExternalAsset(id string) (assistantturns.ExternalAssetRef, bool)
}

// ProtocolRegistryReader exposes the workspace's live enabled protocol registry
// so generation preflight uses the exact same adapter snapshot as execution.
type ProtocolRegistryReader interface {
	ProtocolRegistry() *protocol.Registry
}

type mapExternalAssetResolver struct {
	byID map[string]assistantturns.ExternalAssetRef
}

func (r mapExternalAssetResolver) ExternalAsset(id string) (assistantturns.ExternalAssetRef, bool) {
	if len(r.byID) == 0 {
		return assistantturns.ExternalAssetRef{}, false
	}
	trimmed := strings.TrimSpace(id)
	if trimmed == "" {
		return assistantturns.ExternalAssetRef{}, false
	}
	if ref, ok := r.byID[trimmed]; ok {
		return ref, true
	}
	canonical := assistantturns.CanonicalExternalAssetID(trimmed)
	if ref, ok := r.byID[canonical]; ok {
		return ref, true
	}
	ref, ok := r.byID[strings.TrimPrefix(trimmed, "external:")]
	return ref, ok
}

type failingExternalAssetResolver struct {
	err error
}

func (f failingExternalAssetResolver) ExternalAsset(string) (assistantturns.ExternalAssetRef, bool) {
	return assistantturns.ExternalAssetRef{}, false
}

func (f failingExternalAssetResolver) LoadError() error {
	return f.err
}

// ExternalAssetResolverForTurn builds a read-only resolver backed by the
// Go-validated external assets persisted on turnID and earlier turns of its session.
func ExternalAssetResolverForTurn(tx *gorm.DB, userID, turnID string) ExternalAssetResolver {
	if tx == nil || strings.TrimSpace(userID) == "" || strings.TrimSpace(turnID) == "" {
		return nil
	}
	refs, err := assistantturns.LoadTurnExternalAssets(tx, userID, turnID)
	if err != nil {
		return failingExternalAssetResolver{err: err}
	}
	if len(refs) == 0 {
		return nil
	}
	byID := make(map[string]assistantturns.ExternalAssetRef, len(refs))
	for _, ref := range refs {
		if id := strings.TrimSpace(ref.ID); id != "" {
			byID[id] = ref
		}
	}
	return mapExternalAssetResolver{byID: byID}
}

func externalAssetResolverFromContext(ctx *Context) ExternalAssetResolver {
	if ctx == nil {
		return nil
	}
	if resolver, ok := ctx.Caller.Scope.(ExternalAssetResolver); ok && resolver != nil {
		return resolver
	}
	if ctx.TurnID != "" && ctx.DB() != nil {
		return ExternalAssetResolverForTurn(ctx.DB(), ctx.UserID, ctx.TurnID)
	}
	return nil
}

func effectiveGenerationPrompt(meta map[string]any) string {
	if prompt := strings.TrimSpace(dependencyString(meta, "composerContent")); prompt != "" {
		return prompt
	}
	return strings.TrimSpace(dependencyString(meta, "prompt"))
}

func normalizeSortedUniqueStrings(values []string) []string {
	if len(values) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(values))
	out := make([]string, 0, len(values))
	for _, raw := range values {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	if len(out) == 0 {
		return nil
	}
	sort.Strings(out)
	return out
}

func normalizeProviderAssetRef(ref generation.ProviderAssetRef) generation.ProviderAssetRef {
	return generation.ProviderAssetRef{
		URI:        strings.TrimSpace(ref.URI),
		Protocols:  normalizeSortedUniqueStrings(ref.Protocols),
		Models:     normalizeSortedUniqueStrings(ref.Models),
		SourceID:   strings.TrimSpace(ref.SourceID),
		SourceName: strings.TrimSpace(ref.SourceName),
	}
}

func sameProviderAssetRef(a, b generation.ProviderAssetRef) bool {
	return reflect.DeepEqual(normalizeProviderAssetRef(a), normalizeProviderAssetRef(b))
}

func sameExternalAssetCompatibility(a, b ExternalAssetTargetRef) bool {
	na := NormalizeExternalAssetTargetRef(a)
	nb := NormalizeExternalAssetTargetRef(b)
	return na.ID == nb.ID &&
		na.Kind == nb.Kind &&
		na.ProviderAsset.URI == nb.ProviderAsset.URI &&
		reflect.DeepEqual(na.ProviderAsset.Protocols, nb.ProviderAsset.Protocols) &&
		reflect.DeepEqual(na.ProviderAsset.Models, nb.ProviderAsset.Models)
}

func externalAssetTargetRefFromTurnRef(ext assistantturns.ExternalAssetRef) ExternalAssetTargetRef {
	return NormalizeExternalAssetTargetRef(ExternalAssetTargetRef{
		ID:            ext.ID,
		Title:         ext.Title,
		Kind:          ext.Kind,
		ProviderAsset: ext.ProviderAsset,
		MimeType:      ext.MimeType,
		Width:         ext.Width,
		Height:        ext.Height,
		DurationMs:    ext.DurationMs,
	})
}

func NormalizeExternalAssetTargetRef(item ExternalAssetTargetRef) ExternalAssetTargetRef {
	return ExternalAssetTargetRef{
		ID:            assistantturns.CanonicalExternalAssetID(item.ID),
		Title:         strings.TrimSpace(item.Title),
		Kind:          strings.ToLower(strings.TrimSpace(item.Kind)),
		MimeType:      strings.TrimSpace(item.MimeType),
		Width:         item.Width,
		Height:        item.Height,
		DurationMs:    item.DurationMs,
		ProviderAsset: normalizeProviderAssetRef(item.ProviderAsset),
	}
}

func NormalizeExternalAssetTargetRefs(items []ExternalAssetTargetRef) []ExternalAssetTargetRef {
	if len(items) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(items))
	out := make([]ExternalAssetTargetRef, 0, len(items))
	for _, raw := range items {
		item := NormalizeExternalAssetTargetRef(raw)
		if item.ID == "" || seen[item.ID] {
			continue
		}
		seen[item.ID] = true
		out = append(out, item)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// ParseNodeProviderAsset parses metadata.providerAsset into a typed ref.
// Returns (nil, false) when absent; returns (ref, true) when present (even if
// ref.URI is empty so callers can fail closed on malformed objects).
func ParseNodeProviderAsset(meta map[string]any) (*generation.ProviderAssetRef, bool) {
	if meta == nil {
		return nil, false
	}
	raw, exists := meta["providerAsset"]
	if !exists || raw == nil {
		return nil, false
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		return nil, true
	}
	var ref generation.ProviderAssetRef
	if err := json.Unmarshal(encoded, &ref); err != nil {
		return nil, true
	}
	ref.URI = strings.TrimSpace(ref.URI)
	ref.SourceID = strings.TrimSpace(ref.SourceID)
	ref.SourceName = strings.TrimSpace(ref.SourceName)
	ref.Protocols = normalizeSortedUniqueStrings(ref.Protocols)
	ref.Models = normalizeSortedUniqueStrings(ref.Models)
	return &ref, true
}

func hasNodeProviderAssetURI(meta map[string]any) bool {
	ref, ok := ParseNodeProviderAsset(meta)
	return ok && ref != nil && protocol.CustomMediaURIScheme(ref.URI) != ""
}

var promptExternalAssetMention = regexp.MustCompile(`@\[external:([^\]]+)\]`)

func extractPromptExternalAssetIDs(prompt string) []string {
	matches := promptExternalAssetMention.FindAllStringSubmatch(prompt, -1)
	if len(matches) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(matches))
	out := make([]string, 0, len(matches))
	for _, match := range matches {
		id := strings.TrimSpace(match[1])
		if id == "" {
			continue
		}
		key := assistantturns.CanonicalExternalAssetID(id)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, id)
	}
	return out
}

func parseExternalSnapshotCandidate(rawID string, candidate any) (*ExternalAssetTargetRef, error) {
	canonical := assistantturns.CanonicalExternalAssetID(rawID)
	encoded, err := json.Marshal(candidate)
	if err != nil {
		return nil, InvalidArg("invalid_external_asset_uri", fmt.Sprintf("外部素材快照（%s）格式无效，请重新从外部素材库选择", canonical))
	}
	var snapshot struct {
		ID            string                       `json:"id"`
		Title         string                       `json:"title"`
		Kind          string                       `json:"kind"`
		PreviewURL    string                       `json:"previewUrl"`
		MimeType      string                       `json:"mimeType"`
		Width         int                          `json:"width"`
		Height        int                          `json:"height"`
		DurationMs    int64                        `json:"durationMs"`
		ProviderAsset *generation.ProviderAssetRef `json:"providerAsset"`
	}
	if err := json.Unmarshal(encoded, &snapshot); err != nil || snapshot.ProviderAsset == nil {
		return nil, InvalidArg("invalid_external_asset_uri", fmt.Sprintf("外部素材快照（%s）格式无效，请重新从外部素材库选择", canonical))
	}
	if snapID := strings.TrimSpace(snapshot.ID); snapID != "" && assistantturns.CanonicalExternalAssetID(snapID) != canonical {
		return nil, Conflict(
			"external_asset_conflict",
			fmt.Sprintf("画布节点保存的外部素材快照标识（%s）与引用标识（%s）不一致，请重新选择外部素材", snapID, canonical),
			map[string]any{"externalAssetId": canonical, "snapshotId": snapID},
		)
	}
	sanitized, err := assistantturns.SanitizeExternalAssetRef(assistantturns.ExternalAssetRef{
		ID:            canonical,
		Title:         snapshot.Title,
		Kind:          snapshot.Kind,
		PreviewURL:    snapshot.PreviewURL,
		MimeType:      snapshot.MimeType,
		Width:         snapshot.Width,
		Height:        snapshot.Height,
		DurationMs:    snapshot.DurationMs,
		ProviderAsset: *snapshot.ProviderAsset,
	}, nil, false)
	if err != nil {
		return nil, InvalidArg("invalid_external_asset_uri", err.Error())
	}
	ref := externalAssetTargetRefFromTurnRef(sanitized)
	return &ref, nil
}

func lookupNodeExternalSnapshot(meta map[string]any, rawID string) (*ExternalAssetTargetRef, bool, error) {
	if meta == nil {
		return nil, false, nil
	}
	store, ok := meta["externalAssetReferences"].(map[string]any)
	if !ok || len(store) == 0 {
		return nil, false, nil
	}
	stripped := strings.TrimPrefix(strings.TrimSpace(rawID), "external:")
	canonical := assistantturns.CanonicalExternalAssetID(rawID)
	var candidate any
	for _, key := range []string{strings.TrimSpace(rawID), stripped, canonical} {
		if key != "" {
			if value, exists := store[key]; exists && value != nil {
				candidate = value
				break
			}
		}
	}
	if candidate == nil {
		return nil, false, nil
	}
	ref, err := parseExternalSnapshotCandidate(rawID, candidate)
	if err != nil {
		return nil, false, err
	}
	return ref, true, nil
}

func resolveNodeExternalAssets(node map[string]any, scope ExternalAssetResolver) ([]ExternalAssetTargetRef, error) {
	meta := dependencyMetadata(node)
	prompt := effectiveGenerationPrompt(meta)
	ids := extractPromptExternalAssetIDs(prompt)
	if len(ids) == 0 {
		return nil, nil
	}
	if failing, ok := scope.(interface{ LoadError() error }); ok {
		if loadErr := failing.LoadError(); loadErr != nil {
			return nil, PreconditionFailed(
				"assistant_external_asset_scope_unavailable",
				"暂时无法读取当前会话的外部素材授权记录，请稍后重试",
				map[string]any{"cause": loadErr.Error()},
			)
		}
	}
	resolved := make([]ExternalAssetTargetRef, 0, len(ids))
	for _, rawID := range ids {
		var scopeRef *ExternalAssetTargetRef
		if scope != nil {
			if ext, found := scope.ExternalAsset(rawID); found {
				sanitized, err := assistantturns.SanitizeExternalAssetRef(ext, nil, false)
				if err != nil {
					return nil, InvalidArg("invalid_external_asset_uri", err.Error())
				}
				ref := externalAssetTargetRefFromTurnRef(sanitized)
				scopeRef = &ref
			}
		}
		snap, snapFound, snapErr := lookupNodeExternalSnapshot(meta, rawID)
		if snapErr != nil {
			if scopeRef != nil {
				resolved = append(resolved, *scopeRef)
				continue
			}
			return nil, snapErr
		}
		if scopeRef != nil && snapFound {
			if !sameExternalAssetCompatibility(*scopeRef, *snap) {
				return nil, Conflict(
					"external_asset_conflict",
					fmt.Sprintf("画布节点中的外部素材（%s）与当前会话已验证的外部素材不一致，请重新选择素材", scopeRef.ID),
					map[string]any{"externalAssetId": scopeRef.ID},
				)
			}
			resolved = append(resolved, *scopeRef)
			continue
		}
		if scopeRef != nil {
			resolved = append(resolved, *scopeRef)
			continue
		}
		if snapFound {
			resolved = append(resolved, *snap)
			continue
		}
		return nil, PreconditionFailed(
			"unresolved_external_asset_reference",
			fmt.Sprintf("提示词引用的外部素材（@[external:%s]）缺少有效标识，请重新从外部素材库选择", rawID),
			map[string]any{"externalAssetId": rawID},
		)
	}
	return NormalizeExternalAssetTargetRefs(resolved), nil
}

func validateAssistantDocumentExternalAssetIntegrity(ctx *Context, canvasID string, nextNodes []map[string]any) error {
	if ctx == nil || (ctx.Caller.Kind != CallerAssistant && strings.TrimSpace(ctx.TurnID) == "") {
		return nil
	}
	needsCheck := false
	for _, node := range nextNodes {
		if node == nil {
			continue
		}
		if node["providerAsset"] != nil || node["externalAssetReferences"] != nil {
			needsCheck = true
			break
		}
		meta := dependencyMetadata(node)
		if meta != nil && (meta["providerAsset"] != nil || meta["externalAssetReferences"] != nil) {
			needsCheck = true
			break
		}
	}
	if !needsCheck {
		return nil
	}
	rawDoc, err := ctx.Domain.UserCanvasProject(ctx.UserID, canvasID)
	if err != nil {
		return mapDomainError(err)
	}
	var existingDoc map[string]any
	if err := json.Unmarshal(rawDoc, &existingDoc); err != nil {
		return AsError(err)
	}
	existingByID := map[string]map[string]any{}
	for _, rawNode := range canvasNodes(existingDoc) {
		if node, ok := rawNode.(map[string]any); ok {
			if id := dependencyString(node, "id"); id != "" {
				existingByID[id] = node
			}
		}
	}
	scope := externalAssetResolverFromContext(ctx)
	for _, node := range nextNodes {
		if node == nil {
			continue
		}
		nodeID := dependencyString(node, "id")
		prevNode := existingByID[nodeID]
		if node["providerAsset"] != nil && (prevNode == nil || !reflect.DeepEqual(prevNode["providerAsset"], node["providerAsset"])) {
			return PermissionDenied("external_asset_forbidden", "助手不能直接写入或篡改外部渠道素材标识，请使用受控绑定接口")
		}
		if node["externalAssetReferences"] != nil && (prevNode == nil || !reflect.DeepEqual(prevNode["externalAssetReferences"], node["externalAssetReferences"])) {
			return PermissionDenied("external_asset_forbidden", "助手不能直接写入或篡改外部素材引用，请使用受控绑定接口")
		}
		nextMeta := dependencyMetadata(node)
		if nextMeta == nil {
			continue
		}
		prevMeta := dependencyMetadata(prevNode)
		if nextMeta["providerAsset"] != nil {
			nextRef, _ := ParseNodeProviderAsset(nextMeta)
			prevRef, prevHas := ParseNodeProviderAsset(prevMeta)
			untouched := prevHas && prevRef != nil && nextRef != nil &&
				protocol.CustomMediaURIScheme(nextRef.URI) != "" &&
				sameProviderAssetRef(*prevRef, *nextRef)
			if !untouched {
				authorized := false
				if scope != nil && nextRef != nil && protocol.CustomMediaURIScheme(nextRef.URI) != "" {
					assetID := dependencyString(nextMeta, "assetId")
					if assetID == "" {
						assetID = dependencyString(nextMeta, "externalAssetId")
					}
					if assetID != "" {
						if ext, ok := scope.ExternalAsset(assetID); ok {
							if sanitized, sErr := assistantturns.SanitizeExternalAssetRef(ext, nil, false); sErr == nil {
								nodeKind := strings.ToLower(strings.TrimSpace(dependencyString(node, "type")))
								if sameProviderAssetRef(sanitized.ProviderAsset, *nextRef) && (nodeKind == "" || nodeKind == sanitized.Kind) {
									authorized = true
								}
							}
						}
					}
				}
				if !authorized {
					return PermissionDenied("external_asset_forbidden", "助手不能在画布写入中新增或修改未授权的外部渠道素材标识（providerAsset），请改用受控绑定接口")
				}
			}
		}
		if rawRefs := nextMeta["externalAssetReferences"]; rawRefs != nil {
			nextStore, ok := rawRefs.(map[string]any)
			if !ok {
				if prevMeta != nil && reflect.DeepEqual(prevMeta["externalAssetReferences"], rawRefs) {
					continue
				}
				return PermissionDenied("external_asset_forbidden", "助手不能在画布写入中写入无效的外部素材引用（externalAssetReferences）")
			}
			prevStore, _ := prevMeta["externalAssetReferences"].(map[string]any)
			for key, val := range nextStore {
				if val == nil {
					continue
				}
				if prevVal, hadPrev := prevStore[key]; hadPrev && reflect.DeepEqual(prevVal, val) {
					continue
				}
				nextSnap, parseErr := parseExternalSnapshotCandidate(key, val)
				if parseErr != nil {
					return PermissionDenied("external_asset_forbidden", "助手不能在画布写入中新增或篡改未授权的外部素材引用（externalAssetReferences）")
				}
				if prevSnap, prevFound, prevErr := lookupNodeExternalSnapshot(prevMeta, key); prevErr == nil && prevFound && reflect.DeepEqual(*prevSnap, *nextSnap) {
					continue
				}
				authorized := false
				if scope != nil {
					if ext, ok := scope.ExternalAsset(key); ok {
						if sanitized, sErr := assistantturns.SanitizeExternalAssetRef(ext, nil, false); sErr == nil {
							if sameExternalAssetCompatibility(externalAssetTargetRefFromTurnRef(sanitized), *nextSnap) {
								authorized = true
							}
						}
					}
				}
				if !authorized {
					return PermissionDenied("external_asset_forbidden", "助手不能在画布写入中新增或篡改未授权的外部素材引用（externalAssetReferences）")
				}
			}
		}
	}
	return nil
}

func resolveTargetGenerationConfig(domain Domain, modelKey string) (context.Context, generation.Config) {
	ctx := context.Background()
	if reader, ok := domain.(ProtocolRegistryReader); ok && reader != nil {
		if reg := reader.ProtocolRegistry(); reg != nil {
			ctx = generation.WithProtocolRegistry(ctx, reg)
		}
	}
	chID, modelID := modelcatalog.SplitModelKey(modelKey)
	cfg := generation.Config{ChannelID: chID, Model: modelID}
	if reader, ok := domain.(ModelCatalogReader); ok && reader != nil {
		if catalog, err := reader.AgentModelCatalog(); err == nil && catalog != nil {
			if foundChID, foundModel, found := findEstimateModel(catalog, modelKey); found {
				cfg.ChannelID = foundChID
				cfg.InterfaceType = string(foundModel.Protocol)
				managed := strings.EqualFold(strings.TrimSpace(foundChID), beeftv.ChannelID)
				if foundModel.ManagedBeefTV != nil {
					managed = *foundModel.ManagedBeefTV
				}
				if managed {
					cfg.CredentialRef = beeftv.CredentialRef
				}
				return ctx, cfg
			}
		}
	}
	if strings.EqualFold(strings.TrimSpace(chID), beeftv.ChannelID) {
		cfg.CredentialRef = beeftv.CredentialRef
	}
	return ctx, cfg
}

func mapProviderAssetPreflightError(err error) error {
	if err == nil {
		return nil
	}
	if appErr, ok := err.(*kernel.AppError); ok && appErr != nil {
		reason := strings.TrimSpace(string(appErr.Reason))
		if reason == "" {
			reason = "unsupported_external_asset_uri"
		}
		return InvalidArg(reason, appErr.Message)
	}
	return AsError(err)
}

func validateTargetProviderAssets(
	domain Domain,
	modelKey string,
	orderedRefs []string,
	nodes map[string]map[string]any,
	externalAssets []ExternalAssetTargetRef,
) error {
	type checkItem struct {
		label string
		ref   *generation.ProviderAssetRef
	}
	items := make([]checkItem, 0, len(externalAssets))
	for _, refID := range orderedRefs {
		node := nodes[refID]
		meta := dependencyMetadata(node)
		if strings.HasPrefix(dependencyString(meta, "storageKey"), "resource:") {
			continue
		}
		ref, present := ParseNodeProviderAsset(meta)
		if !present {
			continue
		}
		label := strings.TrimSpace(dependencyString(node, "title"))
		if label == "" {
			label = refID
		}
		if ref == nil || strings.TrimSpace(ref.URI) == "" {
			return InvalidArg("invalid_external_asset_uri", fmt.Sprintf("参考素材 %s 的外部素材标识格式无效，请重新从素材库选择", label))
		}
		items = append(items, checkItem{label: "参考素材 " + label, ref: ref})
	}
	for _, ext := range externalAssets {
		label := strings.TrimSpace(ext.Title)
		if label == "" {
			label = ext.ID
		}
		refCopy := ext.ProviderAsset
		items = append(items, checkItem{label: "外部参考素材 " + label, ref: &refCopy})
	}
	if len(items) == 0 {
		return nil
	}
	ctx, cfg := resolveTargetGenerationConfig(domain, modelKey)
	for _, item := range items {
		if err := generation.ValidateProviderAssetReference(ctx, cfg, item.label, item.ref.URI, item.ref); err != nil {
			return mapProviderAssetPreflightError(err)
		}
	}
	return nil
}

func mediaInputFieldForKind(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "image":
		return "referenceImages"
	case "video":
		return "referenceVideos"
	case "audio":
		return "referenceAudios"
	default:
		return ""
	}
}

// BuildNodeProviderAssetMediaItem builds a task media item for a providerAsset-backed
// canvas node (without storageKey). It NEVER emits meta["content"] thumbnail URLs.
func BuildNodeProviderAssetMediaItem(nodeID string, node map[string]any) (string, map[string]any, bool, error) {
	meta := dependencyMetadata(node)
	if strings.HasPrefix(dependencyString(meta, "storageKey"), "resource:") {
		return "", nil, false, nil
	}
	ref, present := ParseNodeProviderAsset(meta)
	if !present {
		return "", nil, false, nil
	}
	if ref == nil || protocol.CustomMediaURIScheme(ref.URI) == "" {
		return "", nil, true, InvalidArg("invalid_external_asset_uri", "参考节点的外部素材标识无效，请重新从素材库选择")
	}
	field := mediaInputFieldForKind(dependencyString(node, "type"))
	if field == "" {
		return "", nil, true, InvalidArg("unsupported_reference", "本次制作只支持图片、视频和声音外部素材参考")
	}
	item := map[string]any{
		"id":            nodeID,
		"url":           ref.URI,
		"providerAsset": *ref,
	}
	if mime := digestString(meta, "mimeType"); mime != "" {
		item["mimeType"] = mime
	}
	if width, ok := digestInt64(meta, "width"); ok && width > 0 {
		item["width"] = int(width)
	} else if width, ok := digestInt64(meta, "naturalWidth"); ok && width > 0 {
		item["width"] = int(width)
	}
	if height, ok := digestInt64(meta, "height"); ok && height > 0 {
		item["height"] = int(height)
	} else if height, ok := digestInt64(meta, "naturalHeight"); ok && height > 0 {
		item["height"] = int(height)
	}
	if dur, ok := digestInt64(meta, "durationMs"); ok && dur > 0 {
		item["durationMs"] = dur
	}
	return field, item, true, nil
}

// AppendNodeProviderAssetMediaItem appends a providerAsset-backed node onto input
// when matched, keeping app.productionTaskInput minimal.
func AppendNodeProviderAssetMediaItem(input map[string]any, nodeID string, node map[string]any) (bool, error) {
	field, item, matched, err := BuildNodeProviderAssetMediaItem(nodeID, node)
	if !matched || err != nil {
		return matched, err
	}
	list, _ := input[field].([]any)
	input[field] = append(list, item)
	return true, nil
}

// AppendProductionReferenceMedia populates referenceImages/referenceVideos/referenceAudios
// from target.ReferenceNodeIDs (supporting both local resources and providerAsset-only
// canvas nodes without leaking thumbnails) plus frozen inline target.ExternalAssets.
func AppendProductionReferenceMedia(
	input map[string]any,
	userID string,
	target GenerationTarget,
	nodes map[string]map[string]any,
	lookupResource func(resourceID string) (*model.Resource, error),
	domain Domain,
) error {
	var lookupAsset func(userID, assetID string) (*model.Asset, error)
	if domain != nil {
		lookupAsset = domain.OwnedAsset
	}
	limits := resolveEntityMediaRefLimits(domain, target)
	totalCharacterRefs := 0
	for _, id := range target.ReferenceNodeIDs {
		meta := dependencyMetadata(nodes[id])
		if dependencyString(meta, "workflowKind") == "character" && strings.TrimSpace(dependencyString(meta, "characterAssetId")) != "" {
			totalCharacterRefs++
		}
	}
	characterRoleIndex := 0
	audioBindingLines := []string{}
	for _, id := range target.ReferenceNodeIDs {
		node := nodes[id]
		meta := dependencyMetadata(node)
		if meta["status"] == "loading" || meta["taskStatus"] == "queued" || meta["taskStatus"] == "running" || meta["generationSubmissionState"] == "submitting" {
			return PreconditionFailed("generation_dependencies_not_ready", "参考素材仍在生成，请等待原任务保存", nil)
		}
		if dependencyString(meta, "workflowKind") == "character" && strings.TrimSpace(dependencyString(meta, "characterAssetId")) != "" {
			characterRoleIndex++
			if err := appendEntityCardProductionReferenceMedia(input, userID, target, id, node, characterRoleIndex, totalCharacterRefs, limits, lookupResource, lookupAsset, &audioBindingLines); err != nil {
				return err
			}
			continue
		}
		if matched, err := AppendNodeProviderAssetMediaItem(input, id, node); matched {
			if err != nil {
				return err
			}
			continue
		}
		key, _ := meta["storageKey"].(string)
		if !strings.HasPrefix(key, "resource:") {
			return PreconditionFailed("generation_dependencies_not_ready", "参考素材尚未保存", nil)
		}
		resource, err := lookupResource(strings.TrimPrefix(key, "resource:"))
		if err != nil {
			return err
		}
		if resource == nil || resource.UserID != userID || resource.Status != "ready" {
			return PreconditionFailed("generation_dependencies_not_ready", "参考素材尚未就绪或不属于当前工作区", nil)
		}
		field := mediaInputFieldForKind(fmt.Sprint(node["type"]))
		if field == "" {
			return InvalidArg("unsupported_reference", "本次制作只支持已保存的图片、视频和声音参考")
		}
		list, _ := input[field].([]any)
		input[field] = append(list, map[string]any{"id": id, "storageKey": key, "mimeType": resource.MimeType, "width": resource.Width, "height": resource.Height, "durationMs": resource.DurationMs})
	}
	if len(audioBindingLines) > 0 {
		block := "【角色音色参考】\n" + strings.Join(audioBindingLines, "\n")
		existingPrompt, _ := input["prompt"].(string)
		if !strings.Contains(existingPrompt, block) {
			if strings.TrimSpace(existingPrompt) != "" {
				input["prompt"] = block + "\n\n" + strings.TrimSpace(existingPrompt)
			} else {
				input["prompt"] = block
			}
		}
	}
	return AppendExternalAssetMediaItems(input, target.ExternalAssets)
}

// AppendExternalAssetMediaItems appends frozen inline ExternalAssets onto the
// task input's referenceImages / referenceVideos / referenceAudios slices.
func AppendExternalAssetMediaItems(input map[string]any, externalAssets []ExternalAssetTargetRef) error {
	for _, raw := range externalAssets {
		ext := NormalizeExternalAssetTargetRef(raw)
		if protocol.CustomMediaURIScheme(ext.ProviderAsset.URI) == "" {
			return InvalidArg("invalid_external_asset_uri", "外部参考素材标识无效，请重新从素材库选择")
		}
		field := mediaInputFieldForKind(ext.Kind)
		if field == "" {
			return InvalidArg("unsupported_reference", "本次制作只支持图片、视频和声音外部素材参考")
		}
		item := map[string]any{
			"id":            ext.ID,
			"url":           ext.ProviderAsset.URI,
			"providerAsset": ext.ProviderAsset,
		}
		if ext.Title != "" {
			item["name"] = ext.Title
		}
		if ext.MimeType != "" {
			item["mimeType"] = ext.MimeType
		}
		if ext.Width > 0 {
			item["width"] = ext.Width
		}
		if ext.Height > 0 {
			item["height"] = ext.Height
		}
		if ext.DurationMs > 0 {
			item["durationMs"] = ext.DurationMs
		}
		list, _ := input[field].([]any)
		input[field] = append(list, item)
	}
	return nil
}
