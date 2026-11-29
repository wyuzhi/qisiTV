package operations

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"math"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// CanvasUICommand 描述后端向正在打开该画布的前端界面推送的一条轻量界面控制指令（仅内存瞬态事件，不改画布文档）。
type CanvasUICommand struct {
	ID              string   `json:"id"`
	CanvasID        string   `json:"canvasId"`
	Action          string   `json:"action"`
	NodeID          string   `json:"nodeId,omitempty"`
	NodeIDs         []string `json:"nodeIds,omitempty"`
	Scope           string   `json:"scope,omitempty"`
	Scale           *float64 `json:"scale,omitempty"`
	TimeMs          *int64   `json:"timeMs,omitempty"`
	Play            *bool    `json:"play,omitempty"`
	Panel           string   `json:"panel,omitempty"`
	OpenPromptPanel *bool    `json:"openPromptPanel,omitempty"`
	OpenToolbar     *bool    `json:"openToolbar,omitempty"`
	IssuedAt        string   `json:"issuedAt"`
}

type canvasUIKey struct {
	userID   string
	canvasID string
}

type canvasClientKey struct {
	userID   string
	clientID string
}

const maxCanvasStreamClientIDLen = 128

// CanvasStreamSubscription 封装单条画布 SSE 订阅所需的命令、版本通知与替换退出信号。
type CanvasStreamSubscription struct {
	Commands   <-chan CanvasUICommand
	Revisions  <-chan struct{}
	Superseded <-chan struct{}
	LatestRev  func() int64
	Cancel     func()
}

type canvasStreamSub struct {
	key         canvasUIKey
	clientKey   canvasClientKey
	cmdCh       chan CanvasUICommand
	revNotify   chan struct{}
	maxRevision atomic.Int64
	superseded  chan struct{}
	supersede   sync.Once
}

func (s *canvasStreamSub) markSuperseded() {
	s.supersede.Do(func() {
		close(s.superseded)
	})
}

func (s *canvasStreamSub) publishRevision(revision int64) {
	if revision <= 0 {
		return
	}
	for {
		cur := s.maxRevision.Load()
		if revision <= cur {
			return
		}
		if s.maxRevision.CompareAndSwap(cur, revision) {
			break
		}
	}
	select {
	case s.revNotify <- struct{}{}:
	default:
	}
}

// CanvasUIBridge 维护按 (userID, canvasID) 隔离的内存 SSE 订阅表，将 canvas.ui.control 指令与
// 画布版本变更实时送达桌面画布界面，并支持按窗口 clientID 替换旧流防止泄漏占满连接池。
type CanvasUIBridge struct {
	mu       sync.RWMutex
	subs     map[canvasUIKey]map[*canvasStreamSub]struct{}
	byClient map[canvasClientKey]*canvasStreamSub
}

func NewCanvasUIBridge() *CanvasUIBridge {
	return &CanvasUIBridge{
		subs:     map[canvasUIKey]map[*canvasStreamSub]struct{}{},
		byClient: map[canvasClientKey]*canvasStreamSub{},
	}
}

// SubscribeStream 注册一条画布 SSE 流；若提供了非空 clientID，会立即关闭该客户端此前未释放的旧流。
func (b *CanvasUIBridge) SubscribeStream(userID, canvasID, clientID string) CanvasStreamSubscription {
	if b == nil {
		return CanvasStreamSubscription{
			LatestRev: func() int64 { return 0 },
			Cancel:    func() {},
		}
	}
	trimmedUser := strings.TrimSpace(userID)
	trimmedCanvas := strings.TrimSpace(canvasID)
	trimmedClient := strings.TrimSpace(clientID)
	if len(trimmedClient) > maxCanvasStreamClientIDLen {
		trimmedClient = ""
	}
	key := canvasUIKey{userID: trimmedUser, canvasID: trimmedCanvas}
	var clientKey canvasClientKey
	if trimmedClient != "" {
		clientKey = canvasClientKey{userID: trimmedUser, clientID: trimmedClient}
	}
	sub := &canvasStreamSub{
		key:        key,
		clientKey:  clientKey,
		cmdCh:      make(chan CanvasUICommand, 16),
		revNotify:  make(chan struct{}, 1),
		superseded: make(chan struct{}),
	}

	b.mu.Lock()
	var prev *canvasStreamSub
	if trimmedClient != "" {
		if existing := b.byClient[clientKey]; existing != nil {
			prev = existing
			b.removeLocked(existing)
		}
		b.byClient[clientKey] = sub
	}
	if b.subs[key] == nil {
		b.subs[key] = map[*canvasStreamSub]struct{}{}
	}
	b.subs[key][sub] = struct{}{}
	b.mu.Unlock()

	if prev != nil {
		prev.markSuperseded()
	}

	var once sync.Once
	cancel := func() {
		once.Do(func() {
			b.mu.Lock()
			b.removeLocked(sub)
			if trimmedClient != "" && b.byClient[clientKey] == sub {
				delete(b.byClient, clientKey)
			}
			b.mu.Unlock()
		})
	}
	return CanvasStreamSubscription{
		Commands:   sub.cmdCh,
		Revisions:  sub.revNotify,
		Superseded: sub.superseded,
		LatestRev:  sub.maxRevision.Load,
		Cancel:     cancel,
	}
}

