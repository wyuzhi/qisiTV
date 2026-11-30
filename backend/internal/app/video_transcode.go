package app

import (
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/playback"
)

var ErrPlaybackNotReady = playback.ErrNotReady

func (s *Service) RecoverPlaybackTranscodes() { logPlaybackRecovery(s.playbackRuntime().Recover()) }

func (s *Service) PrepareResourcePlayback(userID, resourceID string) (*model.Resource, error) {
	resource, err := s.Resource(userID, resourceID)
	if err != nil {
		return nil, err
	}
	if err := s.playbackRuntime().Prepare(resource); err != nil {
		return nil, err
	}
	return s.Resource(userID, resourceID)
}
