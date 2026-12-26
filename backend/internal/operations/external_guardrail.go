package operations

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"qisitv/backend/internal/model"
)

const (
	externalGuardrailSettingKey  = "external_mcp_generation_guardrail"
	ExternalGuardrailModeAllow   = "allow"
	ExternalGuardrailModePropose = "propose_only"
	maxExternalPerCallCapCNY     = 10000
	maxExternalDailyBudgetCapCNY = 100000
)

// ExternalGenerationGuardrail controls optional non-blocking spend protection for
// external MCP/CLI clients without pausing terminal workflows on desktop popups.
type ExternalGenerationGuardrail struct {
	Mode           string  `json:"mode"`
	MaxPerCallCNY  float64 `json:"maxPerCallCny"`
	DailyBudgetCNY float64 `json:"dailyBudgetCny"`
}

type ExternalGuardrailStatus struct {
	ExternalGenerationGuardrail
	TodaySpentCNY float64 `json:"todaySpentCny"`
}

func defaultExternalGenerationGuardrail() ExternalGenerationGuardrail {
	return ExternalGenerationGuardrail{
		Mode:           ExternalGuardrailModeAllow,
		MaxPerCallCNY:  0,
		DailyBudgetCNY: 0,
	}
}

func roundCNY(v float64) float64 {
	return math.Round(v*10000) / 10000
}

// GetExternalGenerationGuardrail reads the workspace external-agent guardrail
// setting, defaulting to unrestricted ("allow", no caps) when unset.
func GetExternalGenerationGuardrail(db *gorm.DB) ExternalGenerationGuardrail {
	var cfg ExternalGenerationGuardrail
	restricted := ExternalGenerationGuardrail{Mode: ExternalGuardrailModePropose}
	if db == nil {
		return restricted
	}
	var setting model.SystemSetting
	err := db.Select("value_json").First(&setting, "key = ?", externalGuardrailSettingKey).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return defaultExternalGenerationGuardrail()
	}
	if err != nil || json.Unmarshal([]byte(setting.ValueJSON), &cfg) != nil {
		return restricted
	}
	if cfg.Mode != ExternalGuardrailModeAllow && cfg.Mode != ExternalGuardrailModePropose {
		return restricted
	}
	if cfg.MaxPerCallCNY < 0 || cfg.MaxPerCallCNY > maxExternalPerCallCapCNY || cfg.DailyBudgetCNY < 0 || cfg.DailyBudgetCNY > maxExternalDailyBudgetCapCNY {
		return restricted
	}
	return cfg
}

// SetExternalGenerationGuardrail validates and persists workspace external-agent guardrails.
func SetExternalGenerationGuardrail(db *gorm.DB, in ExternalGenerationGuardrail) (ExternalGenerationGuardrail, error) {
	if db == nil {
		return ExternalGenerationGuardrail{}, errors.New("settings unavailable")
	}
	mode := strings.TrimSpace(in.Mode)
	if mode == "" {
		mode = ExternalGuardrailModeAllow
	}
	if mode != ExternalGuardrailModeAllow && mode != ExternalGuardrailModePropose {
		return ExternalGenerationGuardrail{}, InvalidArg("invalid_guardrail_mode", "外部 Agent 护栏模式只能是 allow 或 propose_only")
	}
	if math.IsNaN(in.MaxPerCallCNY) || math.IsInf(in.MaxPerCallCNY, 0) || in.MaxPerCallCNY < 0 || in.MaxPerCallCNY > maxExternalPerCallCapCNY {
		return ExternalGenerationGuardrail{}, InvalidArg("invalid_guardrail_cap", fmt.Sprintf("单次上限必须在 0 到 %d 元之间", maxExternalPerCallCapCNY))
	}
	if math.IsNaN(in.DailyBudgetCNY) || math.IsInf(in.DailyBudgetCNY, 0) || in.DailyBudgetCNY < 0 || in.DailyBudgetCNY > maxExternalDailyBudgetCapCNY {
		return ExternalGenerationGuardrail{}, InvalidArg("invalid_guardrail_cap", fmt.Sprintf("每日上限必须在 0 到 %d 元之间", maxExternalDailyBudgetCapCNY))
	}
	clean := ExternalGenerationGuardrail{
		Mode:           mode,
		MaxPerCallCNY:  roundCNY(in.MaxPerCallCNY),
		DailyBudgetCNY: roundCNY(in.DailyBudgetCNY),
	}
	encoded, err := json.Marshal(clean)
	if err != nil {
		return ExternalGenerationGuardrail{}, err
	}
	err = db.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "key"}},
		DoUpdates: clause.AssignmentColumns([]string{"value_json", "updated_at"}),
	}).Create(&model.SystemSetting{Key: externalGuardrailSettingKey, ValueJSON: string(encoded)}).Error
	if err != nil {
		return ExternalGenerationGuardrail{}, err
	}
	return clean, nil
}

