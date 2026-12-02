package transcription

import (
	"context"
	"io"
	"os"
	"strings"
)

const BaseURLEnv = "CANVAS_WHISPER_BASE_URL"

const LocalWhisperUnconfiguredMessage = "未配置语音转写服务：请在字幕设置中选择可用的云端转写模型，或参考使用文档配置本地 Whisper 服务"

func LocalWhisperConfigured() bool {
	return strings.TrimSpace(os.Getenv(BaseURLEnv)) != ""
}

type Segment struct {
	StartMs int64  `json:"startMs"`
	EndMs   int64  `json:"endMs"`
	Text    string `json:"text"`
}

type TranscriptWord struct {
	Word    string `json:"word"`
	StartMs int64  `json:"startMs"`
	EndMs   int64  `json:"endMs"`
}

type Transcript struct {
	Segments                []Segment
	Words                   []TranscriptWord
	WordTimestampsAvailable bool
	Language                string
}

type Result struct {
	Segments                []Segment        `json:"segments"`
	Words                   []TranscriptWord `json:"words,omitempty"`
	WordTimestampsAvailable bool             `json:"wordTimestampsAvailable,omitempty"`
	SRT                     string           `json:"srt"`
	Language                string           `json:"language"`
}

type Media struct {
	MimeType string
}

// MediaOpener opens an authorized transcribable resource. Ownership stays in the adapter.
type MediaOpener interface {
	Open(ctx context.Context, resourceID string) (Media, io.ReadCloser, error)
}

// Progress reports transcribe stages. A nil Progress is ignored.
type Progress func(stage string, percent int) error
