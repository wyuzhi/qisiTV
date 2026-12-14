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
	SettingsSection string   `json:"settingsSection,omitempty"`
	OpenPromptPanel *bool    `json:"openPromptPanel,omitempty"`
	OpenToolbar     *bool    `json:"openToolbar,omitempty"`
	IssuedAt        string   `json:"issuedAt"`
}

// CanvasAgentActivity 描述内置助手或外部 Agent 在画布上刚执行的一步动作，
// 经画布 SSE 实时推送给桌面界面，用于画布镜头自动跟随、节点脉冲高亮与状态提示。
type CanvasAgentActivity struct {
	ID              string   `json:"id"`
	CanvasID        string   `json:"canvasId"`
	Op              string   `json:"op"`
	Phase           string   `json:"phase"`
	CallerKind      string   `json:"callerKind"`
	ClientLabel     string   `json:"clientLabel"`
	TurnID          string   `json:"turnId,omitempty"`
	Revision        int64    `json:"revision,omitempty"`
	Summary         string   `json:"summary"`
	FocusNodeIDs    []string `json:"focusNodeIds,omitempty"`
	CreatedNodeIDs  []string `json:"createdNodeIds,omitempty"`
	UpdatedNodeIDs  []string `json:"updatedNodeIds,omitempty"`
	DeletedNodeIDs  []string `json:"deletedNodeIds,omitempty"`
	CreatedEdgeIDs  []string `json:"createdEdgeIds,omitempty"`
	TimelineUpdated bool     `json:"timelineUpdated,omitempty"`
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

// CanvasStreamSubscription 封装单条画布 SSE 订阅所需的命令、实时活动、版本通知与替换退出信号。
type CanvasStreamSubscription struct {
	Commands   <-chan CanvasUICommand
	Activities <-chan CanvasAgentActivity
	Revisions  <-chan struct{}
	Superseded <-chan struct{}
	LatestRev  func() int64
	Cancel     func()
}

type canvasStreamSub struct {
	key         canvasUIKey
	clientKey   canvasClientKey
	cmdCh       chan CanvasUICommand
	activityCh  chan CanvasAgentActivity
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
		activityCh: make(chan CanvasAgentActivity, 24),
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
		Activities: sub.activityCh,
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

// PublishActivity 向当前打开该画布的桌面界面推送助手实时工作状态（绝不阻塞）。
func (b *CanvasUIBridge) PublishActivity(userID, canvasID string, activity CanvasAgentActivity) int {
	if b == nil {
		return 0
	}
	trimmedCanvas := strings.TrimSpace(canvasID)
	if trimmedCanvas == "" {
		return 0
	}
	if strings.TrimSpace(activity.ID) == "" {
		activity.ID = newCanvasUICommandID()
	}
	if strings.TrimSpace(activity.CanvasID) == "" {
		activity.CanvasID = trimmedCanvas
	}
	if strings.TrimSpace(activity.IssuedAt) == "" {
		activity.IssuedAt = time.Now().UTC().Format(time.RFC3339)
	}
	key := canvasUIKey{userID: strings.TrimSpace(userID), canvasID: trimmedCanvas}
	b.mu.RLock()
	set := b.subs[key]
	targets := make([]*canvasStreamSub, 0, len(set))
	for sub := range set {
		targets = append(targets, sub)
	}
	b.mu.RUnlock()

	for _, sub := range targets {
		select {
		case sub.activityCh <- activity:
		default:
			select {
			case <-sub.activityCh:
			default:
			}
			select {
			case sub.activityCh <- activity:
			default:
			}
		}
	}
	return len(targets)
}

func agentActivityClientLabel(caller Caller) string {
	if caller.Kind == CallerAssistant {
		return "创作助手"
	}
	label := strings.TrimSpace(caller.ClientLabel)
	if label != "" && !strings.EqualFold(label, string(CallerAssistant)) && !strings.EqualFold(label, string(CallerExternal)) && !strings.EqualFold(label, "assistant-host") {
		return label
	}
	if id := strings.TrimSpace(caller.ClientID); id != "" {
		return id
	}
	return "外部 Agent"
}

func dedupeNonEmptyStrings(lists ...[]string) []string {
	out := make([]string, 0)
	seen := map[string]bool{}
	for _, list := range lists {
		for _, raw := range list {
			id := strings.TrimSpace(raw)
			if id == "" || seen[id] {
				continue
			}
			seen[id] = true
			out = append(out, id)
		}
	}
	return out
}

func friendlyActivityWriteSummary(opName, rawSummary string) string {
	trimmed := strings.TrimSpace(rawSummary)
	if trimmed != "" && !strings.HasPrefix(trimmed, "更新画布 (") {
		return trimmed
	}
	switch opName {
	case "canvas.nodes.create":
		return "新建画布节点"
	case "canvas.node.update":
		return "修改节点内容"
	case "canvas.node.configure", "canvas.nodes.configure":
		return "配置节点生成参数"
	case "canvas.edge.create":
		return "连接画布节点"
	case "canvas.edge.delete":
		return "移除节点连线"
	case "canvas.node.move":
		return "调整节点位置"
	case "canvas.node.delete":
		return "删除画布节点"
	case "canvas.script.prepare", "canvas.script.rows.append", "canvas.script.row.update", "canvas.script.row.remove":
		return "更新分镜脚本"
	case "canvas.timeline.update", "canvas.timeline.deliver":
		return "编排画布时间线"
	case "canvas.video.extract_frames":
		return "提取视频关键帧"
	case "canvas.video.separate_audio":
		return "分离视频音频"
	case "canvas.video.add_label":
		return "添加视频合规标识"
	case "canvas.video.split_shots":
		return "自动拆解视频分镜"
	case "canvas.image.split_grid":
		return "拆分宫格图片"
	case "canvas.media.upscale":
		return "发起画质超分"
	case "canvas.video.smart_erase":
		return "发起视频智能擦除"
	default:
		return "更新画布内容"
	}
}

func buildWriteAgentActivity(opName, canvasID, turnID string, caller Caller, write *ExternalCanvasWrite, params json.RawMessage, revision int64) (CanvasAgentActivity, bool) {
	if caller.Kind != CallerAssistant && caller.Kind != CallerExternal {
		return CanvasAgentActivity{}, false
	}
	if strings.TrimSpace(canvasID) == "" || opName == "canvas.external.write.undo" || opName == "canvas.task.bind" {
		return CanvasAgentActivity{}, false
	}
	activity := CanvasAgentActivity{
		ID:          newCanvasUICommandID(),
		CanvasID:    strings.TrimSpace(canvasID),
		Op:          opName,
		Phase:       "write",
		CallerKind:  string(caller.Kind),
		ClientLabel: agentActivityClientLabel(caller),
		TurnID:      strings.TrimSpace(turnID),
		Revision:    revision,
		IssuedAt:    time.Now().UTC().Format(time.RFC3339),
	}
	if write != nil {
		activity.Revision = write.RevisionAfter
		activity.CreatedNodeIDs = append([]string(nil), write.CreatedNodeIDs...)
		activity.UpdatedNodeIDs = append([]string(nil), write.UpdatedNodeIDs...)
		activity.DeletedNodeIDs = append([]string(nil), write.DeletedNodeIDs...)
		activity.CreatedEdgeIDs = append([]string(nil), write.CreatedEdgeIDs...)
		activity.TimelineUpdated = write.TimelineUpdated
		activity.FocusNodeIDs = dedupeNonEmptyStrings(write.CreatedNodeIDs, write.UpdatedNodeIDs)
		activity.Summary = friendlyActivityWriteSummary(opName, write.Summary)
	} else {
		activity.Summary = friendlyActivityWriteSummary(opName, "")
	}
	if len(activity.FocusNodeIDs) == 0 && len(activity.DeletedNodeIDs) == 0 && len(params) > 0 {
		var target struct {
			NodeID     string   `json:"nodeId"`
			NodeIDs    []string `json:"nodeIds"`
			FromNodeID string   `json:"fromNodeId"`
			ToNodeID   string   `json:"toNodeId"`
		}
		if json.Unmarshal(params, &target) == nil {
			activity.FocusNodeIDs = dedupeNonEmptyStrings([]string{target.NodeID, target.FromNodeID, target.ToNodeID}, target.NodeIDs)
		}
	}
	return activity, true
}

func buildReadAgentActivity(opName, turnID string, caller Caller, params json.RawMessage) (CanvasAgentActivity, bool) {
	if caller.Kind != CallerAssistant && caller.Kind != CallerExternal {
		return CanvasAgentActivity{}, false
	}
	phase := "inspect"
	var summary string
	switch opName {
	case "canvas.nodes.get":
		summary = "查看节点详情"
	case "canvas.generation.propose":
		phase = "propose"
		summary = "准备生成方案与报价"
	case "media.overview", "media.inspect":
		summary = "查看媒体画面"
	case "media.check", "media.review":
		summary = "检查画面与声音"
	case "media.analyze_facts":
		summary = "提取视频结构化视听事实"
	case "media.transcribe":
		summary = "转写音视频内容"
	default:
		return CanvasAgentActivity{}, false
	}
	var target struct {
		CanvasID string   `json:"canvasId"`
		NodeID   string   `json:"nodeId"`
		NodeIDs  []string `json:"nodeIds"`
	}
	if json.Unmarshal(params, &target) != nil {
		return CanvasAgentActivity{}, false
	}
	canvasID := strings.TrimSpace(target.CanvasID)
	focusIDs := dedupeNonEmptyStrings([]string{target.NodeID}, target.NodeIDs)
	if canvasID == "" || len(focusIDs) == 0 {
		return CanvasAgentActivity{}, false
	}
	return CanvasAgentActivity{
		ID:           newCanvasUICommandID(),
		CanvasID:     canvasID,
		Op:           opName,
		Phase:        phase,
		CallerKind:   string(caller.Kind),
		ClientLabel:  agentActivityClientLabel(caller),
		TurnID:       strings.TrimSpace(turnID),
		Summary:      summary,
		FocusNodeIDs: focusIDs,
		IssuedAt:     time.Now().UTC().Format(time.RFC3339),
	}, true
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
	"mask_edit":      true,
	"crop":           true,
	"annotation":     true,
	"angle":          true,
	"lighting":       true,
	"emotion":        true,
	"image_resize":   true,
	"text_editor":    true,
	"script_editor":  true,
	"director":       true,
	"drawing":        true,
	"history":        true,
	"style_picker":   true,
	"node_search":    true,
	"assistant":      true,
	"workflows":      true,
	"cloud_sync":     true,
}

var nodeBoundCanvasUIPanels = map[string]bool{
	"preview":        true,
	"info":           true,
	"subtitle":       true,
	"subtitle_erase": true,
	"frames":         true,
	"mask_edit":      true,
	"crop":           true,
	"annotation":     true,
	"angle":          true,
	"lighting":       true,
	"emotion":        true,
	"image_resize":   true,
	"text_editor":    true,
	"script_editor":  true,
	"director":       true,
	"drawing":        true,
}

var panelRequiredNodeType = map[string]string{
	"subtitle":       "video",
	"subtitle_erase": "video",
	"frames":         "video",
	"mask_edit":      "image",
	"crop":           "image",
	"annotation":     "image",
	"angle":          "image",
	"lighting":       "image",
	"emotion":        "image",
	"image_resize":   "image",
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
			`"action":{"type":"string","enum":["focus_node","fit_view","select_nodes","set_zoom","open_timeline","seek_timeline","close_timeline","open_panel","close_panel","open_settings"],"description":"界面控制动作"},` +
			`"nodeId":{"type":"string","description":"目标节点 ID（focus_node / open_timeline / 节点面板可用）"},` +
			`"nodeIds":{"type":"array","items":{"type":"string"},"description":"多节点 ID 列表（focus_node 聚焦多节点或 select_nodes 选中节点，空数组清空选中）"},` +
			`"scope":{"type":"string","enum":["all","selection"],"description":"fit_view 适配范围：all 全画布（默认）或 selection 仅选中节点"},` +
			`"scale":{"type":"number","minimum":0.15,"maximum":3,"description":"set_zoom 目标缩放比例（0.15–3.0）"},` +
			`"timeMs":{"type":"integer","minimum":0,"description":"open_timeline / seek_timeline 目标时间点（毫秒）"},` +
			`"play":{"type":"boolean","description":"open_timeline / seek_timeline 跳转后是否开始（true）或暂停（false）预览播放"},` +
			`"panel":{"type":"string","enum":["preview","info","subtitle","subtitle_erase","frames","mask_edit","crop","annotation","angle","lighting","emotion","image_resize","text_editor","script_editor","director","drawing","history","style_picker","node_search","assistant","workflows","cloud_sync","all"],"description":"open_panel / close_panel 目标面板（cloud_sync 打开画布云同步弹窗；all 仅用于 close_panel）"},` +
			`"settingsSection":{"type":"string","enum":["general","storage","channels","prompts","diagnostics","account","models","mcp","plugins"],"description":"open_settings 要打开的设置分区（默认 storage）"},` +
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
		SettingsSection string   `json:"settingsSection,omitempty"`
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

	case "open_settings":
		section := strings.ToLower(strings.TrimSpace(args.SettingsSection))
		if section == "" {
			section = "storage"
		}
		switch section {
		case "general", "storage", "channels", "prompts", "diagnostics", "account", "models", "mcp", "plugins":
		default:
			return nil, InvalidArg("invalid_params", "不支持打开的设置分区: "+section)
		}
		cmd.SettingsSection = section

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
