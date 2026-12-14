package app

import (
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/operations"
	localtask "qisitv/backend/internal/task"
)

func (s *Service) prepareSeedreamOutputNodes(task model.Task) error {
	if localtask.SeedreamOutputRoot(task) == "" || task.ProjectID == "" {
		return nil
	}
	outputs, err := s.generationDeliverer().LoadedOutputs(task.ID)
	if err != nil {
		return err
	}
	_, _, err = operations.PrepareVariableImageOutputNodes(s.repo, s.canvasDomain(), task, outputs)
	return err
}
