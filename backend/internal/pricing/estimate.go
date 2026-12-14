package pricing

import (
	"fmt"
	"math"
	"strconv"
	"strings"
)

// Target is one planned generation in the shape BeefTV will submit it.
type Target struct {
	Model              string // optional normalized model key for model-specific output rules
	Kind               string // image, video or audio
	Size               string // image size as sent; empty uses the catalog default
	Quality            string // image quality as sent; empty or auto uses the catalog default
	OutputFormat       string // image output format (e.g. png, jpeg, svg)
	Layers             bool   // Seedream layer decomposition
	Count              int
	ReferenceImages    int
	ReferenceVideos    int
	Resolution         string
	Seconds            float64 // duration of one media output
	Characters         int     // speech text length
	WeightedCharacters int     // optional weighted speech character count (non-ASCII=2, ASCII=1)
	MultiTrack         bool    // multi-stem separation billed across total separated track duration
}

// Estimate is either a known amount in CNY or the reason it is unknown. Basis
// says how the amount was reached so the user can check it against the bill.
type Estimate struct {
	Amount *float64 `json:"amount"`
	// Approx marks an amount converted from a token price or a character count.
	Approx bool `json:"approx,omitempty"`
	// Label is the compact badge copy next to a submit button; empty when unpriced.
	Label string `json:"label,omitempty"`
	// Variable marks post-settlement usage billing whose unit rate is known.
	Variable bool   `json:"variable,omitempty"`
	Basis    string `json:"basis"`
	// Text is the line shown to the user: the amount with its basis, or the reason.
	Text string `json:"text"`
	// Reserve is charged up front and settled later; it never joins a total.
	Reserve *float64 `json:"reserve,omitempty"`
}

type Summary struct {
	Amount  float64 `json:"amount"`
	Priced  int     `json:"priced"`
	Unknown int     `json:"unknown"`
	Approx  bool    `json:"approx,omitempty"`
	Text    string  `json:"text"`
}

func Unknown(reason string) Estimate {
	return Estimate{Basis: reason, Text: reason}
}

func variableUnknown(label, reason string) Estimate {
	return Estimate{Label: label, Variable: true, Basis: reason, Text: reason}
}

// Quote prices one target from the catalog row only. Anything the row does
// not determine is returned as unknown instead of a guessed number.
func Quote(table *Table, target Target) Estimate {
	if table == nil {
		return Unknown("暂无价格")
	}
	count := max(target.Count, 1)
	if table.Invoice != nil {
		reserve := round(table.Invoice.Reservation * float64(count))
		return reserved(reserve, fmt.Sprintf("先扣 %s，账单核对后按实际结算", total(reserve)))
	}
	if table.Unit == "minute" && table.PerRequest != nil && *table.PerRequest > 0 {
		return quotePerMinute(table, target, count)
	}
	switch target.Kind {
	case "image":
		return quoteImage(table, target, count)
	case "video":
		return quoteVideo(table, target, count)
	case "audio":
		return quoteAudio(table, target, count)
	}
	return Unknown("暂无价格")
}

func Summarize(items []Estimate) Summary {
	var summary Summary
	for _, item := range items {
		if item.Amount == nil {
			summary.Unknown++
			continue
		}
		summary.Priced++
		summary.Amount += *item.Amount
		summary.Approx = summary.Approx || item.Approx
	}
	summary.Amount = round(summary.Amount)
	label := ""
	if summary.Approx {
		label = "约 "
	}
	switch {
	case summary.Priced == 0:
		summary.Text = "预计费用：暂无价格，按所选渠道实际计费"
	case summary.Unknown == 0:
		summary.Text = "预计费用：" + label + total(summary.Amount)
	default:
		summary.Text = fmt.Sprintf("预计费用：已知部分%s%s，另有 %d 项暂无价格", label, total(summary.Amount), summary.Unknown)
	}
	return summary
}

