package operations

import (
	"encoding/json"
	"errors"
	"fmt"

	"gorm.io/gorm"
	"qisitv/backend/internal/assistantturns"
	"qisitv/backend/internal/canvas"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/repository"
	localtask "qisitv/backend/internal/task"
)

// generationReleaseRule 决定哪些旧任务的结果允许在原节点被新的付费任务替换。
type generationReleaseRule int

const (
	// releaseFailedOnly 是 submit 的规则：只替换用户可以重做的失败结果。
	releaseFailedOnly generationReleaseRule = iota
	// releaseEnded 是 regenerate 的规则：替换已经结束的结果，成功或失败都算。
	releaseEnded
)

// ReleaseFailedGenerationNodes prepares the target nodes of an external
// submission. A node linked to an earlier task takes a new paid task only when
// that task's outcome is a failure the user may regenerate; its old binding is
// then cleared so the new task owns the node. Any other link (running,
// retrievable, settling or delivered, or a submission without a task record)
// keeps the node: a changed operation key is not evidence that work which may
// still arrive can be bought again.
func ReleaseFailedGenerationNodes(domain Domain, tx *gorm.DB, userID, canvasID string, targets []GenerationTarget) error {
	return releaseGenerationNodes(domain, tx, userID, canvasID, targets, releaseFailedOnly)
}

// ReleaseEndedGenerationNodes is the regenerate counterpart. A node whose task
// has ended, whether it succeeded or failed, is released so the caller can
// redo it in place; the earlier result stays in the asset library. Nodes still
// queued, running, downloading or saving keep their task, and a submission
// that has not been recorded cannot be released.
func ReleaseEndedGenerationNodes(domain Domain, tx *gorm.DB, userID, canvasID string, targets []GenerationTarget) error {
	return releaseGenerationNodes(domain, tx, userID, canvasID, targets, releaseEnded)
}

// GenerationNodeReleaseState describes whether a node's existing generation
// state allows a new submit or regenerate call to replace it.
type GenerationNodeReleaseState struct {
	Releasable       bool
	AlreadyCompleted bool
	HasTaskState     bool
	Details          map[string]any
}

// InspectGenerationNodeReleaseInTx performs a read-only check of whether a
// single canvas node may be released under submit (regenerate=false) or
// regenerate (regenerate=true). It shares the exact release rule used by
// ReleaseFailedGenerationNodes / ReleaseEndedGenerationNodes.
func InspectGenerationNodeReleaseInTx(tx *gorm.DB, userID string, node map[string]any, regenerate bool) (GenerationNodeReleaseState, error) {
	rule := releaseFailedOnly
	if regenerate {
		rule = releaseEnded
	}
	return inspectGenerationNodeReleaseInTx(repository.New(tx), tx, userID, node, rule)
}

// CanAdmitPendingProductionNodeInTx reports whether an unadmitted node in a
// confirmed multi-wave production plan is still clean (for submit) or holds a
// replaceable ended task (for regenerate) so continuation may advance Wave 2+.
func CanAdmitPendingProductionNodeInTx(tx *gorm.DB, userID string, node map[string]any, regenerate bool) (bool, error) {
	if node == nil {
		return false, nil
	}
	state, err := InspectGenerationNodeReleaseInTx(tx, userID, node, regenerate)
	if err != nil {
		return false, err
	}
	if regenerate {
		return state.Releasable, nil
	}
	return !state.HasTaskState, nil
}

func inspectGenerationNodeReleaseInTx(repo *repository.Repository, tx *gorm.DB, userID string, node map[string]any, rule generationReleaseRule) (GenerationNodeReleaseState, error) {
	if node == nil {
		return GenerationNodeReleaseState{Releasable: false}, nil
	}
	meta := dependencyMetadata(node)
	taskID, operationKey := dependencyString(meta, "taskId"), dependencyString(meta, "taskClientOperationId")
	if taskID == "" && operationKey == "" && dependencyString(meta, "generationSubmissionState") == "" && meta["status"] != "loading" && meta["taskStatus"] != "queued" && meta["taskStatus"] != "running" {
		return GenerationNodeReleaseState{Releasable: true}, nil
	}
	// The operation key names the node's latest submission; a retry keeps the
	// old taskId until its own task is accepted.
	var (
		task *model.Task
		err  error
	)
	if operationKey != "" {
		task, err = repo.TaskByClientOperation(userID, operationKey)
	} else if taskID != "" {
		task, err = repo.TaskForUser(userID, taskID)
	}
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return GenerationNodeReleaseState{}, err
	}
	details := map[string]any{"nodeId": node["id"], "taskId": meta["taskId"]}
	if task != nil && dependencyString(meta, "generationSubmissionState") != "submitting" {
		projection, _, _, err := assistantturns.ProjectTaskInTx(tx, userID, *task)
		if err != nil {
			return GenerationNodeReleaseState{}, err
		}
		details["taskOutcome"] = projection.Outcome
		if generationResultReplaceable(projection.Outcome, rule) {
			return GenerationNodeReleaseState{
				Releasable:       true,
				AlreadyCompleted: projection.Outcome.Phase == "ready",
				HasTaskState:     true,
				Details:          details,
			}, nil
		}
		return GenerationNodeReleaseState{
			Releasable:       false,
			AlreadyCompleted: projection.Outcome.Phase == "ready",
			HasTaskState:     true,
			Details:          details,
		}, nil
	}
	return GenerationNodeReleaseState{
		Releasable:   false,
		HasTaskState: true,
		Details:      details,
	}, nil
}

