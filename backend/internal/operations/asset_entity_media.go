package operations

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/modelcatalog"
)

type entityMediaRefLimits struct {
	maxImages           int
	maxAudios           int
	imageCapDeclared    bool
	audioCapDeclared    bool
	allowAudioReference bool
}

func resolveEntityMediaRefLimits(domain Domain, target GenerationTarget) entityMediaRefLimits {
	// Safe defaults when model capability is unknown (aligned with frontend hydrateNodeGenerationContext):
	// inject at most 1 preferred cover image per entity, and never inject voice audio into video models
	// unless the model explicitly declares audio reference support.
	defaults := entityMediaRefLimits{
		maxImages:           1,
		maxAudios:           0,
		allowAudioReference: target.Kind == "audio",
	}
	if target.Kind == "audio" {
		defaults.maxAudios = 6
	}
	reader, ok := domain.(ModelCatalogReader)
	if !ok || reader == nil || strings.TrimSpace(target.ModelKey) == "" {
		return defaults
	}
	catalog, err := reader.AgentModelCatalog()
	if err != nil || catalog == nil {
		return defaults
	}
	_, foundModel, found := findEstimateModel(catalog, target.ModelKey)
	if !found {
		return defaults
	}
	capCfg := estimateCapability(foundModel.CapabilityConfig)

	switch target.Kind {
	case "image":
		if capCfg != nil && capCfg.Image != nil {
			return entityMediaRefLimits{
				maxImages:        capCfg.Image.References.MaxImages,
				maxAudios:        0,
				imageCapDeclared: true,
				audioCapDeclared: true,
			}
		}
	case "video":
		if capCfg != nil && capCfg.Video != nil {
			op := strings.TrimSpace(dependencyString(target.Metadata, "videoEditOperation"))
			if op == "" {
				if slices.Contains(capCfg.Video.Operations, "reference_to_video") {
					op = "reference_to_video"
				} else if slices.Contains(capCfg.Video.Operations, "image_to_video") {
					op = "image_to_video"
				} else if slices.Contains(capCfg.Video.Operations, "audio_to_video") {
					op = "audio_to_video"
				} else {
					op = strings.TrimSpace(capCfg.Video.DefaultOperation)
				}
			}
			switch op {
			case "reference_to_video":
				refs := modelcatalog.VideoReferencesForOperation(capCfg.Video, "reference_to_video")
				return entityMediaRefLimits{
					maxImages:           refs.MaxImages,
					maxAudios:           refs.MaxAudios,
					imageCapDeclared:    true,
					audioCapDeclared:    true,
					allowAudioReference: refs.MaxAudios > 0,
				}
			case "audio_to_video":
				audioMax := modelcatalog.VideoAudioMaxAudios(capCfg.Video)
				return entityMediaRefLimits{
					maxImages:           0,
					maxAudios:           audioMax,
					imageCapDeclared:    true,
					audioCapDeclared:    true,
					allowAudioReference: audioMax > 0,
				}
			case "text_to_video":
				return entityMediaRefLimits{
					maxImages:           0,
					maxAudios:           0,
					imageCapDeclared:    true,
					audioCapDeclared:    true,
					allowAudioReference: false,
				}
			default:
				frameMaxImages, frameMaxAudios := modelcatalog.VideoFrameLimits(capCfg.Video, true)
				return entityMediaRefLimits{
					maxImages:           frameMaxImages,
					maxAudios:           frameMaxAudios,
					imageCapDeclared:    true,
					audioCapDeclared:    true,
					allowAudioReference: frameMaxAudios > 0,
				}
			}
		}
	case "audio":
		if len(foundModel.MediaCapabilities) > 0 {
			var parsed struct {
				Audio *struct {
					ReferenceKinds []string `json:"referenceKinds"`
					Controls       map[string]struct {
						Max *int `json:"max"`
					} `json:"controls"`
				} `json:"audio"`
			}
			if json.Unmarshal(foundModel.MediaCapabilities, &parsed) == nil && parsed.Audio != nil {
				allowAudio := slices.Contains(parsed.Audio.ReferenceKinds, "audio")
				allowImage := slices.Contains(parsed.Audio.ReferenceKinds, "image")
				maxAudios := 0
				if allowAudio {
					maxAudios = 6
					if ctrl, ok := parsed.Audio.Controls["audio_urls"]; ok && ctrl.Max != nil && *ctrl.Max >= 0 {
						maxAudios = *ctrl.Max
					}
				}
				maxImages := 0
				if allowImage {
					maxImages = 1
				}
				return entityMediaRefLimits{
					maxImages:           maxImages,
					maxAudios:           maxAudios,
					imageCapDeclared:    true,
					audioCapDeclared:    true,
					allowAudioReference: allowAudio,
				}
			}
		}
	}
	return defaults
}

