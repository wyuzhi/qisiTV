package operations

import (
	"context"
	"encoding/json"
	"reflect"
)

// CallerKind 是一次操作的调用方身份。同一套操作对三种入口都有效：
// 手工 UI（owner/桌面）、内置助手、外部 CLI/MCP。
type CallerKind string

const (
	CallerManual    CallerKind = "manual"
	CallerAssistant CallerKind = "assistant"
	CallerExternal  CallerKind = "external"
)

// ApprovalMode 是调用方执行付费生成（生成单）时的审批档位：
// - ask：每次问我（内置助手默认，或登记为 ask 的外部凭据；需 owner 在界面或 beeftv approve 批准）
// - caller：调用方自己批（外部 Agent 凭据默认；先 propose 拿到生成单，再凭单 submit）
// - auto：自动，不设限额（脚本专用凭据；submit 一步开单并自动批准）
type ApprovalMode string

const (
	ApprovalModeAsk    ApprovalMode = "ask"
	ApprovalModeCaller ApprovalMode = "caller"
	ApprovalModeAuto   ApprovalMode = "auto"
)

// Authorizer 是调用方范围裁决。操作核不知道画布/素材规则，只在回放之前调用它。
type Authorizer interface {
	Allows(op *Op, params json.RawMessage) error
	Visible(op *Op) bool
}

// Caller 是一次调用的能力身份。
type Caller struct {
	Kind         CallerKind
	ReadOnly     bool
	Scope        Authorizer
	ClientID     string
	ClientLabel  string
	ApprovalMode ApprovalMode
}

func ManualCaller(readOnly bool) Caller {
	return Caller{Kind: CallerManual, ReadOnly: readOnly}
}

func AssistantCaller(scope Authorizer, readOnly bool) Caller {
	return Caller{Kind: CallerAssistant, ReadOnly: readOnly, Scope: scope, ApprovalMode: ApprovalModeAsk}
}

func ExternalCaller(readOnly bool) Caller {
	return Caller{Kind: CallerExternal, ReadOnly: readOnly, ApprovalMode: ApprovalModeCaller}
}

func (c Caller) EffectiveApprovalMode() ApprovalMode {
	resolved := c.resolved()
	switch c.ApprovalMode {
	case ApprovalModeAsk, ApprovalModeCaller, ApprovalModeAuto:
		return c.ApprovalMode
	}
	switch resolved.Kind {
	case CallerAssistant:
		return ApprovalModeAsk
	case CallerExternal:
		return ApprovalModeCaller
	default:
		return ApprovalModeCaller
	}
}

func (c Caller) EffectiveClientLabel() string {
	if c.ClientLabel != "" {
		return c.ClientLabel
	}
	if c.ClientID != "" {
		return c.ClientID
	}
	resolved := c.resolved()
	return string(resolved.Kind)
}

func (c Caller) resolved() Caller {
	c.Scope = liveAuthorizer(c.Scope)
	if c.Kind != "" {
		return c
	}
	if c.Scope != nil {
		c.Kind = CallerAssistant
		return c
	}
	c.Kind = CallerManual
	return c
}

func (c Caller) knownKind() bool {
	switch c.Kind {
	case CallerManual, CallerAssistant, CallerExternal:
		return true
	default:
		return false
	}
}

func (c Caller) assistantWithoutScope() bool {
	return c.Kind == CallerAssistant && c.Scope == nil
}

// liveAuthorizer 丢掉「带类型的空指针」：把 *T(nil) 赋给 Authorizer 时接口本身非空，
// List/Execute 会误当成已设置助手范围，owner/CLI/MCP 的能力发现会被收成 7 项。
func liveAuthorizer(scope Authorizer) Authorizer {
	if scope == nil {
		return nil
	}
	value := reflect.ValueOf(scope)
	switch value.Kind() {
	case reflect.Ptr, reflect.Interface, reflect.Map, reflect.Slice, reflect.Func, reflect.Chan:
		if value.IsNil() {
			return nil
		}
	}
	return scope
}

func (c Caller) assistantSchema() bool {
	return c.resolved().Kind == CallerAssistant
}

// Request 是一次操作调用的入参。
type Request struct {
	Context context.Context
	OpID    string
	Op      string
	UserID  string
	Caller  Caller
	// ReadOnly 是 Caller.ReadOnly 的便捷字段；现有调用方只填它时仍然有效。
	ReadOnly bool
	Params   json.RawMessage
	// TurnID 是写入发生时所属的助手回合；只有内置助手宿主会提供，其他入口留空。
	TurnID string
	// TurnCanvasID 是内置助手当前回合绑定的画布 ID（由后端作用域注入，不信任模型入参）。
	TurnCanvasID string
}

func (r Request) resolvedCaller() Caller {
	caller := r.Caller
	if r.ReadOnly {
		caller.ReadOnly = true
	}
	return caller.resolved()
}

// CanvasWriteSummary 是写操作成功后附带给外部调用方的精简画布现状，
// 省去每次写完后为核对最新节点数、连线数或版本再多调一轮 canvas.digest。
type CanvasWriteSummary struct {
	CanvasID     string         `json:"canvasId"`
	Revision     int64          `json:"revision"`
	NodeCount    int            `json:"nodeCount"`
	EdgeCount    int            `json:"edgeCount"`
	CountsByType map[string]int `json:"countsByType,omitempty"`
	StatusCounts map[string]int `json:"statusCounts,omitempty"`
}

// Result 是操作结果信封。Replayed 表示命中了操作 ID 去重、回读了原结果。
// Revision 从写结果里提升到信封，方便手工 UI 做 CAS，不要求调用方再拆 payload。
type Result struct {
	Op            string              `json:"op"`
	OpID          string              `json:"opId,omitempty"`
	Replayed      bool                `json:"replayed"`
	Result        any                 `json:"result"`
	Revision      int64               `json:"revision,omitempty"`
	Caller        CallerKind          `json:"caller,omitempty"`
	CanvasSummary *CanvasWriteSummary `json:"canvasSummary,omitempty"`
}

// Receipt 是给手工 UI / 助手结算用的回执视图。存储层仍写既有 agent_op_records 表，不另起一份。
type Receipt struct {
	OperationID string     `json:"operationId,omitempty"`
	Op          string     `json:"op"`
	Replayed    bool       `json:"replayed"`
	Revision    int64      `json:"revision,omitempty"`
	Caller      CallerKind `json:"caller,omitempty"`
	TurnID      string     `json:"turnId,omitempty"`
	Result      any        `json:"result"`
}

func (r Result) Receipt(turnID string) Receipt {
	return Receipt{
		OperationID: r.OpID,
		Op:          r.Op,
		Replayed:    r.Replayed,
		Revision:    r.Revision,
		Caller:      r.Caller,
		TurnID:      turnID,
		Result:      r.Result,
	}
}

func revisionFromResult(value any) int64 {
	object, ok := value.(map[string]any)
	if !ok {
		return 0
	}
	switch typed := object["revision"].(type) {
	case float64:
		return int64(typed)
	case int64:
		return typed
	case int:
		return int64(typed)
	case json.Number:
		n, err := typed.Int64()
		if err != nil {
			return 0
		}
		return n
	default:
		return 0
	}
}
