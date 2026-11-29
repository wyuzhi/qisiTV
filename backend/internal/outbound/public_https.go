package outbound

import (
	"context"
	"infinite-canvas/backend/internal/desktopnet"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type publicHTTPSContextKey struct{}

// WithPublicHTTPS validates media and storage URLs against the outbound host
// policy: HTTPS is required for public hosts, while local/private hosts and
// Fake-IP/TUN routes follow CANVAS_ALLOW_PRIVATE_UPSTREAMS (#177).
func WithPublicHTTPS(ctx context.Context) context.Context {
	return context.WithValue(ctx, publicHTTPSContextKey{}, true)
}

func requiresPublicHTTPS(ctx context.Context) bool {
	value, _ := ctx.Value(publicHTTPSContextKey{}).(bool)
	return value
}

func resolvePublicHost(ctx context.Context, host string) ([]net.IP, error) {
	host = normalizeOutboundHost(host)
	allowPrivateHost := allowPrivateUpstreams() || AllowedPrivateUpstreamHost(host)
	addresses, err := resolveOutboundHostWithPolicy(ctx, host, allowPrivateHost)
	if err != nil {
		return nil, err
	}
	if !allowPrivateHost {
		for _, ip := range addresses {
			if blockedCustomRelayIP(ip) {
				return nil, BadAuthRequest("媒体地址不允许访问内网或保留地址")
			}
		}
	}
	return addresses, nil
}

func ValidatePublicHTTPSURLContext(ctx context.Context, raw string) (*url.URL, error) {
	return validatePublicHTTPSURLContext(ctx, raw, resolvePublicHost)
}

func validatePublicHTTPSURLContext(ctx context.Context, raw string, resolve func(context.Context, string) ([]net.IP, error)) (*url.URL, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (parsed.Scheme != "https" && parsed.Scheme != "http") || parsed.Hostname() == "" || parsed.User != nil || parsed.Fragment != "" {
		return nil, BadAuthRequest("媒体地址需要安全的 HTTPS 链接")
	}
	if parsed.Scheme == "http" && !(allowPrivateUpstreams() || AllowedPrivateUpstreamHost(parsed.Hostname())) {
		return nil, BadAuthRequest("媒体地址需要安全的 HTTPS 链接")
	}
	if _, err := resolve(ctx, parsed.Hostname()); err != nil {
		return nil, err
	}
	return parsed, nil
}

var (
	publicHTTPSTransport      = newOutboundTransport(resolvePublicHost)
	freshOutboundTransport    = newFreshTransport(outboundTransport)
	freshPublicHTTPSTransport = newFreshTransport(publicHTTPSTransport)
)

type freshConnectionContextKey struct{}

// WithFreshConnection asks outboundPolicyTransport to dial a brand-new
// connection instead of reusing a pooled keep-alive connection.
func WithFreshConnection(ctx context.Context) context.Context {
	return context.WithValue(ctx, freshConnectionContextKey{}, true)
}

func requiresFreshConnection(ctx context.Context) bool {
	value, _ := ctx.Value(freshConnectionContextKey{}).(bool)
	return value
}

func newFreshTransport(base *http.Transport) *http.Transport {
	cloned := base.Clone()
	cloned.DisableKeepAlives = true
	cloned.ForceAttemptHTTP2 = false
	return cloned
}

type outboundPolicyTransport struct{}

// RequestNetworkRoute describes the transport selected for diagnostics without
// exposing proxy credentials or assuming every client uses our transport.
func RequestNetworkRoute(req *http.Request, transport http.RoundTripper) string {
	proxy := desktopnet.Proxy
	switch value := transport.(type) {
	case *http.Transport:
		proxy = value.Proxy
	case outboundPolicyTransport:
	default:
		return ""
	}
	if proxy != nil {
		if selected, err := proxy(req); err == nil && selected != nil {
			return "proxy"
		}
	}
	return "direct"
}

func (outboundPolicyTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	fresh := requiresFreshConnection(req.Context())
	if fresh && !req.Close {
		req = req.Clone(req.Context())
		req.Close = true
	}
	if !requiresPublicHTTPS(req.Context()) {
		if fresh {
			return freshOutboundTransport.RoundTrip(req)
		}
		return outboundTransport.RoundTrip(req)
	}
	// Validate on every dispatch, including pooled connections and redirects.
	// Direct new connections resolve once more and dial only checked IPs.
	if _, err := ValidatePublicHTTPSURLContext(req.Context(), req.URL.String()); err != nil {
		return nil, err
	}
	if fresh {
		return freshPublicHTTPSTransport.RoundTrip(req)
	}
	return publicHTTPSTransport.RoundTrip(req)
}

func resolveStrictPublicHost(ctx context.Context, host string) ([]net.IP, error) {
	host = normalizeOutboundHost(host)
	addresses, err := resolveOutboundHostWithPolicy(ctx, host, false)
	if err != nil {
		return nil, err
	}
	for _, ip := range addresses {
		if blockedCustomRelayIP(ip) {
			return nil, BadAuthRequest("外部资源地址不允许访问内网或保留地址")
		}
	}
	return addresses, nil
}

// ValidateStrictPublicHTTPSURLContext 始终要求公网 HTTPS 地址（不受本机私网开关放行影响），拒绝内网、回环、CGNAT 与保留网段。
func ValidateStrictPublicHTTPSURLContext(ctx context.Context, raw string) (*url.URL, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Scheme != "https" || parsed.Hostname() == "" || parsed.User != nil || parsed.Fragment != "" {
		return nil, BadAuthRequest("外部资源地址需要安全的 HTTPS 链接")
	}
	if _, err := resolveStrictPublicHost(ctx, parsed.Hostname()); err != nil {
		return nil, err
	}
	return parsed, nil
}

var strictPublicHTTPSTransport = newOutboundTransport(resolveStrictPublicHost)

// StrictPublicHTTPSClient 返回遵循本机显式代理配置、且直连时仅拨号已校验公网 IP 的只读 HTTPS 客户端。
func StrictPublicHTTPSClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Transport: strictPublicHTTPSTransport,
		Timeout:   timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= maxOutboundRedirects {
				return BadAuthRequest("外部资源重定向次数过多")
			}
			_, err := ValidateStrictPublicHTTPSURLContext(req.Context(), req.URL.String())
			return err
		},
	}
}

// ValidateStrictPublicWebURLContext 校验只读公网文档/网页抓取地址（允许公网 http/https，
// 但不受私网开关放行影响，始终拒绝回环、私网、CGNAT、链路本地与保留网段）。
func ValidateStrictPublicWebURLContext(ctx context.Context, raw string) (*url.URL, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) == 0 || len(trimmed) > 8192 {
		return nil, BadAuthRequest("网页地址无效或过长")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || (parsed.Scheme != "https" && parsed.Scheme != "http") || parsed.Hostname() == "" || parsed.User != nil {
		return nil, BadAuthRequest("网页地址必须是有效的 http/https 链接，且不能包含账号密码")
	}
	if _, err := resolveStrictPublicHost(ctx, parsed.Hostname()); err != nil {
		return nil, err
	}
	return parsed, nil
}

// StrictPublicWebClient 返回用于只读网页文档抓取的客户端：允许公网 http/https，
// 每跳及重定向均强制只拨号已校验公网 IP，绝不访问本机端口或内网地址。
func StrictPublicWebClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Transport: strictPublicHTTPSTransport,
		Timeout:   timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= maxOutboundRedirects {
				return BadAuthRequest("网页重定向次数过多")
			}
			_, err := ValidateStrictPublicWebURLContext(req.Context(), req.URL.String())
			return err
		},
	}
}
