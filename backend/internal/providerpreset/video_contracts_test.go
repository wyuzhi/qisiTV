package providerpreset

import (
	"slices"
	"testing"
)

func TestEveryDeclaredVideoContractHasKnownProtocolAndValidLimits(t *testing.T) {
	seen := map[string]bool{}
	validOps := map[string]bool{
		"text_to_video":      true,
		"image_to_video":     true,
		"reference_to_video": true,
		"audio_to_video":     true,
	}
	for _, contract := range videoContracts {
		if len(contract.Models) == 0 || !knownProtocol(contract.Protocol) {
			t.Fatalf("invalid protocol contract: %#v", contract)
		}
		for _, name := range contract.Models {
			if name == "" || seen[name] {
				t.Fatalf("empty or duplicate model: %q", name)
			}
			seen[name] = true
		}
		for kind, count := range contract.MaxReferences {
			if (kind != "image" && kind != "video" && kind != "audio") || count < 0 {
				t.Fatalf("invalid reference limit: %s=%d", kind, count)
			}
		}
		for _, op := range contract.Operations {
			if !validOps[op] {
				t.Fatalf("invalid operation %q in contract %v", op, contract.Models)
			}
		}
		if contract.Duration != nil {
			d := contract.Duration
			if d.Min <= 0 || d.Max < d.Min || d.Default < d.Min || d.Default > d.Max {
				t.Fatalf("invalid duration bounds %+v in contract %v", d, contract.Models)
			}
		}
	}
}

func TestMiniMaxH3BeefTVVideoContract(t *testing.T) {
	contract, ok := BeefTVVideoContract("minimax-h3-beeftv")
	if !ok {
		t.Fatal("missing minimax-h3-beeftv contract")
	}
	if contract.Protocol != "newapi-channel-2" || !contract.InlineMedia || contract.AllowSuffix || !contract.GenerateAudio {
		t.Fatalf("unexpected minimax-h3-beeftv flags: %#v", contract)
	}
	if !slices.Equal(contract.Resolutions, []string{"480p", "768p"}) {
		t.Fatalf("resolutions = %v, want [480p 768p]", contract.Resolutions)
	}
	if !slices.Equal(contract.Ratios, []string{"16:9", "9:16", "1:1", "4:3", "3:4", "21:9"}) {
		t.Fatalf("ratios = %v, want [16:9 9:16 1:1 4:3 3:4 21:9]", contract.Ratios)
	}
	if contract.Duration == nil || contract.Duration.Min != 5 || contract.Duration.Max != 15 || contract.Duration.Default != 5 {
		t.Fatalf("duration = %+v, want 5..15 default 5", contract.Duration)
	}
	if contract.MaxReferences["image"] != 9 || contract.MaxReferences["video"] != 3 || contract.MaxReferences["audio"] != 3 {
		t.Fatalf("maxReferences = %+v, want image=9 video=3 audio=3", contract.MaxReferences)
	}
	if !slices.Equal(contract.Operations, []string{"text_to_video", "image_to_video", "reference_to_video"}) {
		t.Fatalf("operations = %v, want [text_to_video image_to_video reference_to_video]", contract.Operations)
	}
	if _, ok := BeefTVVideoContract("minimax-h3-beeftv-extra"); ok {
		t.Fatal("minimax-h3-beeftv must not match unknown suffix")
	}
	capability, protocol, ok := HostedBeefTVVideoProfile("https://beeftv.app", "minimax-h3-beeftv")
	if !ok || capability != "video" || protocol != "newapi-channel-2" {
		t.Fatalf("hosted overlay = (%q, %q, %v), want (video, newapi-channel-2, true)", capability, protocol, ok)
	}
	if got := InferModelCapability("minimax-h3-beeftv"); got != "video" {
		t.Fatalf("InferModelCapability(minimax-h3-beeftv) = %q, want video", got)
	}
}

func TestVideoContractBoundaries(t *testing.T) {
	for _, name := range []string{"seedance-2.0-fast", "seedance-2.5"} {
		contract, ok := BeefTVVideoContract(name)
		if !ok || !knownProtocol(contract.Protocol) || !contract.InlineMedia {
			t.Fatalf("missing verified contract for %s", name)
		}
	}
	wan, ok := BeefTVVideoContract("wan3.0-video")
	if !ok || wan.Protocol != "newapi-channel-2" || wan.InlineMedia || !wan.RequiresHTTPReferences {
		t.Fatalf("Wan must use uploaded HTTP references: %#v", wan)
	}
	for _, name := range []string{"wan3.0-video-prime", "wan4.0-video", "seedance-2.50", "future-video"} {
		if _, ok := BeefTVVideoContract(name); ok {
			t.Fatalf("unverified model matched: %s", name)
		}
	}
	for _, base := range []string{"https://beeftv.app.evil.test", "https://evil.test/beeftv.app", "http://beeftv.app", "https://user@beeftv.app", "https://beeftv.app:444", "https://legacy-enterprise.example.com", "https://legacy.example.com"} {
		if IsBeefTVEndpoint(base) {
			t.Fatalf("untrusted endpoint: %s", base)
		}
	}
	if !IsBeefTVEndpoint("https://beeftv.app/v1") {
		t.Fatal("canonical endpoint rejected")
	}

	capability, protocol, ok := HostedBeefTVVideoProfile("https://beeftv.app", "seedance-2.0-fast")
	if !ok || capability != "video" || protocol != "newapi" {
		t.Fatalf("hosted Fast overlay: cap=%q proto=%q ok=%v", capability, protocol, ok)
	}
	if _, _, ok := HostedBeefTVVideoProfile("https://example.invalid/v1", "seedance-2.0-fast"); ok {
		t.Fatal("custom gateway must keep its stored capability")
	}
	if _, _, ok := HostedBeefTVVideoProfile("https://beeftv.app", "gpt-image-2"); ok {
		t.Fatal("hosted image SKU must not be rewritten as video")
	}
	if got := InferModelCapability("MiniMax-H3"); got != "video" {
		t.Fatalf("InferModelCapability(MiniMax-H3) = %q, want video", got)
	}
}
