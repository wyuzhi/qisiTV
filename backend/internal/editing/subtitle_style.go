package editing

import (
	"fmt"
	"math"
	"strings"
)

// SubtitleStyleOptions selects a curated timeline subtitle preset, vertical position, and scale.
type SubtitleStyleOptions struct {
	Preset   string `json:"preset,omitempty"`
	Position string `json:"position,omitempty"`
	Scale    string `json:"scale,omitempty"`
}

// ResolvedSubtitleStyle holds concrete safe style values derived from SubtitleStyleOptions.
type ResolvedSubtitleStyle struct {
	Preset       string
	Position     string
	Scale        string
	FontScale    float64
	FillR        float64
	FillG        float64
	FillB        float64
	StrokeR      float64
	StrokeG      float64
	StrokeB      float64
	StrokeA      float64
	StrokeFactor float64
	BoxAlpha     float64
	ShadowAlpha  float64
	// PositionMode: 0=bottom, 1=center, 2=top
	PositionMode int
	// ASS fields for libass force_style
	ASSPrimaryColour string
	ASSOutlineColour string
	ASSBackColour    string
	ASSBorderStyle   int
	ASSShadow        float64
	ASSAlignment     int
}

func normalizeSubtitleStyleOptions(opts *SubtitleStyleOptions) *SubtitleStyleOptions {
	if opts == nil {
		return nil
	}
	r := ResolveSubtitleStyle(opts)
	return &SubtitleStyleOptions{
		Preset:   r.Preset,
		Position: r.Position,
		Scale:    r.Scale,
	}
}

// ResolveSubtitleStyle normalizes optional subtitle style settings into safe defaults.
func ResolveSubtitleStyle(opts *SubtitleStyleOptions) ResolvedSubtitleStyle {
	preset := "classic-white"
	position := "bottom"
	scale := "md"
	if opts != nil {
		switch strings.TrimSpace(opts.Preset) {
		case "classic-white", "cinema-yellow", "dark-box", "warm-orange", "minimal-shadow":
			preset = strings.TrimSpace(opts.Preset)
		}
		switch strings.TrimSpace(opts.Position) {
		case "bottom", "center", "top":
			position = strings.TrimSpace(opts.Position)
		}
		switch strings.TrimSpace(opts.Scale) {
		case "sm", "md", "lg":
			scale = strings.TrimSpace(opts.Scale)
		}
	}

	fontScale := 1.0
	switch scale {
	case "sm":
		fontScale = 0.84
	case "lg":
		fontScale = 1.2
	}

	posMode := 0
	assAlign := 2
	switch position {
	case "center":
		posMode = 1
		assAlign = 5
	case "top":
		posMode = 2
		assAlign = 8
	}

	resolved := ResolvedSubtitleStyle{
		Preset:           preset,
		Position:         position,
		Scale:            scale,
		FontScale:        fontScale,
		FillR:            1.0,
		FillG:            1.0,
		FillB:            1.0,
		StrokeR:          0.0,
		StrokeG:          0.0,
		StrokeB:          0.0,
		StrokeA:          1.0,
		StrokeFactor:     1.0,
		PositionMode:     posMode,
		ASSPrimaryColour: "&H00FFFFFF",
		ASSOutlineColour: "&H00000000",
		ASSBackColour:    "&H00000000",
		ASSBorderStyle:   1,
		ASSShadow:        0,
		ASSAlignment:     assAlign,
	}

	switch preset {
	case "classic-white":
		resolved.StrokeFactor = 1.45
		resolved.ShadowAlpha = 0.65
		resolved.ASSBackColour = "&H58000000"
		resolved.ASSShadow = 1.8
	case "cinema-yellow":
		// #FFD84D -> BGR: 4D D8 FF
		resolved.FillR, resolved.FillG, resolved.FillB = 1.0, 216.0/255.0, 77.0/255.0
		resolved.StrokeR, resolved.StrokeG, resolved.StrokeB = 20.0/255.0, 20.0/255.0, 20.0/255.0
		resolved.StrokeFactor = 1.15
		resolved.ASSPrimaryColour = "&H004DD8FF"
		resolved.ASSOutlineColour = "&H00141414"
	case "dark-box":
		resolved.StrokeA = 0
		resolved.StrokeFactor = 0
		resolved.BoxAlpha = 0.72
		resolved.ASSPrimaryColour = "&H00FFFFFF"
		resolved.ASSOutlineColour = "&H48000000"
		resolved.ASSBackColour = "&H48000000"
		resolved.ASSBorderStyle = 3
	case "warm-orange":
		// #C2410C -> BGR: 0C 41 C2
		resolved.StrokeR, resolved.StrokeG, resolved.StrokeB = 194.0/255.0, 65.0/255.0, 12.0/255.0
		resolved.StrokeFactor = 1.35
		resolved.ASSPrimaryColour = "&H00FFFFFF"
		resolved.ASSOutlineColour = "&H000C41C2"
	case "minimal-shadow":
		resolved.StrokeA = 0.45
		resolved.StrokeFactor = 0.55
		resolved.ShadowAlpha = 0.75
		resolved.ASSPrimaryColour = "&H00FFFFFF"
		resolved.ASSOutlineColour = "&H8C000000"
		resolved.ASSBackColour = "&H40000000"
		resolved.ASSShadow = 2.0
	}
	return resolved
}

func (s ResolvedSubtitleStyle) CacheKey() string {
	return fmt.Sprintf("%s|%s|%s", s.Preset, s.Position, s.Scale)
}

func buildLibassForceStyle(width, height int, style *SubtitleStyleOptions) string {
	resolved := ResolveSubtitleStyle(style)
	textSize := math.Min(float64(height)/24, float64(width)/18) * resolved.FontScale
	fontSize := max(1, int(math.Round(textSize*4/3)))
	marginX := max(1, int(math.Round(float64(width)*0.08)))
	marginY := max(1, int(math.Round(float64(height)*0.07)))
	outline := 0.0
	if resolved.StrokeFactor > 0 {
		outline = max(1, (textSize/24)*resolved.StrokeFactor)
	} else if resolved.ASSBorderStyle == 3 {
		outline = max(4, textSize*0.24)
	}
	return fmt.Sprintf(
		"PlayResX=%d,PlayResY=%d,FontSize=%d,MarginL=%d,MarginR=%d,MarginV=%d,PrimaryColour=%s,OutlineColour=%s,BackColour=%s,BorderStyle=%d,Outline=%.2f,Shadow=%.1f,Alignment=%d,WrapStyle=1",
		width,
		height,
		fontSize,
		marginX,
		marginX,
		marginY,
		resolved.ASSPrimaryColour,
		resolved.ASSOutlineColour,
		resolved.ASSBackColour,
		resolved.ASSBorderStyle,
		outline,
		resolved.ASSShadow,
		resolved.ASSAlignment,
	)
}
