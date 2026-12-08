package generation

import (
	"net/http"
	"strings"
)

func ApplyAuth(req *http.Request, config Config) {
	if req == nil {
		return
	}
	switch strings.ToLower(strings.TrimSpace(config.APIFormat)) {
	case "claude", "anthropic":
		req.Header.Set("x-api-key", config.APIKey)
		req.Header.Set("anthropic-version", "2023-06-01")
		return
	case "gemini":
		req.Header.Set("x-goog-api-key", config.APIKey)
		return
	}
	req.Header.Set("Authorization", "Bearer "+config.APIKey)
}
