package model

import "time"

// LocalMount stores a user-authorized read-only mount pointing at a local folder
// or mounted NAS directory. Media items are indexed in a separate rebuildable
// SQLite cache so workspace backups stay small and scans never lock the main DB.
type LocalMount struct {
	ID            string     `gorm:"primaryKey;type:text" json:"id"`
	UserID        string     `gorm:"type:text;not null;uniqueIndex:idx_local_mounts_user_root,priority:1" json:"userId"`
	Name          string     `gorm:"type:text;not null" json:"name"`
	RootPath      string     `gorm:"type:text;not null;uniqueIndex:idx_local_mounts_user_root,priority:2" json:"rootPath"`
	CreatedAt     time.Time  `gorm:"not null" json:"createdAt"`
	UpdatedAt     time.Time  `gorm:"not null" json:"updatedAt"`
	LastScannedAt *time.Time `json:"lastScannedAt,omitempty"`
	LastScanError string     `gorm:"type:text;not null;default:''" json:"lastScanError,omitempty"`
	ItemCount     int64      `gorm:"not null;default:0" json:"itemCount"`
}

func (LocalMount) TableName() string { return "local_mounts" }
