package operations

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"infinite-canvas/backend/internal/model"
)

// Store 负责操作记录的持久化去重。它和业务写入共用同一个数据库与同一个事务：
// 只有画布写入与操作记录一起提交，才不会出现「记录写了但业务没写」的假幂等。
type Store struct {
	db *gorm.DB
}

func NewStore(db *gorm.DB) *Store { return &Store{db: db} }

func (s *Store) Available() bool { return s != nil && s.db != nil }

// RunRequest 是一次幂等执行的全部输入。
// TurnID 为空表示这次写入不属于助手回合（CLI/MCP/owner 直连/手工 UI）。
type RunRequest struct {
	UserID               string
	OpID                 string
	Op                   string
	PayloadHash          string
	AlternatePayloadHash string
	TurnID               string
	CanvasID             string
	CallerKind           string
	ClientID             string
	ClientLabel          string
	TurnGuard            TurnGuard
	AfterCommitInTx      func(tx *gorm.DB) error
	OnErrorInTx          func(tx *gorm.DB, err error) error
}

// TurnGuard closes the preflight/settlement race on the same connection as
// the operation receipt and canvas mutation. Manual operations have no turn.
type TurnGuard interface {
	VerifyOpenAssistantTurnInTx(tx *gorm.DB, userID, turnID, canvasID string) error
}

