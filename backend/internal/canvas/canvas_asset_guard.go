package canvas

import (
	"encoding/json"
	"errors"
	"strings"

	"gorm.io/gorm"

	"qisitv/backend/internal/asset"
	"qisitv/backend/internal/assets"
	"qisitv/backend/internal/kernel"
	"qisitv/backend/internal/model"
)

type MediaAssetReference = asset.CanvasMediaReference

// ValidateAssetCanvasReferences prevents an Asset update from changing the
// resource behind a canvas that already points at that Asset.
func (s *Service) ValidateAssetCanvasReferences(userID string, item model.Asset) error {
	return s.Library().GuardCanvasReferences(userID, item)
}

// ValidateAssetReplacementCanvasReferences applies the same invariant to the
// legacy full-replacement endpoint, which otherwise could silently remove an
// Asset that a canvas still needs.
func (s *Service) ValidateAssetReplacementCanvasReferences(userID string, replacement []model.Asset) error {
	return s.Library().GuardReplacementCanvasReferences(userID, replacement)
}

func MediaAssetReferences(raw json.RawMessage) ([]MediaAssetReference, error) {
	return asset.CanvasMediaReferences(raw)
}

// Agent edits may move or rename restored nodes whose original media is missing.
// Validate new bindings at the batch boundary, after all node patches are applied.
type controlMediaBinding struct {
	assetID         string
	storageResource string
	contentResource string
}

func controlMediaBindings(nodes []any) map[string]controlMediaBinding {
	bindings := make(map[string]controlMediaBinding)
	for _, value := range nodes {
		node, _ := value.(map[string]any)
		switch controlString(node["type"]) {
		case "image", "video", "audio":
			meta, _ := node["metadata"].(map[string]any)
			binding := controlMediaBinding{
				assetID:         strings.TrimSpace(controlString(meta["assetId"])),
				storageResource: assets.ResourceID(controlString(meta["storageKey"])),
				contentResource: assets.ResourceID(controlString(meta["content"])),
			}
			if binding.storageResource != "" || binding.contentResource != "" {
				bindings[controlString(node["id"])] = binding
			}
		}
	}
	return bindings
}

func (s *Service) validateNewControlMedia(userID string, previous map[string]controlMediaBinding, nodes []any) error {
	for nodeID, binding := range controlMediaBindings(nodes) {
		if previous[nodeID] == binding {
			continue
		}
		if binding.assetID == "" {
			return kernel.BadAuthRequest("画布媒体尚未进入素材库，请先导入素材")
		}
		item, err := s.repo.AssetForUser(userID, binding.assetID)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return kernel.BadAuthRequest("引用的素材不存在")
		}
		if err != nil {
			return err
		}
		ids := map[string]struct{}{binding.storageResource: {}, binding.contentResource: {}}
		delete(ids, "")
		if len(assets.DocumentReferencedIDs(item.PayloadJSON, ids)) != len(ids) {
			return kernel.BadAuthRequest("画布媒体与素材库记录不一致")
		}
		for id := range ids {
			if err := s.ownedReadyResource(userID, id, "媒体"); err != nil {
				return err
			}
		}
	}
	return nil
}
