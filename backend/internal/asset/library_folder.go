package asset

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/repository"
)

const maxUserAssetMoveBatch = 200
const assetFolderAssignmentAttempts = 3

func (l *Library) AssetFolders(userID string) ([]model.AssetFolder, error) {
	return l.repo.AssetFolders(userID)
}

func (l *Library) CreateAssetFolder(userID string, req CreateAssetFolderRequest) (model.AssetFolder, error) {
	if err := l.requireHost(); err != nil {
		return model.AssetFolder{}, err
	}
	name, nameKey, err := normalizeAssetFolderName(req.Name)
	if err != nil {
		return model.AssetFolder{}, err
	}
	parentID := strings.TrimSpace(req.ParentID)
	var folder model.AssetFolder
	err = l.host.WithStorageLock(func() error {
		return l.repo.Transaction(func(tx *repository.Repository) error {
			if parentID != "" {
				parent, parentErr := tx.AssetFolderForUser(userID, parentID)
				if parentErr != nil {
					if isNotFound(parentErr) {
						return kernel.BadAuthRequest("父级素材分类不存在")
					}
					return parentErr
				}
				if strings.TrimSpace(parent.ParentID) != "" {
					return kernel.BadAuthRequest("素材分类最多支持两级目录")
				}
			}
			exists, existsErr := tx.AssetFolderNameExists(userID, parentID, nameKey, "")
			if existsErr != nil {
				return existsErr
			}
			if exists {
				return kernel.BadAuthRequest("已存在同名素材分类")
			}
			position, positionErr := tx.NextAssetFolderPosition(userID)
			if positionErr != nil {
				return positionErr
			}
			now := time.Now().UTC()
			folder = model.AssetFolder{ID: kernel.NewID(), UserID: userID, ParentID: parentID, Name: name, NameKey: nameKey, Position: position, CreatedAt: now, UpdatedAt: now}
			if err := tx.CreateAssetFolder(&folder); err != nil {
				if isAssetFolderNameConflict(err) {
					return kernel.BadAuthRequest("已存在同名素材分类")
				}
				return err
			}
			return nil
		})
	})
	if err != nil {
		return model.AssetFolder{}, err
	}
	return folder, nil
}

func (l *Library) UpdateAssetFolder(userID string, folderID string, req UpdateAssetFolderRequest) (model.AssetFolder, error) {
	if err := l.requireHost(); err != nil {
		return model.AssetFolder{}, err
	}
	name, nameKey, err := normalizeAssetFolderName(req.Name)
	if err != nil {
		return model.AssetFolder{}, err
	}
	folderID = strings.TrimSpace(folderID)
	var folder *model.AssetFolder
	err = l.host.WithStorageLock(func() error {
		return l.repo.Transaction(func(tx *repository.Repository) error {
			item, loadErr := tx.AssetFolderForUser(userID, folderID)
			if loadErr != nil {
				if isNotFound(loadErr) {
					return kernel.BadAuthRequest("素材分类不存在")
				}
				return loadErr
			}
			targetParentID := strings.TrimSpace(item.ParentID)
			if req.ParentID != nil {
				targetParentID = strings.TrimSpace(*req.ParentID)
				if targetParentID == item.ID {
					return kernel.BadAuthRequest("素材分类不能移动到自身下")
				}
				if targetParentID != "" {
					hasChildren, childErr := tx.AssetFolderHasChildren(userID, item.ID)
					if childErr != nil {
						return childErr
					}
					if hasChildren {
						return kernel.BadAuthRequest("包含子分类的目录不能移入其他分类下")
					}
					parent, parentErr := tx.AssetFolderForUser(userID, targetParentID)
					if parentErr != nil {
						if isNotFound(parentErr) {
							return kernel.BadAuthRequest("父级素材分类不存在")
						}
						return parentErr
					}
					if strings.TrimSpace(parent.ParentID) != "" {
						return kernel.BadAuthRequest("素材分类最多支持两级目录")
					}
				}
			}
			exists, existsErr := tx.AssetFolderNameExists(userID, targetParentID, nameKey, item.ID)
			if existsErr != nil {
				return existsErr
			}
			if exists {
				return kernel.BadAuthRequest("已存在同名素材分类")
			}
			item.Name = name
			item.NameKey = nameKey
			item.ParentID = targetParentID
			item.UpdatedAt = time.Now().UTC()
			if err := tx.UpdateAssetFolder(item); err != nil {
				if isNotFound(err) {
					return kernel.BadAuthRequest("素材分类不存在")
				}
				if isAssetFolderNameConflict(err) {
					return kernel.BadAuthRequest("已存在同名素材分类")
				}
				return err
			}
			folder = item
			return nil
		})
	})
	if err != nil {
		return model.AssetFolder{}, err
	}
	return *folder, nil
}

