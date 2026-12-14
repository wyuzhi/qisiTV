package operations

import (
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"time"

	"gorm.io/gorm"

	"qisitv/backend/internal/assets"
	"qisitv/backend/internal/canvas"
	"qisitv/backend/internal/conversation"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/repository"
	localtask "qisitv/backend/internal/task"
	"qisitv/backend/internal/taskbinding"
)

func WorkspaceTask(repo *repository.Repository, userID, id string) (*model.Task, error) {
	if repo == nil {
		return nil, gorm.ErrRecordNotFound
	}
	return repo.TaskForUser(userID, id)
}

func GenerationOutputs(repo *repository.Repository, taskID string) ([]localtask.CanonicalOutput, error) {
	if repo == nil {
		return nil, nil
	}
	results, err := repo.GenerationOutputResults(taskID)
	if err != nil {
		return nil, err
	}
	outputs, err := localtask.DecodeOutputResults(results)
	if err != nil {
		return nil, &taskbinding.Error{Status: 412, Reason: localtask.MaterializeErrorDeliveryUnreadable, Message: "任务产物无法读取，不能当作已就绪结果绑定"}
	}
	return outputs, nil
}

func OwnedReadyResource(repo *repository.Repository, userID, resourceID string) (*model.Resource, error) {
	resourceID = strings.TrimSpace(resourceID)
	if repo == nil || resourceID == "" {
		return nil, &taskbinding.Error{Status: 412, Reason: localtask.MaterializeErrorResourceMissing, Message: "任务资源不存在"}
	}
	resource, err := repo.ResourceForUser(userID, resourceID)
	if err == nil {
		if resource.Status != model.ResourceStatusReady {
			return nil, &taskbinding.Error{Status: 412, Reason: localtask.MaterializeErrorResourceNotReady, Message: "任务资源未就绪"}
		}
		return resource, nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	if _, lookupErr := repo.Resource(resourceID); lookupErr == nil {
		return nil, &taskbinding.Error{Status: 403, Reason: localtask.MaterializeErrorResourceForeign, Message: "任务资源不属于当前用户"}
	}
	return nil, &taskbinding.Error{Status: 412, Reason: localtask.MaterializeErrorResourceMissing, Message: "任务资源不存在"}
}

func OwnedAsset(repo *repository.Repository, userID, assetID string) (*model.Asset, error) {
	assetID = strings.TrimSpace(assetID)
	if repo == nil || assetID == "" {
		return nil, &taskbinding.Error{Status: 412, Reason: "output_not_ready", Message: "任务素材尚未就绪"}
	}
	asset, err := repo.AssetForUser(userID, assetID)
	if err == nil {
		return asset, nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	existing, lookupErr := repo.Asset(assetID)
	if lookupErr == nil && existing != nil && existing.UserID != userID {
		return nil, &taskbinding.Error{Status: 403, Reason: localtask.MaterializeErrorAssetForeign, Message: "任务素材不属于当前用户"}
	}
	return nil, &taskbinding.Error{Status: 412, Reason: "output_not_ready", Message: "任务素材尚未就绪"}
}

func populateTaskBindMetadata(patch *canvas.TaskOutputBind, task *model.Task) {
	if patch == nil || task == nil {
		return
	}
	patch.TaskType = task.Type
	patch.TaskPrompt = strings.TrimSpace(task.Prompt)
	patch.TaskModel = strings.TrimSpace(task.Model)
	if task.CompletedAt != nil && !task.CompletedAt.IsZero() {
		patch.TaskCompletedAt = task.CompletedAt.UTC().Format(time.RFC3339)
	} else if !task.CreatedAt.IsZero() {
		patch.TaskCompletedAt = task.CreatedAt.UTC().Format(time.RFC3339)
	}
	if strings.TrimSpace(task.InputJSON) != "" {
		var input struct {
			Config struct {
				Size    string `json:"size"`
				Quality string `json:"quality"`
			} `json:"config"`
		}
		if json.Unmarshal([]byte(task.InputJSON), &input) == nil {
			patch.TaskSize = strings.TrimSpace(input.Config.Size)
			patch.TaskQuality = strings.TrimSpace(input.Config.Quality)
		}
	}
}

func PrepareCanvasNodeBind(repo *repository.Repository, userID string, patch canvas.TaskOutputBind) (canvas.TaskOutputBind, *model.Task, error) {
	patch.AllowEmptyVideo = false
	patch.PendingClientOperationID = ""
	patch.TaskType = ""
	patch.TaskPrompt = ""
	patch.TaskModel = ""
	patch.TaskProviderRequestID = ""
	patch.TaskSize = ""
	patch.TaskQuality = ""
	patch.TaskCompletedAt = ""
	task, err := repo.TaskForUser(userID, patch.TaskID)
	if err != nil {
		return canvas.TaskOutputBind{}, nil, err
	}
	if task != nil {
		populateTaskBindMetadata(&patch, task)
		if task.ProjectID == patch.CanvasID && task.Type == "canvas_video" && task.Status == model.TaskStatusSucceeded {
			patch.TaskProviderRequestID = strings.TrimSpace(task.ProviderRequestID)
		}
	}
	if task != nil && task.UserID == userID && task.ProjectID == patch.CanvasID && task.Type == model.TaskTypeTimelineRender && task.Provider == "local" && task.Model == "ffmpeg" && task.Status == model.TaskStatusSucceeded {
		patch.AllowEmptyVideo = true
	}
	if task != nil && task.UserID == userID && task.ProjectID == patch.CanvasID && (task.Type == model.TaskTypeDepthCapture || task.Type == "canvas_video") && task.Status == model.TaskStatusSucceeded && task.ClientOperationID != nil {
		target := localtask.TargetBindingFromInput(task.InputJSON)
		if target.NodeID == patch.NodeID && target.Source == "canvas" {
			patch.PendingClientOperationID = strings.TrimSpace(*task.ClientOperationID)
		}
	}
	return patch, task, nil
}

// PrepareVariableImageOutputNodes expands a single-root image task that
// produced 2+ ready image outputs into task-scoped sibling canvas nodes.
func PrepareVariableImageOutputNodes(repo *repository.Repository, canvasSvc *canvas.Service, task model.Task, outputs []localtask.CanonicalOutput) (canvas.TaskOutputBindResult, bool, error) {
	root := localtask.SeedreamOutputRoot(task)
	if root == "" || task.ProjectID == "" || repo == nil || canvasSvc == nil || len(outputs) < 2 {
		return canvas.TaskOutputBindResult{}, false, nil
	}
	var result struct {
		Layers []map[string]any `json:"imageLayers"`
	}
	_ = json.Unmarshal([]byte(task.ResultJSON), &result)
	layers := map[int]map[string]any{}
	for _, layer := range result.Layers {
		if index, ok := layer["imageIndex"].(float64); ok {
			layers[int(index)] = layer
		}
	}
	patches := make([]canvas.TaskOutputBind, 0, len(outputs))
	for _, output := range outputs {
		nodeID := localtask.SeedreamOutputNodeID(task, output.OutputIndex)
		if nodeID == "" || output.MediaType != "image" || output.MaterializedAssetID == "" || output.ResourceID == "" {
			continue
		}
		resource, err := repo.ResourceForUser(task.UserID, output.ResourceID)
		if err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				continue
			}
			return canvas.TaskOutputBindResult{}, false, err
		}
		asset, err := repo.AssetForUser(task.UserID, output.MaterializedAssetID)
		if err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				continue
			}
			return canvas.TaskOutputBindResult{}, false, err
		}
		if resource.Status != model.ResourceStatusReady || asset.UserID != task.UserID || resource.UserID != task.UserID {
			continue
		}
		var payload struct {
			Data struct {
				StorageKey string `json:"storageKey"`
				URL        string `json:"url"`
				DataURL    string `json:"dataUrl"`
			} `json:"data"`
		}
		if json.Unmarshal([]byte(asset.PayloadJSON), &payload) != nil {
			continue
		}
		owned := false
		for _, value := range []string{payload.Data.StorageKey, payload.Data.URL, payload.Data.DataURL} {
			owned = owned || assets.ResourceID(value) == resource.ID
		}
		if !owned || !strings.HasPrefix(resource.MimeType, "image/") {
			continue
		}
		patch := canvas.TaskOutputBind{
			CanvasID: task.ProjectID, NodeID: nodeID, TaskID: task.ID,
			OutputIndex: output.OutputIndex, EffectKey: localtask.AttachNodeEffectKey(task.ID, nodeID, output.OutputIndex),
			MediaType: "image", AssetID: asset.ID, ResourceID: resource.ID,
			StorageKey: "resource:" + resource.ID, Content: assets.FileURL(resource.ID),
			MimeType: resource.MimeType, Bytes: resource.Size, Width: resource.Width, Height: resource.Height,
		}
		populateTaskBindMetadata(&patch, &task)
		patches = append(patches, patch)
	}
	if len(patches) < 2 {
		return canvas.TaskOutputBindResult{}, false, nil
	}
	sort.Slice(patches, func(i, j int) bool { return patches[i].OutputIndex < patches[j].OutputIndex })
	return canvasSvc.PrepareSeedreamOutputs(task.UserID, task.ProjectID, root, task.ID, patches, layers)
}

