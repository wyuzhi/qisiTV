package handler

import (
	"context"
	"mime/multipart"
	"net/http"
	"time"

	"gorm.io/gorm"
	"infinite-canvas/backend/internal/agentops"
	"infinite-canvas/backend/internal/appearance"
	"infinite-canvas/backend/internal/assistantruntime"
	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/cloudsync"
	"infinite-canvas/backend/internal/conversation"
	"infinite-canvas/backend/internal/diagnostics"
	"infinite-canvas/backend/internal/eagle"
	"infinite-canvas/backend/internal/localapp"
	"infinite-canvas/backend/internal/localmount"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/modelcatalog"
	localtask "infinite-canvas/backend/internal/task"
	"infinite-canvas/backend/internal/storagecleanup"
	"infinite-canvas/backend/internal/textreplay"
	"infinite-canvas/backend/internal/websearch"
	"infinite-canvas/backend/internal/workspace"
	"infinite-canvas/backend/internal/workspacesettings"

	"github.com/gin-gonic/gin"
)

// RequestCoordinator is the narrow runtime boundary required by request
// throttling. Keeping it separate from app.Service prevents handlers from
// depending on process-global mutable state and makes multiple runtimes safe.
type RequestCoordinator interface {
	AllowRequest(context.Context, string, int, time.Duration) (bool, error)
	RequestRetryAfter(context.Context, string, time.Duration) time.Duration
}

type ProviderConfig interface {
	ReadLocalModelConfig() ([]byte, error)
	SaveLocalModelConfig([]byte) error
}

type VersionedProviderConfig interface {
	ProviderConfig
	LoadEffectiveModelConfig() (workspace.EffectiveModelConfig, workspace.ConfigHealth, error)
	SaveLocalModelConfigRevision([]byte, int64) (int64, error)
}

type RecoverableProviderConfig interface {
	RecoverCorruptLocalModelConfig() ([]string, error)
}

type RuntimeDependencies struct {
	RequestCoordinator RequestCoordinator
	ProviderConfig     ProviderConfig
	ModelCapability    localapp.ModelCapabilityPort
	Assets             localapp.AssetPort
	Tasks              localapp.TaskPort
	Generation         localapp.GenerationPort
	Conversations      *conversation.Service
	// TextReplay is the archive owned by the runtime; legacy callers use its app facade.
	TextReplay  textreplay.API
	BeefTV            *beeftv.Service
	CloudSync         *cloudsync.Service
	StorageCleanup    *storagecleanup.Service
	WebSearch         *websearch.Service
	WorkspaceSettings *workspacesettings.Service
	Eagle             *eagle.Client
	LocalMounts *localmount.Service
	Diagnostics *diagnostics.Service
	Appearance  *appearance.Service
	// AssistantHost is the per-runtime supervisor for the built-in agent-host child.
	// Separate runtimes must not share this value.
	AssistantHost *assistantruntime.Host
	// ReadDB is an optional SQLite WAL read-only pool used for high-frequency
	// read-only endpoints (such as multi-window active summaries).
	ReadDB *gorm.DB
	// DesktopTrust verifies both the launch token and the separate Wails UI bootstrap credential.
	// 桌面形态用它代替开发引导开关签发 UI 会话；服务端形态为 nil。
	DesktopTrust func(*http.Request) bool
	// OnAgentOpsRegistry receives the registered ops registry so bootstrap can
	// attach the mounted BusinessGateway after all API routes are registered.
	OnAgentOpsRegistry func(*agentops.Registry)
}

type serviceRuntimeAdapter struct {
	allowRequest                func(context.Context, string, int, time.Duration) (bool, error)
	requestRetryAfter           func(context.Context, string, time.Duration) time.Duration
	readModelConfig             func() ([]byte, error)
	saveModelConfig             func([]byte) error
	resources                   func(string, int) ([]model.Resource, error)
	uploadLocalResource         func(string, *multipart.FileHeader, string, int, int, int64, ...string) (*model.Resource, error)
	tasksWithOptions            func(string, localtask.ListOptions) ([]localtask.Summary, error)
	createTask                  func(string, localtask.CreateRequest) (*model.Task, error)
	createTimelineRender        func(string, localtask.TimelineRenderCreateRequest) (*model.Task, error)
	createTimelineTranscription func(string, localtask.TimelineTranscriptionCreateRequest) (*model.Task, error)
	createDepthCapture          func(string, localtask.DepthCaptureCreateRequest) (*model.Task, error)
	recoverTask                 func(context.Context, string, string) (*model.Task, error)
}

type serviceRuntimeSource interface {
	RequestCoordinator
	ProviderConfig
	localapp.AssetPort
	localapp.TaskPort
	CreateLocalTask(string, localtask.CreateRequest) (*model.Task, error)
}

func newServiceRuntimeAdapter(value serviceRuntimeSource) serviceRuntimeAdapter {
	return serviceRuntimeAdapter{
		allowRequest: value.AllowRequest, requestRetryAfter: value.RequestRetryAfter,
		readModelConfig: value.ReadLocalModelConfig, saveModelConfig: value.SaveLocalModelConfig,
		resources: value.Resources, uploadLocalResource: value.UploadLocalResource,
		tasksWithOptions: value.TasksWithOptions, createTask: value.CreateLocalTask,
		createTimelineRender: value.CreateTimelineRenderTask, createTimelineTranscription: value.CreateTimelineTranscriptionTask,
		createDepthCapture: value.CreateDepthCaptureTask, recoverTask: value.RecoverTask,
	}
}