// TodayExternalEstimatedSpendCNY sums estimated CNY recorded on today's succeeded
// external canvas generation receipts (deduplicated by AgentOpRecord primary key).
func TodayExternalEstimatedSpendCNY(db *gorm.DB, userID string, now time.Time) (float64, error) {
	return externalEstimatedSpend(db, userID, now, []string{"succeeded"})
}

func externalEstimatedSpend(db *gorm.DB, userID string, now time.Time, statuses []string) (float64, error) {
	return dailyExternalSpend(db, userID, now, statuses, "")
}

// When reserving a quote we must actually count its running receipt. For
// example an operation started yesterday can finish quoting after midnight.
func dailyExternalSpend(db *gorm.DB, userID string, now time.Time, statuses []string, reservationID string) (float64, error) {
	if db == nil || strings.TrimSpace(userID) == "" {
		return 0, errors.New("无法读取工作区的生成费用记录")
	}
	// SQLite sorts stored timestamp text by wall time. The operation store
	// writes both UTC and offset timestamps. Use a coarse date range only to
	// limit reads (two offsets can differ by 26h), then compare calendar dates
	// in the caller's zone. This also handles DST days and sub-second boundaries.
	year, month, day := now.Date()
	calendar := time.Date(year, month, day, 0, 0, 0, 0, time.UTC)
	from := calendar.AddDate(0, 0, -2).Format(time.DateOnly)
	until := calendar.AddDate(0, 0, 3).Format(time.DateOnly)
	var rows []model.AgentOpRecord
	err := db.Select("op_id", "created_at", "result_json").
		Where("user_id = ? AND caller_kind = ? AND op IN ? AND status IN ? AND created_at >= ? AND created_at < ?",
			userID, string(CallerExternal), []string{"canvas.generation.submit", "canvas.generation.regenerate", "canvas.media.upscale", "canvas.video.smart_erase"}, statuses, from, until).
		Find(&rows).Error
	if err != nil {
		return 0, err
	}
	total := 0.0
	included := reservationID == ""
	for _, row := range rows {
		y, m, d := row.CreatedAt.In(now.Location()).Date()
		if y != year || m != month || d != day {
			continue
		}
		var receipt struct {
			EstimatedCNY *float64 `json:"estimatedCny"`
		}
		if json.Unmarshal([]byte(row.ResultJSON), &receipt) != nil || receipt.EstimatedCNY == nil {
			continue
		}
		if !math.IsNaN(*receipt.EstimatedCNY) && !math.IsInf(*receipt.EstimatedCNY, 0) && *receipt.EstimatedCNY > 0 {
			total += *receipt.EstimatedCNY
			included = included || row.OpID == reservationID
		}
	}
	if !included {
		return 0, PreconditionFailed("external_budget_date_changed", "询价期间本机日期发生变化，未提交任务。请确认日期后重新询价", nil)
	}
	return roundCNY(total), nil
}

// hasFixedEstimate reports whether every target has a known, non-variable, non-reserve
// fixed price so budget caps can be enforced fail-closed.
func hasFixedEstimate(est GenerationEstimate) (amount float64, variable bool, ok bool) {
	if len(est.Items) == 0 || est.Summary.Unknown > 0 || est.Summary.Priced != len(est.Items) {
		for _, item := range est.Items {
			if item.Variable || item.Reserve != nil {
				variable = true
			}
		}
		return 0, variable, false
	}
	for _, item := range est.Items {
		if item.Amount == nil || item.Variable || item.Reserve != nil {
			return 0, item.Variable || item.Reserve != nil, false
		}
	}
	return roundCNY(est.Summary.Amount), false, true
}

