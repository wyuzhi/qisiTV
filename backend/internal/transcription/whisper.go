package transcription

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"mime/multipart"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const maxTranscriptWords = 4000

type whisperWord struct {
	Word  string  `json:"word"`
	Start float64 `json:"start"`
	End   float64 `json:"end"`
}

type whisperSegment struct {
	Start float64       `json:"start"`
	End   float64       `json:"end"`
	Text  string        `json:"text"`
	Words []whisperWord `json:"words,omitempty"`
}

type whisperVerboseJSON struct {
	Segments []whisperSegment `json:"segments"`
	Words    []whisperWord    `json:"words,omitempty"`
	Language string           `json:"language"`
}

type Client struct {
	BaseURL        string
	HTTP           *http.Client
	Model          string
	APIKey         string
	WordTimestamps bool
}

var defaultLocalWhisperClient = &http.Client{
	Timeout:   20 * time.Minute,
	Transport: newLocalWhisperTransport(),
}

// newLocalWhisperTransport enforces proxy-free direct connections and dial-time
// IP pinning to loopback/RFC1918/ULA addresses so LAN audio never leaks through
// HTTP_PROXY or resolves to public / cloud-metadata / link-local hosts.
func newLocalWhisperTransport() *http.Transport {
	dialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	return &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			if !localWhisperPrivateUpstreamsAllowed() {
				return nil, fmt.Errorf("当前部署已禁止访问本机或局域网转写服务")
			}
			host, port, err := net.SplitHostPort(address)
			if err != nil {
				return nil, err
			}
			var ips []net.IP
			if literal := net.ParseIP(host); literal != nil {
				ips = []net.IP{literal}
			} else {
				resolved, lookupErr := net.DefaultResolver.LookupIP(ctx, "ip", host)
				if lookupErr != nil {
					return nil, lookupErr
				}
				ips = resolved
			}
			if len(ips) == 0 {
				return nil, fmt.Errorf("本地转写服务主机未解析出可用地址")
			}
			for _, ip := range ips {
				if !isAllowedLocalWhisperIP(ip) {
					return nil, fmt.Errorf("本地 Whisper 仅允许连接本机或局域网地址，已阻止访问 %s", ip.String())
				}
			}
			var firstErr error
			for _, ip := range ips {
				conn, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
				if dialErr == nil {
					return conn, nil
				}
				if firstErr == nil {
					firstErr = dialErr
				}
			}
			return nil, firstErr
		},
	}
}

func NewClient(baseURL string) *Client {
	return &Client{
		BaseURL: strings.TrimRight(strings.TrimSpace(baseURL), "/"),
	}
}

func (c *Client) Transcribe(ctx context.Context, wavPath string, language string) (Transcript, error) {
	if c == nil || c.BaseURL == "" {
		return Transcript{}, fmt.Errorf("%s", LocalWhisperUnconfiguredMessage)
	}
	wantCloudWordGranularity := c.WordTimestamps && c.Model != ""
	transcript, status, errHint, err := c.doTranscribe(ctx, wavPath, language, wantCloudWordGranularity)
	if err != nil && wantCloudWordGranularity && (status == http.StatusBadRequest || status == http.StatusUnprocessableEntity) && strings.Contains(errHint, "timestamp_granularities") {
		// Upstream rejected timestamp_granularities[]; fall back cleanly without word timestamps.
		transcript, _, _, err = c.doTranscribe(ctx, wavPath, language, false)
	}
	if err != nil {
		return Transcript{}, err
	}
	if !c.WordTimestamps {
		transcript.Words = nil
		transcript.WordTimestampsAvailable = false
	}
	return transcript, nil
}