// CheckGenerationNodesReleasableInTx verifies without mutating the canvas that
// every target node can accept a submit (regenerate=false) or regenerate
// (regenerate=true) call. Used by precheck to fail fast before popping an
// approval card that would fail on generation_task_exists.
func CheckGenerationNodesReleasableInTx(tx *gorm.DB, userID string, doc map[string]any, targets []GenerationTarget, regenerate bool) (blockedNodeID string, alreadyCompleted bool, err error) {
	if tx == nil || len(targets) == 0 {
		return "", false, nil
	}
	nodes := map[string]map[string]any{}
	for _, value := range canvasNodes(doc) {
		if node, ok := value.(map[string]any); ok {
			nodes[dependencyString(node, "id")] = node
		}
	}
	rule := releaseFailedOnly
	if regenerate {
		rule = releaseEnded
	}
	repo := repository.New(tx)
	for _, target := range targets {
		node := nodes[target.NodeID]
		if node == nil {
			continue
		}
		state, checkErr := inspectGenerationNodeReleaseInTx(repo, tx, userID, node, rule)
		if checkErr != nil {
			return "", false, checkErr
		}
		if !state.Releasable {
			return target.NodeID, state.AlreadyCompleted, nil
		}
	}
	return "", false, nil
}

// validateProposedProductionNodesInTx performs a single-pass release & Wave 2+
// admissibility check in parity with prepareAssistantProduction so a multi-wave
// proposal never overquotes already-completed upstream nodes or stalls on
// Wave 2+ with continuation_target_changed.
func validateProposedProductionNodesInTx(tx *gorm.DB, userID string, owned map[string]map[string]any, wave1 map[string]bool, targets []GenerationTarget, regenerate bool) error {
	if tx == nil || len(targets) == 0 {
		return nil
	}
	rule := releaseFailedOnly
	if regenerate {
		rule = releaseEnded
	}
	repo := repository.New(tx)
	for _, target := range targets {
		node := owned[target.NodeID]
		if node == nil {
			continue
		}
		state, checkErr := inspectGenerationNodeReleaseInTx(repo, tx, userID, node, rule)
		if checkErr != nil {
			return AsError(checkErr)
		}
		details := state.Details
		if details == nil {
			details = map[string]any{"nodeId": target.NodeID}
		}
		if !state.Releasable {
			if !regenerate && state.AlreadyCompleted {
				return PreconditionFailed(
					"generation_task_exists",
					fmt.Sprintf("节点 %s 已有已完成的生成结果，请勿放进普通整片制作提议（已完成的上游参考节点无需加入 productionNodeIds）；如需原地重做请将 regenerate 设为 true，或新建节点", target.NodeID),
					details,
				)
			}
			return PreconditionFailed(
				"generation_task_exists",
				fmt.Sprintf("节点 %s 已关联进行中、待结算或状态未确认的生成任务，请先等待、查询原任务或新建节点，勿重复提交", target.NodeID),
				details,
			)
		}
		if !regenerate && !wave1[target.NodeID] && state.HasTaskState {
			return PreconditionFailed(
				"generation_task_exists",
				fmt.Sprintf("节点 %s 已有历史生成状态，不能作为普通整片计划的后续波次自动推进；如需原地重做请将 regenerate 设为 true，或将其放入首批 nodeIds / 新建节点", target.NodeID),
				details,
			)
		}
	}
	return nil
}

func releaseGenerationNodes(domain Domain, tx *gorm.DB, userID, canvasID string, targets []GenerationTarget, rule generationReleaseRule) error {
	raw, err := domain.UserCanvasProject(userID, canvasID)
	if err != nil {
		return err
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return err
	}
	wanted := map[string]bool{}
	for _, target := range targets {
		wanted[target.NodeID] = true
	}
	repo := repository.New(tx)
	released := false
	for _, value := range canvasNodes(doc) {
		node, _ := value.(map[string]any)
		meta := dependencyMetadata(node)
		if !wanted[dependencyString(node, "id")] {
			continue
		}
		state, err := inspectGenerationNodeReleaseInTx(repo, tx, userID, node, rule)
		if err != nil {
			return err
		}
		if !state.HasTaskState {
			// 通过素材绑定或导入得到的节点没有任务回执，但节点上的旧媒体同样要清掉：
			// 新任务失败时 RecordTaskFailures 会跳过仍有媒体的节点，节点会停在 loading。
			if rule == releaseEnded {
				changed := canvas.ClearInPlaceGenerationOutput(node)
				if meta["status"] != "idle" {
					meta["status"] = "idle"
					changed = true
				}
				released = released || changed
			}
			continue
		}
		if state.Releasable {
			if rule == releaseEnded {
				canvas.ClearInPlaceGenerationOutput(node)
			}
			canvas.ClearGenerationAttemptMetadata(meta)
			meta["status"] = "idle"
			released = true
			continue
		}
		return PreconditionFailed("generation_task_exists", "节点已关联生成任务，请先查询原任务；需要另做一份时请新建节点", state.Details)
	}
	if !released {
		return nil
	}
	encoded, err := json.Marshal(doc)
	if err != nil {
		return err
	}
	_, _, err = domain.CommitUserCanvasDocument(userID, canvasID, canvasRevision(doc), encoded)
	return err
}

// generationResultReplaceable 是 submit 与 regenerate 唯一的释放规则差异。
// running、retrievable（结果仍可能到达）和正在下载保存（fetching）都不算结束。
// 失败但 regenerate=blocked（例如仍在核对扣费）也不能释放，否则旧任务稍后结算
// 会与新任务重复计费；allowed/confirm 才表示这次失败已经可以重做。
func generationResultReplaceable(outcome model.TaskOutcome, rule generationReleaseRule) bool {
	if rule == releaseEnded {
		return outcome.Phase == "ready" || (outcome.Phase == "failed" && outcome.Regenerate != "blocked")
	}
	return localtask.RegenerableFailure(outcome)
}