// CanonicalJSON 把 params 收成 encoding/json 的稳定字节：对象键按字母序、紧凑、无多余空白。
// 数字用 json.Number 保原样十进制文本，避免 float64 把超过 2^53 的整数收成同一值。
// 非法 JSON 或第一个值之后还有第二个文档时保持原字节，避免只解析前缀。
func CanonicalJSON(payload []byte) []byte {
	trimmed := bytes.TrimSpace(payload)
	if len(trimmed) == 0 {
		return []byte("{}")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	var value any
	if err := dec.Decode(&value); err != nil {
		return append([]byte(nil), payload...)
	}
	offset := int(dec.InputOffset())
	if offset < 0 || offset > len(trimmed) {
		return append([]byte(nil), payload...)
	}
	if rest := bytes.TrimSpace(trimmed[offset:]); len(rest) > 0 {
		return append([]byte(nil), payload...)
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return append([]byte(nil), payload...)
	}
	return encoded
}

// PayloadHash 是幂等键的组成部分：同 opId 同 payload 才允许回读原结果。
func PayloadHash(op string, payload []byte) string {
	sum := sha256.Sum256(append([]byte(op+"\x00"), payload...))
	return hex.EncodeToString(sum[:])
}

func payloadHashAccepted(stored string, req RunRequest) bool {
	if stored == req.PayloadHash {
		return true
	}
	alternate := strings.TrimSpace(req.AlternatePayloadHash)
	return alternate != "" && stored == alternate
}

// RunOutcome 描述一次执行是真正执行了还是回读了历史结果。
type RunOutcome struct {
	Result   []byte
	Replayed bool
}

// Run 在一个事务里执行 fn，并用 opId 做持久化去重。
// opId 为空表示调用方不需要幂等保证（只读操作）。
func (s *Store) Run(ctx context.Context, req RunRequest, fn func(tx *gorm.DB) ([]byte, error)) (RunOutcome, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if !s.Available() {
		return RunOutcome{}, newError(CodeInternal, "op_store_unavailable", "操作记录存储不可用", nil)
	}
	db := s.db.WithContext(ctx)
	if strings.TrimSpace(req.OpID) == "" {
		out, err := fn(db)
		return RunOutcome{Result: out}, err
	}
	if req.Op == "skill.script.run" || runsOutsideOperationTx(req.Op) {
		return s.runOutOfTx(db, req, fn)
	}
	var outcome RunOutcome
	err := db.Transaction(func(tx *gorm.DB) error {
		record := model.AgentOpRecord{OpID: req.OpID, UserID: req.UserID, Op: req.Op,
			PayloadHash: req.PayloadHash, Status: "running", TurnID: strings.TrimSpace(req.TurnID),
			CallerKind: strings.TrimSpace(req.CallerKind), ClientID: strings.TrimSpace(req.ClientID),
			ClientLabel: strings.TrimSpace(req.ClientLabel)}
		createRes := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&record)
		if createRes.Error != nil && !isDuplicateKey(createRes.Error) {
			return AsError(createRes.Error)
		}
		if createRes.Error != nil || createRes.RowsAffected == 0 {
			var existing model.AgentOpRecord
			if findErr := tx.Where("user_id = ? AND op_id = ?", req.UserID, req.OpID).First(&existing).Error; findErr != nil {
				if createRes.Error != nil {
					return AsError(createRes.Error)
				}
				return AsError(findErr)
			}
			if existing.Status != "succeeded" {
				return Conflict("operation_in_progress",
					"同一操作正在执行或上次未成功，未回放结果", map[string]any{"opId": req.OpID, "status": existing.Status})
			}
			if !payloadHashAccepted(existing.PayloadHash, req) || existing.Op != req.Op {
				return Conflict("operation_id_reused_with_different_payload",
					"同一操作 ID 已用于不同的请求内容；请换用新的操作 ID",
					map[string]any{"opId": req.OpID, "existingOp": existing.Op})
			}
			outcome = RunOutcome{Result: []byte(existing.ResultJSON), Replayed: true}
			return nil
		}
		if strings.TrimSpace(req.TurnID) != "" {
			if req.TurnGuard == nil {
				return PreconditionFailed("turn_guard_unavailable", "助手轮次校验不可用", nil)
			}
			if err := req.TurnGuard.VerifyOpenAssistantTurnInTx(tx, req.UserID, req.TurnID, req.CanvasID); err != nil {
				return err
			}
		}
		out, runErr := fn(tx)
		if runErr != nil {
			if req.OnErrorInTx != nil {
				runErr = req.OnErrorInTx(tx, runErr)
			}
			return runErr
		}
		if err := tx.Model(&model.AgentOpRecord{}).Where("user_id = ? AND op_id = ?", req.UserID, req.OpID).
			Updates(map[string]any{"status": "succeeded", "result_json": string(out), "turn_id": strings.TrimSpace(req.TurnID)}).Error; err != nil {
			return AsError(err)
		}
		if req.AfterCommitInTx != nil {
			if err := req.AfterCommitInTx(tx); err != nil {
				return AsError(err)
			}
		}
		outcome = RunOutcome{Result: out}
		return nil
	})
	if err != nil {
		var opErr *Error
		if errors.As(err, &opErr) {
			return RunOutcome{}, opErr
		}
		return RunOutcome{}, AsError(err)
	}
	return outcome, nil
}

// runsOutsideOperationTx 标记需要自己管理事务的操作：任务取消和撤销会调用已有的
// 事务实现，不能套在外层写事务里，否则同一 SQLite 连接会重入加锁。
func runsOutsideOperationTx(op string) bool {
	switch op {
	case "task.cancel", "canvas.external.write.undo", "business.call",
		"canvas.video.extract_frames", "canvas.video.separate_audio", "canvas.video.add_label",
		"canvas.video.split_shots", "canvas.image.split_grid",
		"canvas.media.upscale", "canvas.video.smart_erase",
		"workspace.channel.upsert", "workspace.web_search.configure", "workspace.settings.update",
		"workspace.storage.cleanup",
		"workspace.cloud_sync.push", "workspace.cloud_sync.pull", "workspace.cloud_sync.restore",
		"workspace.cloud_sync.remove", "workspace.cloud_sync.purge_trash", "workspace.cloud_sync.preferences", "workspace.cloud_sync.set_space",
		"plugin.protocol.install", "plugin.install",
		"skill.market.install", "skill.github.install", "skill.draft",
		"localmount.materialize":
		return true
	default:
		return false
	}
}

