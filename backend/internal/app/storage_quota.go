package app

import (
	"infinite-canvas/backend/internal/generation"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/repository"
	"infinite-canvas/backend/internal/resource"
)

type AccountFileStorageUsage = resource.AccountFileStorageUsage

func (s *Service) AccountFileStorageUsage(u string) (*AccountFileStorageUsage, error) {
	return resource.FileStorageUsageWithLoader(s.repo, s.RuntimePolicy, u)
}
func (s *Service) createTaskWithinStorageQuota(task *model.Task, policy RuntimePolicySetting) error {
	return resource.CreateTaskWithinStorageQuota(s.repo, &s.storageMu, task, policy)
}
func createTaskWithStorageQuotaRepository(repo *repository.Repository, task *model.Task, policy RuntimePolicySetting) error {
	return resource.CreateTaskWithStorageQuota(repo, task, policy)
}
func (s *Service) saveTaskCompletionWithinStorageQuota(task *model.Task, resultJSON, opsJSON []byte, hasCanvasOps bool) error {
	resultJSON, err := generation.PrepareLocalMaskTaskCompletion(*task, resultJSON, s.decryptTaskInputJSON, s.bindGenerationRuntime, s.persistTaskGeneratedMediaResult)
	if err != nil {
		return err
	}
	err = resource.SaveTaskCompletionWithLoader(s.repo, &s.storageMu, s.RuntimePolicy, task, resultJSON, opsJSON, hasCanvasOps, s.completionInputJSON, s.captureCanvasWorkflowSource)
	if err == nil {
		s.deliveryWakeup.Signal()
	}
	return err
}