func quoteImage(table *Table, target Target, count int) Estimate {
	if image := table.Image; image != nil {
		seedream := isSeedreamImageTable(image)
		quality := imageQuality(image, target.Quality)
		tierQuality := quality
		if target.Layers {
			tierQuality = "layers"
		}
		tier := imageTier(image, tierQuality, target.Size, target.Quality, seedream)
		freeRefs := 0
		if image.FreeReferenceImages != nil {
			freeRefs = *image.FreeReferenceImages
		} else if seedream {
			freeRefs = 1
		}
		refs := max(target.ReferenceImages-freeRefs, 0)
		refPrice := 0.0
		if image.Reference != nil {
			refPrice = *image.Reference
		}
		if target.Layers {
			if price, ok := image.Output["layers"][tier]; ok {
				basis := fmt.Sprintf("图层拆分按实际拆出的图层数计费，每层 %s", yuan(price))
				if refs > 0 && refPrice > 0 {
					basis += fmt.Sprintf(" + 参考图 %d 张 × %s", refs, yuan(refPrice))
				}
				return variableUnknown("每层 "+yuan(price), basis)
			}
			return Unknown("图层拆分暂无价格")
		}
		price, ok := image.Output[quality][tier]
		if !ok {
			return Unknown(strings.TrimSpace(tier+" "+qualityLabel(quality)) + " 暂无价格")
		}
		outputCount := count
		isNanoBanana3SVG := strings.EqualFold(strings.TrimSpace(target.Model), "nano-banana-3") && strings.EqualFold(strings.TrimSpace(target.OutputFormat), "svg")
		if isNanoBanana3SVG {
			if count > math.MaxInt/2 {
				return Unknown("参数超出范围，暂无价格")
			}
			outputCount = count * 2
		}
		basis := fmt.Sprintf("%s %s/张 × %d 张", strings.TrimSpace(tier+" "+qualityLabel(quality)), yuan(price), outputCount)
		if isNanoBanana3SVG {
			basis += "（分层 SVG 含预览图）"
		}
		if refs > 0 && refPrice > 0 {
			basis += fmt.Sprintf(" + 参考图 %d 张 × %s", refs, yuan(refPrice))
		}
		return known(price*float64(outputCount)+refPrice*float64(refs), false, basis)
	}
	if table.PerRequest != nil && *table.PerRequest > 0 {
		return known(*table.PerRequest*float64(count), false, fmt.Sprintf("%s/张 × %d 张", yuan(*table.PerRequest), count))
	}
	return Unknown("暂无价格")
}

func quoteVideo(table *Table, target Target, count int) Estimate {
	resolution := videoResolution(target.Resolution)
	if resolution == "" {
		return Unknown("分辨率未定，暂无价格")
	}
	if !(target.Seconds > 0) {
		return variableUnknown("按量结算", "时长由模型决定，按实际时长结算")
	}
	seconds := target.Seconds
	if rate, ok := table.PerSecond[resolution]; ok {
		if target.ReferenceVideos > 0 {
			if input, declared := table.VideoInputPerSecond[resolution]; !declared || input > 0 {
				if declared && input > 0 && math.Abs(input-rate) > 1e-9 {
					return variableUnknown("按量结算", fmt.Sprintf("含参考视频，按生成（%s %s/秒）和参考视频（%s/秒）的实际秒数结算", resolution, yuan(rate), yuan(input)))
				}
				return variableUnknown("按量结算", fmt.Sprintf("含参考视频，按生成和参考视频的实际秒数结算（%s %s/秒）", resolution, yuan(rate)))
			}
		}
		if invoice := table.ReferenceInvoice; invoice != nil && (target.ReferenceImages > 0 || target.ReferenceVideos > 0) {
			reserve := round(invoice.ReserveUSD * invoice.USDCNY * 1.5 * float64(count))
			return reserved(reserve, fmt.Sprintf("参考生成先扣 %s，出账后按实际美元账单 × %s × 1.5 结算", total(reserve), number(invoice.USDCNY)))
		}
		paid, refPrice := 0, 0.0
		if table.ReferenceImage != nil && *table.ReferenceImage > 0 {
			paid, refPrice = max(target.ReferenceImages-table.FreeReferenceImages, 0), *table.ReferenceImage
		}
		basis := fmt.Sprintf("%s %s/秒 × %s 秒", resolution, yuan(rate), number(seconds))
		if paid > 0 {
			basis += fmt.Sprintf(" + 参考图 %d 张 × %s", paid, yuan(refPrice))
		}
		return known((rate*seconds+refPrice*float64(paid))*float64(count), false, withCount(basis, count))
	}
	tokens := tokenRate(table, resolution)
	if target.ReferenceVideos > 0 {
		if tokens != nil {
			return variableUnknown("按量结算", fmt.Sprintf("含参考视频，生成与参考视频合并按实际视频 Token 结算（%s %s/百万 Token）；参考视频较短时按最低时长保底，总价不低于无参考视频", resolution, yuan(tokens.Input)))
		}
		return variableUnknown("按量结算", "含参考视频，生成与参考视频合并按实际视频 Token 结算；参考视频较短时按最低时长保底，总价不低于无参考视频")
	}
	if rate := secondRate(table, resolution); rate != nil {
		basis := withCount(fmt.Sprintf("%s %s/秒 × %s 秒", resolution, yuan(rate.Output), number(seconds)), count) + "，按 Token 折算"
		return known(rate.Output*seconds*float64(count), true, basis)
	}
	if tokens != nil {
		return variableUnknown("按量结算", fmt.Sprintf("%s 按实际视频 Token 结算（%s/百万 Token）", resolution, yuan(tokens.Output)))
	}
	return Unknown(resolution + " 暂无价格")
}

