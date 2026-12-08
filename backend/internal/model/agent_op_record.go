package model

import "time"

// AgentOpRecord 持久化已执行的操作，用于操作 ID 去重：
// 同一 opId 且同一 payload 回读原结果；同一 opId 不同 payload 视为冲突。
//
// TurnID 是写入发生时所属的助手回合。它和业务写入在同一个事务里提交，
// 因此回合的「已落地改动」可以不依赖浏览器流，从回执重建。
type AgentOpRecord struct {
	UserID      string    `json:"userId" gorm:"primaryKey;size:36;index:idx_agent_op_records_user_op_hash_created,priority:1"`
	OpID        string    `json:"opId" gorm:"primaryKey;size:80"`
	Op          string    `json:"op" gorm:"size:80;index:idx_agent_op_records_user_op_hash_created,priority:2"`
	PayloadHash string    `json:"payloadHash" gorm:"size:64;index:idx_agent_op_records_user_op_hash_created,priority:3"`
	Status      string    `json:"status" gorm:"size:24"`
	ResultJSON  string    `json:"resultJson" gorm:"type:text"`
	TurnID      string    `json:"turnId,omitempty" gorm:"size:64;index"`
	CallerKind  string    `json:"callerKind,omitempty" gorm:"size:24"`
	ClientID    string    `json:"clientId,omitempty" gorm:"size:80"`
	ClientLabel string    `json:"clientLabel,omitempty" gorm:"size:120"`
	CreatedAt   time.Time `json:"createdAt" gorm:"index:idx_agent_op_records_user_op_hash_created,priority:4"`
	UpdatedAt   time.Time `json:"updatedAt"`
}