func (b *CanvasUIBridge) removeLocked(sub *canvasStreamSub) {
	if set := b.subs[sub.key]; set != nil {
		delete(set, sub)
		if len(set) == 0 {
			delete(b.subs, sub.key)
		}
	}
}

// Publish 向当前打开该画布的全部桌面界面推送一条指令，返回当前活跃订阅窗口数（绝不阻塞）。
func (b *CanvasUIBridge) Publish(userID, canvasID string, cmd CanvasUICommand) int {
	if b == nil {
		return 0
	}
	key := canvasUIKey{userID: strings.TrimSpace(userID), canvasID: strings.TrimSpace(canvasID)}
	b.mu.RLock()
	set := b.subs[key]
	targets := make([]*canvasStreamSub, 0, len(set))
	for sub := range set {
		targets = append(targets, sub)
	}
	b.mu.RUnlock()

	for _, sub := range targets {
		select {
		case sub.cmdCh <- cmd:
		default:
			// 丢弃最旧一条积压指令，确保慢消费者不会阻塞后端调用。
			select {
			case <-sub.cmdCh:
			default:
			}
			select {
			case sub.cmdCh <- cmd:
			default:
			}
		}
	}
	return len(targets)
}

// PublishRevision 在画布文档成功提交后即时唤醒正在订阅该画布的 SSE 流（绝不阻塞）。
func (b *CanvasUIBridge) PublishRevision(userID, canvasID string, revision int64) int {
	if b == nil || revision <= 0 {
		return 0
	}
	key := canvasUIKey{userID: strings.TrimSpace(userID), canvasID: strings.TrimSpace(canvasID)}
	b.mu.RLock()
	set := b.subs[key]
	targets := make([]*canvasStreamSub, 0, len(set))
	for sub := range set {
		targets = append(targets, sub)
	}
	b.mu.RUnlock()

	for _, sub := range targets {
		sub.publishRevision(revision)
	}
	return len(targets)
}

func newCanvasUICommandID() string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return "ui-" + hex.EncodeToString(b[:])
}

var validCanvasUIPanels = map[string]bool{
	"preview":        true,
	"info":           true,
	"subtitle":       true,
	"subtitle_erase": true,
	"frames":         true,
	"text_editor":    true,
	"script_editor":  true,
	"director":       true,
	"drawing":        true,
	"history":        true,
	"style_picker":   true,
	"node_search":    true,
	"assistant":      true,
	"workflows":      true,
}

var nodeBoundCanvasUIPanels = map[string]bool{
	"preview":        true,
	"info":           true,
	"subtitle":       true,
	"subtitle_erase": true,
	"frames":         true,
	"text_editor":    true,
	"script_editor":  true,
	"director":       true,
	"drawing":        true,
}

var panelRequiredNodeType = map[string]string{
	"subtitle":       "video",
	"subtitle_erase": "video",
	"frames":         "video",
	"text_editor":    "text",
	"script_editor":  "script",
	"drawing":        "drawing",
}