func quoteAudio(table *Table, target Target, count int) Estimate {
	if table.Mode == "tokens" && table.InputPerMillion != nil && *table.InputPerMillion > 0 {
		per := *table.InputPerMillion
		if table.Unit == "audio_tokens" {
			return variableUnknown(
				fmt.Sprintf("%s/百万 Token", yuan(per)),
				fmt.Sprintf("按实际音频 Token 结算（%s/百万 Token）", yuan(per)),
			)
		}
		billedChars := target.Characters
		useWeighted := strings.HasPrefix(strings.ToLower(strings.TrimSpace(target.Model)), "minimax-speech") && target.WeightedCharacters > billedChars
		if useWeighted {
			billedChars = target.WeightedCharacters
		}
		if billedChars <= 0 {
			return Unknown("台词为空，暂无价格")
		}
		if useWeighted {
			basis := withCount(fmt.Sprintf("%d 计费字符（中文按 2 字符计）× %s/百万字符", billedChars, yuan(per)), count)
			return known(per/1e6*float64(billedChars)*float64(count), true, basis)
		}
		basis := withCount(fmt.Sprintf("%d 字 × %s/百万字", billedChars, yuan(per)), count)
		return known(per/1e6*float64(billedChars)*float64(count), true, basis)
	}
	if table.PerRequest != nil && *table.PerRequest > 0 {
		return known(*table.PerRequest*float64(count), false, fmt.Sprintf("%s/次 × %d 次", yuan(*table.PerRequest), count))
	}
	return Unknown("暂无价格")
}

func quotePerMinute(table *Table, target Target, count int) Estimate {
	rate := *table.PerRequest
	if !finite(target.Seconds) || target.Seconds < 0 {
		return Unknown("参数超出范围，暂无价格")
	}
	if target.MultiTrack {
		label := fmt.Sprintf("%s/分钟", total(rate))
		if target.Seconds > 0 {
			perTrack := round(rate * (target.Seconds / 60.0))
			if !finite(perTrack) {
				return Unknown("参数超出范围，暂无价格")
			}
			reason := fmt.Sprintf("按实际输出全部分轨总时长结算（%s/分钟；当前素材 %s 秒，每条音轨约 %s）", yuan(rate), number(round(target.Seconds)), total(perTrack))
			return variableUnknown(label, reason)
		}
		return variableUnknown(label, fmt.Sprintf("按实际输出全部分轨总时长结算（%s/分钟）", yuan(rate)))
	}
	if target.Seconds > 0 {
		amount := rate * (target.Seconds / 60.0) * float64(count)
		if !finite(amount) {
			return Unknown("参数超出范围，暂无价格")
		}
		basis := withCount(fmt.Sprintf("%s/分钟 × %s 秒，按实际输出时长结算", yuan(rate), number(round(target.Seconds))), count)
		return known(amount, true, basis)
	}
	label := fmt.Sprintf("%s/分钟", total(rate))
	return variableUnknown(label, fmt.Sprintf("按实际输出时长结算（%s/分钟）", yuan(rate)))
}

func imageQuality(image *ImageTable, quality string) string {
	quality = strings.ToLower(strings.TrimSpace(quality))
	if quality == "" || quality == "auto" || quality == "any" {
		if image.AutoQuality != "" {
			return image.AutoQuality
		}
		quality = image.DefaultQuality
	}
	if image.Output[quality] == nil && len(image.Output) == 1 {
		for only := range image.Output {
			return only
		}
	}
	return quality
}

func isSeedreamImageTable(image *ImageTable) bool {
	if image == nil {
		return false
	}
	if image.TierMode == "seedream" {
		return true
	}
	if image.TierMode != "" {
		return false
	}
	standard := image.Output["standard"]
	if standard == nil || standard["4K"] > 0 || standard["8K"] > 0 {
		return false
	}
	return image.Output["layers"] != nil || image.LowTierMaxPixels > 0 || (strings.EqualFold(image.DefaultSize, "2K") && standard["1K"] > 0 && standard["2K"] > 0)
}