func UserConversation(repo *repository.Repository, tx *gorm.DB, userID, conversationID string) (taskbinding.ConversationView, error) {
	if repo == nil {
		return taskbinding.ConversationView{}, gorm.ErrRecordNotFound
	}
	row, err := repo.CreationConversation(tx, userID, conversationID)
	if err != nil {
		return taskbinding.ConversationView{}, err
	}
	view := taskbinding.ConversationView{
		ID:       row.ConversationID,
		Revision: row.Revision,
		Deleted:  row.Deleted,
	}
	if !row.Deleted {
		view.Document = []byte(row.Document)
	}
	return view, nil
}

func AttachConversationMessage(repo *repository.Repository, tx *gorm.DB, userID string, input taskbinding.MessageAttachInput) (taskbinding.ConversationView, error) {
	var svc *conversation.Service
	if repo == nil {
		svc = conversation.New(nil)
	} else {
		svc = conversation.New(conversation.NewStore(repo))
		if tx != nil {
			svc = svc.WithTx(tx)
		}
	}
	record, err := svc.AttachMessageResult(userID, conversation.AttachInput{
		ConversationID: input.ConversationID,
		MessageID:      input.MessageID,
		TaskID:         input.TaskID,
		EffectKey:      input.EffectKey,
		ResultURLs:     input.ResultURLs,
		Status:         input.Status,
		Content:        input.Content,
	})
	if err != nil {
		return taskbinding.ConversationView{}, MapConversationAttachError(err)
	}
	return taskbinding.ConversationView{
		ID:       record.ID,
		Revision: record.Revision,
		Deleted:  record.Deleted,
		Document: record.Document,
	}, nil
}

func MapConversationAttachError(err error) error {
	if err == nil {
		return nil
	}
	var convErr *conversation.Error
	if !errors.As(err, &convErr) {
		return err
	}
	switch convErr.Reason {
	case conversation.ReasonNotFound:
		return &taskbinding.Error{Status: 404, Reason: "conversation_deleted", Message: convErr.Message}
	case conversation.ReasonDeleted:
		return &taskbinding.Error{Status: 409, Reason: "conversation_deleted", Message: convErr.Message}
	case conversation.ReasonMessageTaskMismatch:
		return &taskbinding.Error{Status: 409, Reason: "message_task_mismatch", Message: convErr.Message}
	case conversation.ReasonStaleRevision, conversation.ReasonConflict:
		return &taskbinding.Error{Status: 409, Reason: "stale_revision", Message: convErr.Message}
	default:
		return &taskbinding.Error{Status: convErr.Status, Reason: convErr.Reason, Message: convErr.Message}
	}
}
