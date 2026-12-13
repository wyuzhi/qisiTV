package cloudsync

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
)

const maxSyncedSessionsPerCanvas = 10

func (s *Service) SetSessionBridge(bridge AssistantSessionBridge) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.sessionBridge = bridge
	s.mu.Unlock()
}

func (s *Service) getSessionBridge() AssistantSessionBridge {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.sessionBridge
}

// pushCanvasSessionsBestEffort uploads lightweight Pi Durable assistant
// sessions for canvasID after a successful canvas push. Session sync failures
// never roll back or fail the primary canvas sync; instead they return a soft
// warning string for user visibility.
func (s *Service) pushCanvasSessionsBestEffort(ctx context.Context, cred Credential, canvasID string) (int, string) {
	bridge := s.getSessionBridge()
	if bridge == nil || ctx.Err() != nil {
		return 0, ""
	}
	exported, err := bridge.ExportCanvasSessions(ctx, canvasID, maxSyncedSessionsPerCanvas)
	if err != nil {
		return 0, "画布已上传，但本地助手宿主暂不可用，启动助手后再次上传即可补齐会话"
	}
	if len(exported) == 0 {
		return 0, ""
	}

	remoteList, err := s.client.ListCanvasSessions(ctx, cred, canvasID, false)
	if err != nil {
		return 0, "画布已上传，但查询云端助手会话失败，稍后重试上传即可补齐"
	}
	remoteByID := make(map[string]RemoteCanvasSessionItem, len(remoteList))
	for _, item := range remoteList {
		remoteByID[item.SessionID] = item
	}

	uploaded := 0
	var firstErr error
	for _, sess := range exported {
		if ctx.Err() != nil {
			break
		}
		payloadBytes := sess.Payload
		contentHash := sess.ContentHash
		if canonical, hash, canonErr := canonicalizeJSONObjectBytes(sess.Payload); canonErr == nil {
			payloadBytes = json.RawMessage(canonical)
			contentHash = hash
		}
		if existing, ok := remoteByID[sess.SessionID]; ok {
			// Never silently clobber a newer remote conversation with an older local snapshot.
			if existing.TurnCount > sess.TurnCount {
				continue
			}
			if existing.ContentHash == contentHash &&
				existing.IsCurrent == sess.IsCurrent &&
				existing.Title == sess.Title &&
				existing.TurnCount == sess.TurnCount {
				continue
			}
		}
		_, putErr := s.client.PutCanvasSession(ctx, cred, canvasID, sess.SessionID, PutCanvasSessionRequest{
			Force:      true,
			IsCurrent:  sess.IsCurrent,
			Title:      sess.Title,
			TurnCount:  sess.TurnCount,
			DeviceName: s.deviceName,
			Payload:    payloadBytes,
		})
		if putErr != nil {
			if firstErr == nil {
				firstErr = putErr
			}
			continue
		}
		uploaded++
	}
	if firstErr != nil {
		return uploaded, "画布已上传，但部分助手会话同步失败，可稍后重新上传补齐"
	}
	return uploaded, ""
}

// pullCanvasSessionsBestEffort downloads and natively restores the caller's
// private assistant sessions for canvasID after a successful canvas pull.
func (s *Service) pullCanvasSessionsBestEffort(ctx context.Context, cred Credential, canvasID string) (int, string) {
	bridge := s.getSessionBridge()
	if bridge == nil || ctx.Err() != nil {
		return 0, ""
	}
	remoteList, err := s.client.ListCanvasSessions(ctx, cred, canvasID, true)
	if err != nil {
		return 0, "画布已拉取，但读取云端助手会话失败，稍后重试拉取即可补齐"
	}
	if len(remoteList) == 0 {
		return 0, ""
	}

	sorted := append([]RemoteCanvasSessionItem(nil), remoteList...)
	sort.SliceStable(sorted, func(i, j int) bool {
		if sorted[i].IsCurrent != sorted[j].IsCurrent {
			return sorted[i].IsCurrent
		}
		if !sorted[i].UpdatedAt.Time.Equal(sorted[j].UpdatedAt.Time) {
			return sorted[i].UpdatedAt.Time.After(sorted[j].UpdatedAt.Time)
		}
		return sorted[i].Revision > sorted[j].Revision
	})

	toImport := make([]PortableSessionExport, 0, len(sorted))
	for _, item := range sorted {
		if len(item.Payload) == 0 {
			continue
		}
		toImport = append(toImport, PortableSessionExport{
			SessionID:   item.SessionID,
			IsCurrent:   item.IsCurrent,
			Title:       item.Title,
			TurnCount:   item.TurnCount,
			ContentHash: item.ContentHash,
			Payload:     item.Payload,
		})
	}
	if len(toImport) == 0 {
		return 0, ""
	}
	res, err := bridge.ImportCanvasSessions(ctx, canvasID, toImport)
	if err != nil {
		return 0, "画布已拉取，但本地助手宿主暂不可用，启动助手后再次拉取即可恢复会话"
	}
	if res.SkippedBusy > 0 {
		return res.Imported, fmt.Sprintf("画布已拉取，有 %d 段正在进行的本地助手会话未覆盖，结束后可再次拉取", res.SkippedBusy)
	}
	if res.SkippedFailed > 0 {
		return res.Imported, fmt.Sprintf("画布已拉取，有 %d 段云端助手会话格式异常已跳过", res.SkippedFailed)
	}
	return res.Imported, ""
}
