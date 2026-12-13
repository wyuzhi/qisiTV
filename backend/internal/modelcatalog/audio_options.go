package modelcatalog

import (
	"strings"

	"infinite-canvas/backend/internal/model"
)

// AudioGenerationOptions describes choices exposed by the current speech path.
// Recommended voices are examples, not a closed validation list for custom IDs.
type AudioGenerationOptions struct {
	DefaultVoice          string             `json:"defaultVoice"`
	DefaultFormat         string             `json:"defaultFormat"`
	AllowCustomVoice      bool               `json:"allowCustomVoice"`
	Speed                 AudioSpeedOptions  `json:"speed"`
	Voices                []AudioVoiceOption `json:"voices"`
	InstructionsSupported bool               `json:"instructionsSupported"`
	Guidance              string             `json:"guidance"`
	Source                string             `json:"source"`
}

type AudioSpeedOptions struct {
	Min     float64 `json:"min"`
	Max     float64 `json:"max"`
	Default float64 `json:"default"`
}

type AudioVoiceOption struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Gender      string `json:"gender"`
	Language    string `json:"language"`
	Description string `json:"description"`
}

func audioGenerationOptions(cm *model.ChannelModel) *AudioGenerationOptions {
	_, name := SplitModelKey(cm.ModelKey)
	if cm.Capability != "audio" || cm.Protocol != model.ChannelInterfaceOpenAIAudio || !strings.HasPrefix(strings.ToLower(name), "minimax-speech-") {
		return nil
	}
	return &AudioGenerationOptions{
		DefaultVoice: "male-qn-qingse", DefaultFormat: "mp3", AllowCustomVoice: true,
		Speed: AudioSpeedOptions{Min: 0.5, Max: 2, Default: 1},
		Voices: []AudioVoiceOption{
			{ID: "male-qn-qingse", Name: "青涩青年", Gender: "male", Language: "zh-CN", Description: "青年男声"},
			{ID: "male-qn-jingying", Name: "精英青年", Gender: "male", Language: "zh-CN", Description: "成熟、专业男声"},
			{ID: "presenter_male", Name: "男主持人", Gender: "male", Language: "zh-CN", Description: "适合平静旁白与解说"},
			{ID: "female-tianmei", Name: "甜美女性", Gender: "female", Language: "zh-CN", Description: "适合柔和、亲切的内容"},
			{ID: "female-chengshu", Name: "成熟女性", Gender: "female", Language: "zh-CN", Description: "成年女声"},
			{ID: "female-shaonv", Name: "少女", Gender: "female", Language: "zh-CN", Description: "清亮活泼少女音"},
		},
		InstructionsSupported: false,
		Guidance:              "audioVoice 使用目录声明的真实 ID，或用户提供的有效自定义音色 ID；不要根据自然语言风格编造 ID。MiniMax speech 支持 audioEmotion（情绪）、audioSpeed（语速）、audioPitch（声调）与 audioVolume（音量），不支持 audioInstructions 自由朗读指令。prompt 只放要读出的台词，不要混入朗读要求；中文字符按 2 字符计费。",
		Source:                "https://github.com/MiniMax-AI/skills/blob/main/skills/frontend-dev/references/minimax-voice-catalog.md",
	}
}