func appendEntityCardProductionReferenceMedia(
	input map[string]any,
	userID string,
	target GenerationTarget,
	nodeID string,
	node map[string]any,
	roleIndex int,
	totalCharacterRefs int,
	limits entityMediaRefLimits,
	lookupResource func(resourceID string) (*model.Resource, error),
	lookupAsset func(userID, assetID string) (*model.Asset, error),
	audioBindingLines *[]string,
) error {
	meta := dependencyMetadata(node)
	assetID := strings.TrimSpace(dependencyString(meta, "characterAssetId"))
	var doc *entityAssetDocument
	if lookupAsset != nil && assetID != "" {
		asset, err := lookupAsset(userID, assetID)
		if err != nil {
			return err
		}
		// Strictly guard unified EntityAsset (primary_version_id == "") so legacy
		// versioned project_characters are not read as empty unified cards.
		if asset != nil && asset.Kind == "entity" && strings.TrimSpace(asset.PrimaryVersionID) == "" {
			if parsed, parseErr := parseEntityAssetDocument(asset); parseErr == nil {
				doc = &parsed
			}
		}
	}

	imageResourceIDs := []string{}
	seenImg := map[string]bool{}
	addImgID := func(rid string) {
		rid = strings.TrimSpace(strings.TrimPrefix(rid, "resource:"))
		if rid == "" || seenImg[rid] {
			return
		}
		seenImg[rid] = true
		imageResourceIDs = append(imageResourceIDs, rid)
	}

	var voiceSampleRID string
	var voiceKey, voiceInstructions string
	entityName := strings.TrimSpace(dependencyString(meta, "characterName"))
	if entityName == "" {
		entityName = strings.TrimSpace(dependencyString(node, "title"))
	}
	if doc != nil {
		if strings.TrimSpace(doc.Title) != "" {
			entityName = strings.TrimSpace(doc.Title)
		}
		if cover := preferredEntityCover(doc.Data.Representations); cover != nil {
			addImgID(cover.ResourceID)
			addImgID(cover.StorageKey)
		}
		for _, rep := range doc.Data.Representations {
			addImgID(rep.ResourceID)
			addImgID(rep.StorageKey)
		}
		if normalizeEntityCategory(doc.Category) == "character" && doc.Data.Voice != nil {
			voiceSampleRID = strings.TrimSpace(doc.Data.Voice.SampleResourceID)
			if voiceSampleRID == "" {
				voiceSampleRID = strings.TrimSpace(strings.TrimPrefix(doc.Data.Voice.SampleStorageKey, "resource:"))
			}
			voiceKey = strings.TrimSpace(doc.Data.Voice.VoiceKey)
			voiceInstructions = strings.TrimSpace(doc.Data.Voice.Instructions)
		}
	}
	if len(imageResourceIDs) == 0 {
		if key := strings.TrimSpace(dependencyString(meta, "storageKey")); strings.HasPrefix(key, "resource:") {
			addImgID(key)
		}
	}

	existingAudios, _ := input["referenceAudios"].([]any)
	remainingAudioSlots := limits.maxAudios - len(existingAudios)
	injectedVoiceSlot := 0
	if limits.allowAudioReference && remainingAudioSlots > 0 && voiceSampleRID != "" && lookupResource != nil {
		res, err := lookupResource(voiceSampleRID)
		if err != nil {
			return err
		}
		if res != nil && res.UserID == userID && res.Status == model.ResourceStatusReady && strings.HasPrefix(strings.ToLower(res.MimeType), "audio/") {
			existingAudios = append(existingAudios, map[string]any{
				"id":         nodeID + ":voice",
				"storageKey": "resource:" + res.ID,
				"mimeType":   res.MimeType,
				"durationMs": res.DurationMs,
			})
			input["referenceAudios"] = existingAudios
			injectedVoiceSlot = len(existingAudios)
		}
	}

	existingImages, _ := input["referenceImages"].([]any)
	remainingImageSlots := limits.maxImages - len(existingImages)
	if !limits.imageCapDeclared {
		// When model capability is undeclared, include at most 1 preferred cover per entity.
		remainingImageSlots = 1
	}

	hasVoiceKey := voiceKey != ""
	includeImages := target.Kind != "audio" || (injectedVoiceSlot == 0 && !hasVoiceKey && len(existingImages) == 0 && len(existingAudios) == 0)
	if includeImages && remainingImageSlots > 0 && lookupResource != nil {
		added := 0
		for idx, rid := range imageResourceIDs {
			if added >= remainingImageSlots {
				break
			}
			res, err := lookupResource(rid)
			if err != nil {
				return err
			}
			if res == nil || res.UserID != userID || res.Status != model.ResourceStatusReady || !strings.HasPrefix(strings.ToLower(res.MimeType), "image/") {
				continue
			}
			itemID := nodeID
			if idx > 0 {
				itemID = fmt.Sprintf("%s:rep-%d", nodeID, idx+1)
			}
			existingImages = append(existingImages, map[string]any{
				"id":         itemID,
				"storageKey": "resource:" + res.ID,
				"mimeType":   res.MimeType,
				"width":      res.Width,
				"height":     res.Height,
			})
			added++
		}
		if added > 0 {
			input["referenceImages"] = existingImages
		}
	}

	if target.Kind == "audio" {
		// Audio mode MUST NOT inject visual character appearance descriptions into the
		// spoken prompt. Bind voice sample slots or apply single-character voiceKey/instructions.
		if injectedVoiceSlot > 0 {
			label := entityName
			if label == "" {
				label = fmt.Sprintf("角色%d", roleIndex)
			}
			bindingLine := fmt.Sprintf("@角色%d（「%s」）音色参考 @音频%d。", roleIndex, label, injectedVoiceSlot)
			if audioBindingLines != nil {
				*audioBindingLines = append(*audioBindingLines, bindingLine)
			}
		} else if totalCharacterRefs == 1 && (voiceKey != "" || voiceInstructions != "") {
			if cfg, ok := input["config"].(map[string]any); ok && cfg != nil {
				if voiceKey != "" {
					cfg["audioVoice"] = voiceKey
				}
				if voiceInstructions != "" {
					if prev, _ := cfg["audioInstructions"].(string); strings.TrimSpace(prev) != "" {
						cfg["audioInstructions"] = voiceInstructions + "；" + strings.TrimSpace(prev)
					} else {
						cfg["audioInstructions"] = voiceInstructions
					}
				}
			}
		}
		return nil
	}

	// For image (and video when not already present), append compiled visual/setting description.
	refPrompt := ""
	if doc != nil {
		refPrompt = strings.TrimSpace(compileEntityReferencePrompt(*doc))
	} else {
		refPrompt = strings.TrimSpace(dependencyString(meta, "characterPrompt"))
	}
	if refPrompt != "" && (target.Kind == "image" || target.Kind == "video") {
		existingPrompt, _ := input["prompt"].(string)
		if !strings.Contains(existingPrompt, refPrompt) {
			if strings.TrimSpace(existingPrompt) != "" {
				input["prompt"] = strings.TrimSpace(existingPrompt) + "\n\n" + refPrompt
			} else {
				input["prompt"] = refPrompt
			}
		}
	}
	return nil
}