// CheckExternalGenerationGuardrail validates external MCP/CLI paid generation against
// the workspace guardrail before task admission. Returns the estimated CNY when pricing
// was evaluated so callers can persist it on the receipt.
func CheckExternalGenerationGuardrail(
	db *gorm.DB,
	domain Domain,
	userID string,
	nodes map[string]map[string]any,
	targets []GenerationTarget,
	now time.Time,
) (*float64, error) {
	cfg := GetExternalGenerationGuardrail(db)
	if cfg.Mode == ExternalGuardrailModePropose {
		return nil, PermissionDenied(
			"external_generation_propose_only",
			"当前工作区已限制外部 Agent 直接发起付费生成，请改用 canvas.generation.propose 提交草稿并由用户运行 qisitv approve 批准，或在「qisiTV MCP」页调整护栏设置",
		)
	}
	estimate := EstimateGenerationCost(domain, estimateGenerationTargets(nodes, targets))
	amount, isVariable, fixedOK := hasFixedEstimate(estimate)
	if cfg.MaxPerCallCNY <= 0 && cfg.DailyBudgetCNY <= 0 {
		// Still record fixed estimate when uncapped so "今日外部已预估消耗" and mid-day cap activation stay accurate.
		if fixedOK {
			return &amount, nil
		}
		return nil, nil
	}
	if !fixedOK {
		return nil, PreconditionFailed(
			"external_budget_price_unknown",
			"当前启用了外部 Agent 付费额度上限，但所选模型暂无固定报价，已阻止直接提交；请在「qisiTV MCP」页调整上限或改用已定价模型",
			map[string]any{
				"unknownCount":   estimate.Summary.Unknown,
				"variable":       isVariable,
				"maxPerCallCny":  cfg.MaxPerCallCNY,
				"dailyBudgetCny": cfg.DailyBudgetCNY,
			},
		)
	}
	if cfg.MaxPerCallCNY > 0 && amount > cfg.MaxPerCallCNY {
		return nil, PreconditionFailed(
			"external_per_call_budget_exceeded",
			fmt.Sprintf("本次外部生成预估 ¥%.2f，超过单次上限 ¥%.2f；请拆分批次或在「qisiTV MCP」页调高单次上限", amount, cfg.MaxPerCallCNY),
			map[string]any{
				"estimatedCny":  amount,
				"maxPerCallCny": cfg.MaxPerCallCNY,
			},
		)
	}
	if cfg.DailyBudgetCNY > 0 {
		spent, err := externalEstimatedSpend(db, userID, now, []string{"running", "succeeded"})
		if err != nil {
			return nil, err
		}
		if roundCNY(spent+amount) > cfg.DailyBudgetCNY {
			return nil, PreconditionFailed(
				"external_daily_budget_exceeded",
				fmt.Sprintf("今日外部生成已预估消耗 ¥%.2f，加上本次 ¥%.2f 将超过每日上限 ¥%.2f；请在「qisiTV MCP」页调高每日上限", spent, amount, cfg.DailyBudgetCNY),
				map[string]any{
					"estimatedCny":   amount,
					"todaySpentCny":  spent,
					"dailyBudgetCny": cfg.DailyBudgetCNY,
				},
			)
		}
	}
	return &amount, nil
}