func registerCanvasUIControlOp(r *Registry) {
	r.Register(Op{
		AssistantCanvas: true,
		ReadOnly:        true,
		ID:              "canvas.ui.control",
		Category:        "canvas",
		Summary:         "控制当前打开的画布界面视图：聚焦/选中节点、缩放适配画布、打开或跳转时间线播放头、打开节点预览与编辑面板（仅操控界面视角，不修改画布数据）",
		Scope:           ScopeCanvas,
		Params: json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{` +
			`"canvasId":{"type":"string"},` +
			`"action":{"type":"string","enum":["focus_node","fit_view","select_nodes","set_zoom","open_timeline","seek_timeline","close_timeline","open_panel","close_panel"],"description":"界面控制动作"},` +
			`"nodeId":{"type":"string","description":"目标节点 ID（focus_node / open_timeline / 节点面板可用）"},` +
			`"nodeIds":{"type":"array","items":{"type":"string"},"description":"多节点 ID 列表（focus_node 聚焦多节点或 select_nodes 选中节点，空数组清空选中）"},` +
			`"scope":{"type":"string","enum":["all","selection"],"description":"fit_view 适配范围：all 全画布（默认）或 selection 仅选中节点"},` +
			`"scale":{"type":"number","minimum":0.15,"maximum":3,"description":"set_zoom 目标缩放比例（0.15–3.0）"},` +
			`"timeMs":{"type":"integer","minimum":0,"description":"open_timeline / seek_timeline 目标时间点（毫秒）"},` +
			`"play":{"type":"boolean","description":"open_timeline / seek_timeline 跳转后是否开始（true）或暂停（false）预览播放"},` +
			`"panel":{"type":"string","enum":["preview","info","subtitle","subtitle_erase","frames","text_editor","script_editor","director","drawing","history","style_picker","node_search","assistant","workflows","all"],"description":"open_panel / close_panel 目标面板（all 仅用于 close_panel）"},` +
			`"openPromptPanel":{"type":"boolean","description":"focus_node 时是否打开节点提示词面板（默认按前端默认行为）"},` +
			`"openToolbar":{"type":"boolean","description":"focus_node 时是否显示节点悬浮工具条"}` +
			`},"required":["canvasId","action"]}`),
		Handler: opCanvasUIControl,
	})
}

func opCanvasUIControl(ctx *Context, raw json.RawMessage) (any, error) {
	var args struct {
		CanvasID        string   `json:"canvasId"`
		Action          string   `json:"action"`
		NodeID          string   `json:"nodeId,omitempty"`
		NodeIDs         []string `json:"nodeIds,omitempty"`
		Scope           string   `json:"scope,omitempty"`
		Scale           *float64 `json:"scale,omitempty"`
		TimeMs          *int64   `json:"timeMs,omitempty"`
		Play            *bool    `json:"play,omitempty"`
		Panel           string   `json:"panel,omitempty"`
		OpenPromptPanel *bool    `json:"openPromptPanel,omitempty"`
		OpenToolbar     *bool    `json:"openToolbar,omitempty"`
	}
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	args.CanvasID = strings.TrimSpace(args.CanvasID)
	args.Action = strings.TrimSpace(args.Action)
	args.NodeID = strings.TrimSpace(args.NodeID)
	args.Scope = strings.TrimSpace(args.Scope)
	args.Panel = strings.TrimSpace(args.Panel)
	if args.CanvasID == "" || args.Action == "" {
		return nil, InvalidArg("invalid_params", "canvasId 和 action 必填")
	}

	rawDoc, err := ctx.Domain.UserCanvasProject(ctx.UserID, args.CanvasID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(rawDoc, &doc); err != nil {
		return nil, newError(CodeInternal, "invalid_canvas", "画布内容无法解析", nil)
	}
	knownNodeTypes := map[string]string{}
	for _, item := range canvasNodes(doc) {
		if node, ok := item.(map[string]any); ok {
			if id := strings.TrimSpace(digestString(node, "id")); id != "" {
				knownNodeTypes[id] = strings.ToLower(strings.TrimSpace(digestString(node, "type")))
			}
		}
	}
	validateNodeID := func(id string) error {
		if _, ok := knownNodeTypes[id]; !ok {
			return NotFound("node_not_found", "画布上不存在节点: "+id)
		}
		return nil
	}
	cleanNodeIDs := make([]string, 0, len(args.NodeIDs))
	seen := map[string]bool{}
	for _, rawID := range args.NodeIDs {
		id := strings.TrimSpace(rawID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		cleanNodeIDs = append(cleanNodeIDs, id)
	}

	cmd := CanvasUICommand{
		ID:       newCanvasUICommandID(),
		CanvasID: args.CanvasID,
		Action:   args.Action,
		IssuedAt: time.Now().UTC().Format(time.RFC3339),
	}

	switch args.Action {
	case "focus_node":
		if args.NodeID != "" {
			if err := validateNodeID(args.NodeID); err != nil {
				return nil, err
			}
			cmd.NodeID = args.NodeID
		} else if len(cleanNodeIDs) > 0 {
			for _, id := range cleanNodeIDs {
				if err := validateNodeID(id); err != nil {
					return nil, err
				}
			}
			cmd.NodeIDs = cleanNodeIDs
		} else {
			return nil, InvalidArg("invalid_params", "focus_node 必须提供 nodeId 或非空 nodeIds")
		}
		cmd.OpenPromptPanel = args.OpenPromptPanel
		cmd.OpenToolbar = args.OpenToolbar

	case "fit_view":
		scope := args.Scope
		if scope == "" {
			scope = "all"
		}
		if scope != "all" && scope != "selection" {
			return nil, InvalidArg("invalid_params", "fit_view 的 scope 仅支持 all 或 selection")
		}
		cmd.Scope = scope

	case "select_nodes":
		for _, id := range cleanNodeIDs {
			if err := validateNodeID(id); err != nil {
				return nil, err
			}
		}
		cmd.NodeIDs = cleanNodeIDs

	case "set_zoom":
		if args.Scale == nil || math.IsNaN(*args.Scale) || math.IsInf(*args.Scale, 0) || *args.Scale < 0.15 || *args.Scale > 3.0 {
			return nil, InvalidArg("invalid_params", "set_zoom 的 scale 必须在 0.15 到 3.0 之间")
		}
		v := *args.Scale
		cmd.Scale = &v

	case "open_timeline":
		if args.NodeID != "" {
			if err := validateNodeID(args.NodeID); err != nil {
				return nil, err
			}
			cmd.NodeID = args.NodeID
		}
		if args.TimeMs != nil {
			if *args.TimeMs < 0 {
				return nil, InvalidArg("invalid_params", "timeMs 不能为负数")
			}
			v := *args.TimeMs
			cmd.TimeMs = &v
		}
		cmd.Play = args.Play

	case "seek_timeline":
		if args.TimeMs == nil || *args.TimeMs < 0 {
			return nil, InvalidArg("invalid_params", "seek_timeline 必须提供非负 timeMs")
		}
		v := *args.TimeMs
		cmd.TimeMs = &v
		cmd.Play = args.Play

	case "close_timeline":
		// 无需额外参数

	case "open_panel":
		if !validCanvasUIPanels[args.Panel] {
			return nil, InvalidArg("invalid_params", "不支持打开的面板名称: "+args.Panel)
		}
		cmd.Panel = args.Panel
		if nodeBoundCanvasUIPanels[args.Panel] {
			if args.NodeID == "" {
				return nil, InvalidArg("invalid_params", "打开面板 "+args.Panel+" 必须提供 nodeId")
			}
			if err := validateNodeID(args.NodeID); err != nil {
				return nil, err
			}
			if wantType := panelRequiredNodeType[args.Panel]; wantType != "" && knownNodeTypes[args.NodeID] != wantType {
				return nil, InvalidArg("invalid_node_type", "面板 "+args.Panel+" 仅支持 "+wantType+" 节点，当前节点类型为 "+knownNodeTypes[args.NodeID])
			}
			cmd.NodeID = args.NodeID
		}

	case "close_panel":
		panel := args.Panel
		if panel == "" {
			panel = "all"
		}
		if panel != "all" && !validCanvasUIPanels[panel] {
			return nil, InvalidArg("invalid_params", "不支持关闭的面板名称: "+panel)
		}
		cmd.Panel = panel

	default:
		return nil, InvalidArg("invalid_params", "不支持的界面控制动作: "+args.Action)
	}

	activeClients := 0
	if ctx.CanvasUIBridge != nil {
		activeClients = ctx.CanvasUIBridge.Publish(ctx.UserID, args.CanvasID, cmd)
	}
	note := "指令已推送到当前画布的活动 SSE 连接（由前端可见标签页执行，不修改画布数据）"
	if activeClients == 0 {
		note = "当前没有桌面界面窗口打开该画布，界面指令未能推送"
	}
	return map[string]any{
		"canvasId":      args.CanvasID,
		"published":     activeClients > 0,
		"activeClients": activeClients,
		"command":       cmd,
		"note":          note,
	}, nil
}