// imageTier mirrors how BeefTV 官方算力 picks the billed tier from the sent size.
func imageTier(image *ImageTable, selectedQuality, size, rawQuality string, seedream bool) string {
	size = strings.ToUpper(strings.TrimSpace(strings.ReplaceAll(size, "×", "x")))
	qualityToken := strings.ToUpper(strings.TrimSpace(rawQuality))
	if size == "" || size == "AUTO" {
		if !seedream && (qualityToken == "1K" || qualityToken == "2K" || qualityToken == "4K" || qualityToken == "8K") {
			return qualityToken
		}
		size = strings.ToUpper(image.DefaultSize)
	}
	width, height, pixels := imagePixels(size)
	if seedream {
		lowTierMaxPixels := image.LowTierMaxPixels
		if lowTierMaxPixels <= 0 {
			lowTierMaxPixels = 2610000
		}
		switch {
		case size == "1K" || size == "1.5K":
			return "1K"
		case size == "2K" || size == "3K" || size == "4K":
			return "2K"
		case pixels && int64(width)*int64(height) <= lowTierMaxPixels:
			return "1K"
		case pixels:
			return "2K"
		}
		return ""
	}
	selectedTiers := image.Output[selectedQuality]
	switch {
	case size == "1K" || size == "2K" || size == "4K" || size == "8K":
		return size
	case strings.Contains(size, ":") && (qualityToken == "1K" || qualityToken == "2K" || qualityToken == "4K" || qualityToken == "8K"):
		return qualityToken
	case pixels && selectedTiers["8K"] > 0:
		// Align pixel-area thresholds with modelcatalog/match.go and web/src/lib/image-resolution-tiers.ts.
		area := int64(width) * int64(height)
		switch {
		case area <= 2_000_000:
			return "1K"
		case area <= 4_300_000:
			return "2K"
		case area <= 16_777_216:
			return "4K"
		case area <= 75_497_472:
			return "8K"
		default:
			return ""
		}
	case pixels && min(width, height) <= 1024:
		return "1K"
	case pixels && min(width, height) <= 2048:
		return "2K"
	case pixels:
		return "4K"
	}
	return ""
}

func imagePixels(size string) (int, int, bool) {
	parts := strings.Split(size, "X")
	if len(parts) != 2 {
		return 0, 0, false
	}
	width, err1 := strconv.Atoi(strings.TrimSpace(parts[0]))
	height, err2 := strconv.Atoi(strings.TrimSpace(parts[1]))
	if err1 != nil || err2 != nil || width <= 0 || height <= 0 {
		return 0, 0, false
	}
	return width, height, true
}

func qualityLabel(quality string) string {
	switch quality {
	case "low":
		return "低质量"
	case "medium":
		return "中质量"
	case "high":
		return "高质量"
	case "xhigh":
		return "超高质量"
	case "max":
		return "最高质量"
	case "standard", "":
		return ""
	}
	return quality
}

func secondRate(table *Table, resolution string) *VideoSecondRate {
	for i := range table.VideoSeconds {
		if table.VideoSeconds[i].Resolution == resolution {
			return &table.VideoSeconds[i]
		}
	}
	return nil
}

func tokenRate(table *Table, resolution string) *VideoTokenRate {
	for i := range table.VideoTokens {
		if table.VideoTokens[i].Resolution == resolution {
			return &table.VideoTokens[i]
		}
	}
	return nil
}

func known(amount float64, approx bool, basis string) Estimate {
	amount = round(amount)
	prefix := "预计 "
	if approx {
		prefix = "约 "
	}
	label := prefix + total(amount)
	return Estimate{Amount: &amount, Approx: approx, Label: label, Basis: basis, Text: fmt.Sprintf("%s（%s）", label, basis)}
}

func reserved(reserve float64, basis string) Estimate {
	return Estimate{Reserve: &reserve, Label: "先扣 " + total(reserve), Basis: basis, Text: basis}
}

func withCount(basis string, count int) string {
	if count <= 1 {
		return basis
	}
	return fmt.Sprintf("每个 %s，共 %d 个", basis, count)
}

func round(value float64) float64 {
	return math.Round(value*10000) / 10000
}

// yuan shows a unit price to four decimals so the basis multiplies out.
func yuan(value float64) string {
	return "¥" + number(math.Round(value*10000)/10000)
}

// total shows a sum to the fen once it reaches one yuan.
func total(value float64) string {
	if value < 1 {
		return yuan(value)
	}
	return "¥" + number(math.Round(value*100)/100)
}

func number(value float64) string {
	return strconv.FormatFloat(value, 'f', -1, 64)
}