// ReserveExternalQuotedPaidGuardrail validates an external media task's quote and,
// when a daily cap is configured, reserves it against the durable operation receipt.
func ReserveExternalQuotedPaidGuardrail(
	db *gorm.DB,
	userID, operationID string,
	caller Caller,
	quotedCNY float64,
	now time.Time,
) (*float64, error) {
	if caller.EffectiveApprovalMode() == ApprovalModeAsk {
		return nil, PermissionDenied(
			"generation_approval_required",
			"当前凭据设为「每次问我」，禁止外部 Agent 直接发起付费超分或智能擦除；可先用 estimateOnly: true 免费询价，或在「qisiTV MCP」页调整连接审批策略",
		)
	}
	cfg := GetExternalGenerationGuardrail(db)
	if cfg.Mode == ExternalGuardrailModePropose {
		return nil, PermissionDenied(
			"external_generation_propose_only",
			"当前工作区已限制外部 Agent 直接发起付费生成或云端媒体处理；可先用 estimateOnly: true 免费询价，或在「qisiTV MCP」页调整护栏设置",
		)
	}
	amount := roundCNY(quotedCNY)
	hasQuote := !math.IsNaN(amount) && !math.IsInf(amount, 0) && amount > 0
	if cfg.MaxPerCallCNY <= 0 && cfg.DailyBudgetCNY <= 0 {
		if hasQuote {
			return &amount, nil
		}
		return nil, nil
	}
	if !hasQuote {
		return nil, PreconditionFailed(
			"external_budget_price_unknown",
			"当前启用了外部 Agent 付费额度上限，但当前媒体处理暂未获取到有效报价，已阻止直接提交；请在「qisiTV MCP」页调整上限或稍后重试",
			map[string]any{
				"maxPerCallCny":  cfg.MaxPerCallCNY,
				"dailyBudgetCny": cfg.DailyBudgetCNY,
			},
		)
	}
	if cfg.MaxPerCallCNY > 0 && amount > cfg.MaxPerCallCNY {
		return nil, PreconditionFailed(
			"external_per_call_budget_exceeded",
			fmt.Sprintf("本次外部媒体处理预估 ¥%.2f，超过单次上限 ¥%.2f；请在「qisiTV MCP」页调高单次上限", amount, cfg.MaxPerCallCNY),
			map[string]any{
				"estimatedCny":  amount,
				"maxPerCallCny": cfg.MaxPerCallCNY,
			},
		)
	}
	if cfg.DailyBudgetCNY > 0 {
		err := db.Transaction(func(tx *gorm.DB) error {
			// Claim the write lock and store the estimate before counting. In-tx
			// canvas generation and other media workers then see this reservation
			// until the operation store replaces or releases the running receipt.
			receipt, err := json.Marshal(map[string]float64{"estimatedCny": amount})
			if err != nil {
				return err
			}
			row := tx.Model(&model.AgentOpRecord{}).
				Where("user_id = ? AND op_id = ? AND caller_kind = ? AND status = ?", userID, operationID, string(CallerExternal), "running").
				Update("result_json", string(receipt))
			if row.Error != nil {
				return row.Error
			}
			if row.RowsAffected != 1 {
				return Conflict("operation_superseded", "未能确认本次操作的费用回执，请先读取任务状态", nil)
			}
			total, err := dailyExternalSpend(tx, userID, now, []string{"running", "succeeded"}, operationID)
			if err != nil || total <= cfg.DailyBudgetCNY {
				return err
			}
			prior := roundCNY(total - amount)
			return PreconditionFailed(
				"external_daily_budget_exceeded",
				fmt.Sprintf("今日外部生成与媒体处理已预估占用 ¥%.2f，加上本次 ¥%.2f 将超过每日上限 ¥%.2f", prior, amount, cfg.DailyBudgetCNY),
				map[string]any{"estimatedCny": amount, "todaySpentCny": prior, "dailyBudgetCny": cfg.DailyBudgetCNY},
			)
		})
		if err != nil {
			return nil, err
		}
	}
	return &amount, nil
}

// CheckExternalBusinessPaidGuardrail enforces the same external paid-generation guardrail
// on raw Business Catalog paid routes (e.g. POST /tasks, /tasks/:id/retry,
// /creation-runs/:id/execute, /timeline/transcriptions) that do not pass through
// canvas.generation.submit pricing.
func CheckExternalBusinessPaidGuardrail(db *gorm.DB) error {
	cfg := GetExternalGenerationGuardrail(db)
	if cfg.Mode == ExternalGuardrailModePropose {
		return PermissionDenied(
			"external_generation_propose_only",
			"当前工作区已限制外部 Agent 直接发起付费生成，请改用 canvas.generation.propose 提交草稿并由用户通过 qisitv approve 批准，或在「qisiTV MCP」页调整护栏设置",
		)
	}
	if cfg.MaxPerCallCNY > 0 || cfg.DailyBudgetCNY > 0 {
		return PreconditionFailed(
			"external_budget_price_unknown",
			"当前启用了外部 Agent 付费额度上限，底层任务接口无法预先校验固定报价，已阻止直接提交；请改用 canvas.generation.propose / canvas.generation.submit 或在「qisiTV MCP」页调整护栏",
			map[string]any{
				"maxPerCallCny":  cfg.MaxPerCallCNY,
				"dailyBudgetCny": cfg.DailyBudgetCNY,
			},
		)
	}
	return nil
}
