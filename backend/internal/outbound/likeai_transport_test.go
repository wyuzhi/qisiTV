package outbound

import (
	"context"
	"errors"
	"net"
	"net/http"
	"testing"
	"time"

	"qisitv/backend/internal/channelurl"
)

func TestLikeAIPlaintextClientsRefuseBeforeDial(t *testing.T) {
	var dialed bool
	transport := &http.Transport{DialContext: func(context.Context, string, string) (net.Conn, error) {
		dialed = true
		return nil, errors.New("unexpected outbound dispatch")
	}}
	savedOutbound, savedRelay := outboundTransport, customRelayTransport
	outboundTransport, customRelayTransport = transport, transport
	t.Cleanup(func() { outboundTransport, customRelayTransport = savedOutbound, savedRelay })

	for _, client := range []*http.Client{OutboundHTTPClient(time.Second), CustomRelayHTTPClient(time.Second)} {
		for _, target := range []string{channelurl.LikeAIBaseURL + "/task/query_task/fixture", "http://119.91.105.101:18182/files", "http://119.91.105.101:18181/api-doc"} {
			req, err := http.NewRequest(http.MethodGet, target, nil)
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("X-API-Key", "fixture-value")
			if _, err = client.Do(req); !errors.Is(err, channelurl.ErrLikeAIPlaintext) || dialed {
				t.Fatalf("unexpected transport result for %s: %v", target, err)
			}
			if _, err = ValidateCustomRelayURL(target); err == nil {
				t.Fatal("relay validation allowed a paused service")
			}
			if _, err = ValidateOutboundURL(target); err == nil {
				t.Fatal("outbound validation allowed a paused service")
			}
		}
	}
}
