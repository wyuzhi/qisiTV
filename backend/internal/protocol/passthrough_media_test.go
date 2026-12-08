package protocol

import "testing"

func TestValidatePassthroughMediaSchemesAndURIMatching(t *testing.T) {
	got, err := validatePassthroughMediaSchemes([]string{"Asset", "asset://", "qasset:"})
	if err != nil {
		t.Fatalf("validatePassthroughMediaSchemes valid failed: %v", err)
	}
	if len(got) != 2 || got[0] != "asset" || got[1] != "qasset" {
		t.Fatalf("normalized schemes = %#v, want [asset qasset]", got)
	}

	for _, bad := range []string{"http", "https", "file", "data", "javascript", "resource", "1bad", "has space"} {
		if _, err := validatePassthroughMediaSchemes([]string{bad}); err == nil {
			t.Fatalf("expected scheme %q to be rejected", bad)
		}
	}

	for _, valid := range []string{"asset://ys-8f92a1", "asset://asset_2026:v1/face", "qasset://qasset-uid-001"} {
		if !MatchesPassthroughMediaURI(valid, got) {
			t.Fatalf("expected %q to match %#v", valid, got)
		}
	}
	for _, invalid := range []string{
		"",
		"https://example.com/a.png",
		"other://ys-8f92a1",
		"asset://",
		"asset://../escape",
		"asset://user@host/id",
		"asset://id?query=1",
		"asset://id#frag",
		"asset://has space",
	} {
		if MatchesPassthroughMediaURI(invalid, got) {
			t.Fatalf("expected %q NOT to match %#v", invalid, got)
		}
	}
}
