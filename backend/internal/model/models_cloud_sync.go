package model

import "time"

// CloudSyncCanvasState tracks per-canvas cloud sync watermarks and the last
// synced payload snapshot used as the 3-way merge base on conflict.
type CloudSyncCanvasState struct {
	CanvasID               string     `json:"canvasId" gorm:"primaryKey;size:80"`
	UserID                 string     `json:"userId" gorm:"size:36;index:idx_cloud_sync_canvas_states_user"`
	TeamID                 string     `json:"teamId,omitempty" gorm:"size:32;not null;default:''"`
	SyncEnabled            bool       `json:"syncEnabled" gorm:"not null;default:false"`
	LastSyncedCloudRev    int64      `json:"lastSyncedCloudRev" gorm:"not null;default:0"`
	LastSyncedLocalRev    int64      `json:"lastSyncedLocalRev" gorm:"not null;default:0"`
	LastSyncedContentHash  string     `json:"lastSyncedContentHash" gorm:"size:64;not null;default:''"`
	LastSyncedPayloadJSON  string     `json:"-" gorm:"type:text;not null;default:''"`
	LastSyncedDrawingsJSON string     `json:"-" gorm:"type:text;not null;default:''"`
	LastSyncedAt           *time.Time `json:"lastSyncedAt,omitempty"`
	LastError             string     `json:"lastError,omitempty" gorm:"type:text;not null;default:''"`
	UpdatedAt             time.Time  `json:"updatedAt"`
}

func (CloudSyncCanvasState) TableName() string { return "cloud_sync_canvas_states" }

// CloudSyncBlobCache caches content SHA-256 hashes for local resources keyed by
// file size and modification timestamp to avoid re-hashing unchanged files.
type CloudSyncBlobCache struct {
	ResourceID        string    `json:"resourceId" gorm:"primaryKey;size:36"`
	ObjectKey         string    `json:"objectKey" gorm:"size:255;not null;default:''"`
	SHA256            string    `json:"sha256" gorm:"size:64;not null;default:'';index:idx_cloud_sync_blob_caches_sha256"`
	SizeBytes         int64     `json:"sizeBytes" gorm:"not null;default:0"`
	FileMtimeUnixNano int64     `json:"fileMtimeUnixNano" gorm:"not null;default:0"`
	UpdatedAt         time.Time `json:"updatedAt"`
}

func (CloudSyncBlobCache) TableName() string { return "cloud_sync_blob_caches" }