func (l *Library) DeleteAssetFolder(userID string, folderID string) ([]string, error) {
	if err := l.requireHost(); err != nil {
		return nil, err
	}
	var deletedIDs []string
	err := l.host.WithStorageLock(func() error {
		ids, err := l.repo.DeleteAssetFolder(userID, strings.TrimSpace(folderID))
		if isNotFound(err) {
			return kernel.BadAuthRequest("素材分类不存在")
		}
		if errors.Is(err, repository.ErrAssetFolderAssignmentConflict) {
			return kernel.NewAppError(http.StatusConflict, "素材已被其他操作更新，请重试")
		}
		if err != nil {
			return err
		}
		deletedIDs = ids
		return nil
	})
	if err != nil {
		return nil, err
	}
	return deletedIDs, nil
}

func (l *Library) MoveUserAssetsToFolder(userID string, req MoveUserAssetsRequest) error {
	if err := l.requireHost(); err != nil {
		return err
	}
	ids := kernel.UniqueNonEmpty(req.AssetIDs)
	if len(ids) == 0 {
		return kernel.BadAuthRequest("请选择要移动的素材")
	}
	if len(ids) > maxUserAssetMoveBatch {
		return kernel.BadAuthRequest("一次最多移动 200 个素材")
	}
	folderID := strings.TrimSpace(req.FolderID)
	return l.host.WithStorageLock(func() error {
		return l.repo.Transaction(func(tx *repository.Repository) error {
			if folderID != "" {
				if _, err := tx.AssetFolderForUser(userID, folderID); err != nil {
					if isNotFound(err) {
						return kernel.BadAuthRequest("目标素材分类不存在")
					}
					return err
				}
			}
			assets, err := tx.AssetsForUserIDs(userID, ids)
			if err != nil {
				return err
			}
			if len(assets) != len(ids) {
				return kernel.BadAuthRequest("部分素材不存在或不属于当前用户")
			}
			now := time.Now().UTC()
			for index := range assets {
				if err := assignAssetFolder(tx, userID, assets[index], folderID, now); err != nil {
					return err
				}
			}
			return nil
		})
	})
}

func assignAssetFolder(tx *repository.Repository, userID string, item model.Asset, folderID string, now time.Time) error {
	current := item
	for attempt := 0; attempt < assetFolderAssignmentAttempts; attempt++ {
		payloadJSON, err := assetPayloadWithFolder(current.PayloadJSON, folderID, now)
		if err != nil {
			return err
		}
		ok, err := tx.AssignUserAssetFolder(userID, current.ID, folderID, payloadJSON, current.PayloadJSON, now)
		if err != nil {
			return err
		}
		if ok {
			return nil
		}
		fresh, loadErr := tx.AssetForUser(userID, current.ID)
		if loadErr != nil {
			if isNotFound(loadErr) {
				return kernel.BadAuthRequest("部分素材不存在或不属于当前用户")
			}
			return loadErr
		}
		current = *fresh
		now = time.Now().UTC()
	}
	return kernel.NewAppError(http.StatusConflict, "素材已被其他操作更新，请重试")
}

func assetPayloadWithFolder(payloadJSON string, folderID string, updatedAt time.Time) (string, error) {
	var payload map[string]any
	if err := json.Unmarshal([]byte(payloadJSON), &payload); err != nil {
		return "", err
	}
	if folderID == "" {
		delete(payload, "folderId")
	} else {
		payload["folderId"] = folderID
	}
	payload["updatedAt"] = updatedAt.Format(time.RFC3339Nano)
	encoded, err := json.Marshal(payload)
	return string(encoded), err
}

func normalizeAssetFolderName(value string) (string, string, error) {
	name := strings.TrimSpace(value)
	if name == "" {
		return "", "", kernel.BadAuthRequest("请输入素材分类名称")
	}
	if utf8.RuneCountInString(name) > 40 {
		return "", "", kernel.BadAuthRequest("素材分类名称不能超过 40 个字符")
	}
	return name, strings.ToLower(name), nil
}

func isAssetFolderNameConflict(err error) bool {
	if err == nil {
		return false
	}
	message := strings.ToLower(err.Error())
	return strings.Contains(message, "idx_asset_folders_user_parent_name") ||
		strings.Contains(message, "idx_asset_folders_user_name") ||
		strings.Contains(message, "unique constraint") ||
		strings.Contains(message, "duplicate key")
}