// runningReceiptLease 是 out-of-tx 回执可以重试的租约：执行进程若在回执落定前
// 退出，超过租约后同一 operationId 允许重新执行，而不是永久卡在 operation_in_progress。
// 脚本最长可跑 30 分钟，租约必须留出脚本执行完和回执落定的余量。
func runningReceiptLease(op string) time.Duration {
	switch op {
	case "skill.script.run":
		return 45 * time.Minute
	case "workspace.cloud_sync.push", "workspace.cloud_sync.pull", "workspace.cloud_sync.restore":
		return 10 * time.Minute
	case "workspace.storage.cleanup":
		return 5 * time.Minute
	case "canvas.video.extract_frames", "canvas.video.separate_audio", "canvas.video.add_label",
		"canvas.video.split_shots", "canvas.image.split_grid",
		"canvas.media.upscale", "canvas.video.smart_erase", "localmount.materialize":
		return 4 * time.Minute
	default:
		return 2 * time.Minute
	}
}

func (s *Store) runOutOfTx(db *gorm.DB, req RunRequest, fn func(tx *gorm.DB) ([]byte, error)) (RunOutcome, error) {
	verifyTurn := func(tx *gorm.DB) error {
		if strings.TrimSpace(req.TurnID) == "" {
			return nil
		}
		if req.TurnGuard == nil {
			return PreconditionFailed("turn_guard_unavailable", "助手轮次校验不可用", nil)
		}
		return req.TurnGuard.VerifyOpenAssistantTurnInTx(tx, req.UserID, req.TurnID, req.CanvasID)
	}
	var outcome RunOutcome
	// created_at 同时是这次执行的归属令牌：接管或并发执行只能改到自己的回执。
	record := model.AgentOpRecord{OpID: req.OpID, UserID: req.UserID, Op: req.Op,
		PayloadHash: req.PayloadHash, Status: "running", TurnID: strings.TrimSpace(req.TurnID),
		CallerKind: strings.TrimSpace(req.CallerKind), ClientID: strings.TrimSpace(req.ClientID),
		ClientLabel: strings.TrimSpace(req.ClientLabel), CreatedAt: time.Now().UTC()}
	executionToken := record.CreatedAt
	err := db.Transaction(func(tx *gorm.DB) error {
		createRes := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&record)
		if createRes.Error != nil && !isDuplicateKey(createRes.Error) {
			return AsError(createRes.Error)
		}
		if createRes.Error != nil || createRes.RowsAffected == 0 {
			var existing model.AgentOpRecord
			if findErr := tx.Where("user_id = ? AND op_id = ?", req.UserID, req.OpID).First(&existing).Error; findErr != nil {
				if createRes.Error != nil {
					return AsError(createRes.Error)
				}
				return AsError(findErr)
			}
			if !payloadHashAccepted(existing.PayloadHash, req) || existing.Op != req.Op {
				return Conflict("operation_id_reused_with_different_payload",
					"同一操作 ID 已用于不同的请求内容；请换用新的操作 ID",
					map[string]any{"opId": req.OpID, "existingOp": existing.Op})
			}
			if existing.Status != "succeeded" {
				if existing.Status == "running" && !existing.CreatedAt.IsZero() && time.Since(existing.CreatedAt) >= runningReceiptLease(req.Op) {
					// 上一次执行没有落下最终回执（进程退出或最终写入失败）；按读到的 created_at
					// 做围栏删除，避免把另一个执行刚接管的新回执删掉。
					deleted := tx.Where("user_id = ? AND op_id = ? AND status = ? AND created_at = ?",
						req.UserID, req.OpID, "running", existing.CreatedAt).Delete(&model.AgentOpRecord{})
					if deleted.Error != nil {
						return AsError(deleted.Error)
					}
					if deleted.RowsAffected != 1 {
						return Conflict("operation_in_progress",
							"同一操作正在被其他执行接管，请稍后重试", map[string]any{"opId": req.OpID})
					}
					if createErr := tx.Create(&record).Error; createErr != nil {
						return AsError(createErr)
					}
					return verifyTurn(tx)
				}
				return Conflict("operation_in_progress",
					"同一操作正在执行或上次未成功，未回放结果", map[string]any{"opId": req.OpID, "status": existing.Status})
			}
			outcome = RunOutcome{Result: []byte(existing.ResultJSON), Replayed: true}
			return nil
		}
		return verifyTurn(tx)
	})
	if err != nil {
		var opErr *Error
		if errors.As(err, &opErr) {
			return RunOutcome{}, opErr
		}
		return RunOutcome{}, AsError(err)
	}
	if outcome.Replayed {
		return outcome, nil
	}
	// 回执已经单独提交；handler 失败、panic 或最终回执更新失败时都不能把它留在 running。
	// 回执清理和最终更新不跟随请求 ctx：客户端断连时回执仍要落定。
	finalized := false
	cleanup := func() {
		_ = s.db.Where("user_id = ? AND op_id = ? AND status = ? AND created_at = ?",
			req.UserID, req.OpID, "running", executionToken).Delete(&model.AgentOpRecord{}).Error
	}
	defer func() {
		if !finalized {
			cleanup()
		}
	}()
	out, runErr := fn(db)
	if runErr != nil {
		if req.OnErrorInTx != nil {
			runErr = req.OnErrorInTx(s.db, runErr)
		}
		var opErr *Error
		if errors.As(runErr, &opErr) {
			return RunOutcome{}, opErr
		}
		return RunOutcome{}, AsError(runErr)
	}
	if err := s.db.Transaction(func(tx *gorm.DB) error {
		update := tx.Model(&model.AgentOpRecord{}).
			Where("user_id = ? AND op_id = ? AND status = ? AND created_at = ?", req.UserID, req.OpID, "running", executionToken).
			Updates(map[string]any{"status": "succeeded", "result_json": string(out), "turn_id": strings.TrimSpace(req.TurnID)})
		if update.Error != nil {
			return AsError(update.Error)
		}
		if update.RowsAffected != 1 {
			return Conflict("operation_superseded", "该操作已被新的执行接管，本次结果没有写入回执", nil)
		}
		if req.AfterCommitInTx != nil {
			if err := req.AfterCommitInTx(tx); err != nil {
				return AsError(err)
			}
		}
		return nil
	}); err != nil {
		var opErr *Error
		if errors.As(err, &opErr) {
			return RunOutcome{}, opErr
		}
		return RunOutcome{}, AsError(err)
	}
	finalized = true
	return RunOutcome{Result: out}, nil
}

