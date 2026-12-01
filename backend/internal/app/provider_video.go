package app

import (
	"context"

	"infinite-canvas/backend/internal/generation"
)

func (s *Service) resolveVideoCapability(ctx context.Context, input *canvasGenerationInput) error {
	return generation.ResolveVideoCapability(ctx, s.repo, s.ReadLocalModelConfig, input)
}