func (a serviceRuntimeAdapter) AllowRequest(ctx context.Context, key string, limit int, window time.Duration) (bool, error) {
	return a.allowRequest(ctx, key, limit, window)
}

func (a serviceRuntimeAdapter) RequestRetryAfter(ctx context.Context, key string, window time.Duration) time.Duration {
	return a.requestRetryAfter(ctx, key, window)
}

func (a serviceRuntimeAdapter) ReadLocalModelConfig() ([]byte, error) {
	return a.readModelConfig()
}

func (a serviceRuntimeAdapter) SaveLocalModelConfig(value []byte) error {
	return a.saveModelConfig(value)
}

func (a serviceRuntimeAdapter) Resources(userID string, limit int) ([]model.Resource, error) {
	return a.resources(userID, limit)
}

func (a serviceRuntimeAdapter) UploadLocalResource(userID string, header *multipart.FileHeader, kind string, width, height int, durationMs int64, identity ...string) (*model.Resource, error) {
	return a.uploadLocalResource(userID, header, kind, width, height, durationMs, identity...)
}

func (a serviceRuntimeAdapter) TasksWithOptions(userID string, options localtask.ListOptions) ([]localtask.Summary, error) {
	return a.tasksWithOptions(userID, options)
}

func (a serviceRuntimeAdapter) CreateTask(userID string, request localtask.CreateRequest) (*model.Task, error) {
	return a.createTask(userID, request)
}

func (a serviceRuntimeAdapter) CreateTimelineRenderTask(userID string, request localtask.TimelineRenderCreateRequest) (*model.Task, error) {
	return a.createTimelineRender(userID, request)
}

func (a serviceRuntimeAdapter) CreateTimelineTranscriptionTask(userID string, request localtask.TimelineTranscriptionCreateRequest) (*model.Task, error) {
	return a.createTimelineTranscription(userID, request)
}

func (a serviceRuntimeAdapter) CreateDepthCaptureTask(userID string, request localtask.DepthCaptureCreateRequest) (*model.Task, error) {
	return a.createDepthCapture(userID, request)
}

func (a serviceRuntimeAdapter) RecoverTask(ctx context.Context, userID, id string) (*model.Task, error) {
	return a.recoverTask(ctx, userID, id)
}

func requestAssetPort(c *gin.Context, fallback localapp.AssetPort) localapp.AssetPort {
	if dependencies, ok := runtimeDependencies(c); ok && dependencies.Assets != nil {
		return dependencies.Assets
	}
	return fallback
}

func requestTaskPort(c *gin.Context, fallback serviceRuntimeSource) localapp.TaskPort {
	if dependencies, ok := runtimeDependencies(c); ok && dependencies.Tasks != nil {
		return dependencies.Tasks
	}
	return newServiceRuntimeAdapter(fallback)
}

func requestGenerationPort(c *gin.Context, fallback serviceRuntimeSource) localapp.GenerationPort {
	if dependencies, ok := runtimeDependencies(c); ok && dependencies.Generation != nil {
		return dependencies.Generation
	}
	return newServiceRuntimeAdapter(fallback)
}

// modelConfigFallback supplies the unversioned model-config read and write
// when a request has no injected provider port.
type modelConfigFallback interface {
	ReadLocalModelConfig() ([]byte, error)
	SaveLocalModelConfig([]byte) error
}

func requestProviderConfig(c *gin.Context, fallback modelConfigFallback) ProviderConfig {
	if dependencies, ok := runtimeDependencies(c); ok && dependencies.ProviderConfig != nil {
		return dependencies.ProviderConfig
	}
	if service, ok := fallback.(serviceRuntimeSource); ok {
		return newServiceRuntimeAdapter(service)
	}
	return modelConfigMethods{read: fallback.ReadLocalModelConfig, save: fallback.SaveLocalModelConfig}
}

type modelConfigMethods struct {
	read func() ([]byte, error)
	save func([]byte) error
}

func (m modelConfigMethods) ReadLocalModelConfig() ([]byte, error) { return m.read() }
func (m modelConfigMethods) SaveLocalModelConfig(value []byte) error {
	return m.save(value)
}

func requestModelCapability(c *gin.Context, fallback any) localapp.ModelCapabilityPort {
	if dependencies, ok := runtimeDependencies(c); ok && dependencies.ModelCapability != nil {
		return dependencies.ModelCapability
	}
	if center, ok := fallback.(pluginCenter); ok && center.PluginDomain() != nil {
		return modelcatalog.NewCapabilityNormalizer(center.PluginDomain().LookupWorkflow)
	}
	return modelcatalog.NewCapabilityNormalizer(nil)
}

func requestTextReplay(c *gin.Context, fallback textReplayAPI) textReplayAPI {
	if dependencies, ok := runtimeDependencies(c); ok && dependencies.TextReplay != nil {
		return dependencies.TextReplay
	}
	return fallback
}

const runtimeDependenciesKey = "canvas.runtime-dependencies"

func RuntimeDependenciesMiddleware(dependencies RuntimeDependencies) gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Set(runtimeDependenciesKey, dependencies)
		c.Next()
	}
}

func runtimeDependencies(c *gin.Context) (RuntimeDependencies, bool) {
	value, ok := c.Get(runtimeDependenciesKey)
	if !ok {
		return RuntimeDependencies{}, false
	}
	dependencies, ok := value.(RuntimeDependencies)
	return dependencies, ok
}