func (c *Client) doTranscribe(ctx context.Context, wavPath string, language string, requestWordGranularity bool) (Transcript, int, string, error) {
	httpClient := c.HTTP
	if c.Model == "" {
		if _, err := ValidateLocalWhisperBaseURL(c.BaseURL); err != nil {
			return Transcript{}, 0, "", err
		}
		if httpClient == nil {
			httpClient = defaultLocalWhisperClient
		}
	} else if httpClient == nil {
		httpClient = &http.Client{Timeout: 20 * time.Minute}
	}
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	audio, err := os.Open(wavPath)
	if err != nil {
		return Transcript{}, 0, "", fmt.Errorf("读取待转写音频失败: %w", err)
	}
	defer audio.Close()
	if c.Model != "" {
		info, err := audio.Stat()
		if err != nil {
			return Transcript{}, 0, "", fmt.Errorf("读取音频大小失败")
		}
		if info.Size() > 25<<20 {
			return Transcript{}, 0, "", fmt.Errorf("云端转写音频超过 25 MB，请缩短素材后重试")
		}
		if err := writer.WriteField("model", c.Model); err != nil {
			return Transcript{}, 0, "", err
		}
	}
	part, err := writer.CreateFormFile("file", filepath.Base(wavPath))
	if err != nil {
		return Transcript{}, 0, "", err
	}
	if _, err := io.Copy(part, audio); err != nil {
		return Transcript{}, 0, "", fmt.Errorf("上传音频失败: %w", err)
	}
	if err := writer.WriteField("response_format", "verbose_json"); err != nil {
		return Transcript{}, 0, "", err
	}
	if requestWordGranularity {
		if err := writer.WriteField("timestamp_granularities[]", "segment"); err != nil {
			return Transcript{}, 0, "", err
		}
		if err := writer.WriteField("timestamp_granularities[]", "word"); err != nil {
			return Transcript{}, 0, "", err
		}
	}
	if strings.TrimSpace(language) != "" {
		if err := writer.WriteField("language", strings.TrimSpace(language)); err != nil {
			return Transcript{}, 0, "", err
		}
	}
	if err := writer.Close(); err != nil {
		return Transcript{}, 0, "", err
	}

	endpoint := c.BaseURL + "/inference"
	if c.Model != "" {
		endpoint = strings.TrimSuffix(c.BaseURL, "/v1") + "/v1/audio/transcriptions"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, &body)
	if err != nil {
		return Transcript{}, 0, "", err
	}
	req.Header.Set("Content-Type", writer.FormDataContentType())
	if c.Model != "" {
		req.Header.Set("Authorization", "Bearer "+c.APIKey)
	}
	// Never forward credentials or replay a paid upload across redirects.
	client := *httpClient
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return Transcript{}, 0, "", ctx.Err()
		}
		return Transcript{}, 0, "", fmt.Errorf("无法连接转写服务，请检查连接后重试")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		hint := strings.ToLower(string(msg))
		if c.Model != "" {
			return Transcript{}, resp.StatusCode, hint, fmt.Errorf("云端转写失败（HTTP %d），请检查连接、余额或素材后重试", resp.StatusCode)
		}
		return Transcript{}, resp.StatusCode, hint, fmt.Errorf("本地转写服务返回 %d: %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	payload, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return Transcript{}, resp.StatusCode, "", fmt.Errorf("读取转写结果失败: %w", err)
	}
	transcript, err := DecodeVerboseJSON(payload)
	if err != nil {
		return Transcript{}, resp.StatusCode, "", err
	}
	if len(transcript.Segments) == 0 {
		if c.Model == "" {
			return Transcript{}, resp.StatusCode, "", fmt.Errorf("本地转写服务未识别出语音内容")
		}
		return Transcript{}, resp.StatusCode, "", fmt.Errorf("转写服务未返回带时间的字幕，请检查素材是否包含语音")
	}
	return transcript, resp.StatusCode, "", nil
}

func DecodeVerboseJSON(payload []byte) (Transcript, error) {
	var parsed whisperVerboseJSON
	if err := json.Unmarshal(payload, &parsed); err != nil {
		return Transcript{}, fmt.Errorf("转写结果解析失败: %w", err)
	}
	segments := make([]Segment, 0, len(parsed.Segments))
	for _, seg := range parsed.Segments {
		if strings.TrimSpace(seg.Text) == "" {
			continue
		}
		segments = append(segments, Segment{
			StartMs: int64(math.Round(seg.Start * 1000)),
			EndMs:   int64(math.Round(seg.End * 1000)),
			Text:    strings.TrimSpace(seg.Text),
		})
	}
	rawWords := parsed.Words
	if len(rawWords) == 0 {
		for _, seg := range parsed.Segments {
			if len(seg.Words) > 0 {
				rawWords = append(rawWords, seg.Words...)
			}
		}
	}
	var words []TranscriptWord
	if len(rawWords) > 0 {
		limit := min(len(rawWords), maxTranscriptWords)
		words = make([]TranscriptWord, 0, limit)
		for _, item := range rawWords {
			if len(words) >= maxTranscriptWords {
				break
			}
			token := strings.TrimSpace(item.Word)
			if token == "" || math.IsNaN(item.Start) || math.IsInf(item.Start, 0) || math.IsNaN(item.End) || math.IsInf(item.End, 0) {
				continue
			}
			startMs := max(int64(0), int64(math.Round(item.Start*1000)))
			endMs := max(startMs, int64(math.Round(item.End*1000)))
			words = append(words, TranscriptWord{
				Word:    token,
				StartMs: startMs,
				EndMs:   endMs,
			})
		}
	}
	return Transcript{
		Segments:                segments,
		Words:                   words,
		WordTimestampsAvailable: len(words) > 0,
		Language:                parsed.Language,
	}, nil
}
