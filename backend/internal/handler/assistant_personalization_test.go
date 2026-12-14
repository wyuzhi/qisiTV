package handler

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"qisitv/backend/internal/agentops"
	"qisitv/backend/internal/assistantpersonalization"
)

func TestAssistantPersonalizationRoutesRoundTrip(t *testing.T) {
	env := newAssistantTestEnv(t, nil)

	res := env.call(t, http.MethodGet, "/assistant/personalization", "")
	if res.Code != http.StatusOK {
		t.Fatalf("GET /assistant/personalization returned %d: %s", res.Code, res.Body.String())
	}
	var snapResp struct {
		Code int                               `json:"code"`
		Data assistantpersonalization.Snapshot `json:"data"`
	}
	if err := json.Unmarshal(res.Body.Bytes(), &snapResp); err != nil || snapResp.Code != 0 {
		t.Fatalf("invalid personalization response: %s err=%v", res.Body.String(), err)
	}
	if snapResp.Data.Instructions != "" || len(snapResp.Data.Prompts) != 0 {
		t.Fatalf("expected empty personalization initially, got %+v", snapResp.Data)
	}

	res = env.call(t, http.MethodPut, "/assistant/personalization/instructions", `{"instructions":"默认宽银幕 16:9，台词自然口语化。"}`)
	if res.Code != http.StatusOK {
		t.Fatalf("PUT instructions returned %d: %s", res.Code, res.Body.String())
	}
	if err := json.Unmarshal(res.Body.Bytes(), &snapResp); err != nil || snapResp.Data.Instructions != "默认宽银幕 16:9，台词自然口语化。" {
		t.Fatalf("unexpected instructions response: %s err=%v", res.Body.String(), err)
	}

	res = env.call(t, http.MethodPut, "/assistant/personalization/prompts/storyboard", `{"description":"分镜脚本","content":"围绕 $1 输出 6 镜头分镜表","overwrite":false}`)
	if res.Code != http.StatusOK {
		t.Fatalf("PUT prompt returned %d: %s", res.Code, res.Body.String())
	}
	if err := json.Unmarshal(res.Body.Bytes(), &snapResp); err != nil || len(snapResp.Data.Prompts) != 1 || snapResp.Data.Prompts[0].Name != "storyboard" {
		t.Fatalf("unexpected prompt save response: %s err=%v", res.Body.String(), err)
	}

	dup := env.call(t, http.MethodPut, "/assistant/personalization/prompts/storyboard", `{"description":"重名","content":"覆盖","overwrite":false}`)
	if dup.Code != http.StatusConflict {
		t.Fatalf("expected 409 on duplicate create without overwrite, got %d: %s", dup.Code, dup.Body.String())
	}

	res = env.call(t, http.MethodDelete, "/assistant/personalization/prompts/storyboard", "")
	if res.Code != http.StatusOK {
		t.Fatalf("DELETE prompt returned %d: %s", res.Code, res.Body.String())
	}
	if err := json.Unmarshal(res.Body.Bytes(), &snapResp); err != nil || len(snapResp.Data.Prompts) != 0 {
		t.Fatalf("unexpected prompt delete response: %s err=%v", res.Body.String(), err)
	}
}

func TestAssistantPersonalizationRejectsUntrustedAndReadOnlyWriters(t *testing.T) {
	env := newAssistantTestEnv(t, nil)

	unauth := env.callWithHeaders(t, http.MethodPut, "/assistant/personalization/instructions", `{"instructions":"hack"}`, map[string]string{})
	if unauth.Code != http.StatusForbidden || !strings.Contains(unauth.Body.String(), "unauthenticated") {
		t.Fatalf("expected unauthenticated write rejected, got %d: %s", unauth.Code, unauth.Body.String())
	}

	reg, token, err := env.clients.Register("只读客户端", agentops.ClientReadOnly)
	if err != nil {
		t.Fatal(err)
	}
	ro := env.callWithHeaders(t, http.MethodPut, "/assistant/personalization/prompts/test", `{"content":"hi"}`, map[string]string{
		"X-Beeftv-Client": reg.ID,
		"Authorization":   "Bearer " + token,
	})
	if ro.Code != http.StatusForbidden || !strings.Contains(ro.Body.String(), "read_only_client") {
		t.Fatalf("expected read-only write rejected, got %d: %s", ro.Code, ro.Body.String())
	}
}