// RunDomain 把当前事务绑成 Domain 再执行：业务端口拿不到 *gorm.DB。
func (s *Store) RunDomain(ctx context.Context, req RunRequest, binder DomainBinder, fn func(domain Domain) ([]byte, error)) (RunOutcome, error) {
	return s.runDomainInTx(ctx, req, binder, func(_ *gorm.DB, domain Domain) ([]byte, error) {
		return fn(domain)
	})
}

func (s *Store) runDomainInTx(ctx context.Context, req RunRequest, binder DomainBinder, fn func(tx *gorm.DB, domain Domain) ([]byte, error)) (RunOutcome, error) {
	if binder == nil {
		return RunOutcome{}, newError(CodeInternal, "op_domain_unavailable", "操作域绑定不可用", nil)
	}
	if guard, ok := binder.(TurnGuard); ok {
		req.TurnGuard = guard
	}
	return s.Run(ctx, req, func(tx *gorm.DB) ([]byte, error) {
		domain := binder.BindDomain(tx)
		if domain == nil {
			return nil, newError(CodeInternal, "op_domain_unavailable", "操作域绑定不可用", nil)
		}
		return fn(tx, domain)
	})
}

func isDuplicateKey(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, gorm.ErrDuplicatedKey) {
		return true
	}
	var coder interface{ Code() int }
	if errors.As(err, &coder) {
		switch coder.Code() {
		case 1555, 2067:
			return true
		}
	}
	return strings.Contains(strings.ToUpper(err.Error()), "UNIQUE CONSTRAINT FAILED")
}
