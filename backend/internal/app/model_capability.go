package app

import (
	"qisitv/backend/internal/generation"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/modelcatalog"
)

func (s *Service) ValidateTaskCapability(input map[string]any) error {
	return generation.ValidateTaskCapability(input, s.resolveVideoCapability, s.channelModelLookup(), func(in *generation.Input) error { return generation.ResolveImageCapability(s.repo, s.ReadLocalModelConfig, in) })
}

func (s *Service) channelModelLookup() modelcatalog.ChannelModelLookup {
	return func(channelID, modelKey string) (*model.ChannelModel, error) {
		return s.repo.ChannelModelByKey(channelID, modelKey)
	}
}
