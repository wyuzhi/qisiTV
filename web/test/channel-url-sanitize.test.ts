import { expect, test } from "bun:test";
import { sanitizePastedChannelBaseUrl, suggestChannelNameFromBaseUrl } from "../src/lib/channel-url";

test("sanitizePastedChannelBaseUrl trims pasted API endpoints and adds missing schemes safely", () => {
    expect(sanitizePastedChannelBaseUrl("https://api.openai.com/v1/chat/completions")).toEqual({
        value: "https://api.openai.com/v1",
        changed: true,
    });
    expect(sanitizePastedChannelBaseUrl("https://relay.example.com/v1/responses/")).toEqual({
        value: "https://relay.example.com/v1",
        changed: true,
    });
    expect(sanitizePastedChannelBaseUrl("https://relay.example.com/v1/images/generations")).toEqual({
        value: "https://relay.example.com/v1",
        changed: true,
    });
    expect(sanitizePastedChannelBaseUrl("https://relay.example.com/v1/models")).toEqual({
        value: "https://relay.example.com/v1",
        changed: true,
    });
    expect(sanitizePastedChannelBaseUrl("https://api.anthropic.com/v1/messages")).toEqual({
        value: "https://api.anthropic.com",
        changed: true,
    });
    expect(sanitizePastedChannelBaseUrl("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent")).toEqual({
        value: "https://generativelanguage.googleapis.com/v1beta",
        changed: true,
    });
    expect(sanitizePastedChannelBaseUrl("relay.example.com/v1")).toEqual({
        value: "https://relay.example.com/v1",
        changed: true,
    });
    expect(sanitizePastedChannelBaseUrl("127.0.0.1:11434/v1/chat/completions")).toEqual({
        value: "http://127.0.0.1:11434/v1",
        changed: true,
    });
    expect(sanitizePastedChannelBaseUrl("localhost:8080#")).toEqual({
        value: "http://localhost:8080#",
        changed: true,
    });
    expect(sanitizePastedChannelBaseUrl("[::1]:11434/v1")).toEqual({
        value: "http://[::1]:11434/v1",
        changed: true,
    });
    // 与后端允许的本地 HTTP 范围一致：127/8、CGNAT 100.64/10、IPv6 ULA、.local、带端口的单标签局域网主机。
    expect(sanitizePastedChannelBaseUrl("127.0.0.2:8080/v1")).toEqual({
        value: "http://127.0.0.2:8080/v1",
        changed: true,
    });
    expect(sanitizePastedChannelBaseUrl("100.64.12.1:8080/v1")).toEqual({
        value: "http://100.64.12.1:8080/v1",
        changed: true,
    });
    expect(sanitizePastedChannelBaseUrl("[fd00::1]:11434/v1")).toEqual({
        value: "http://[fd00::1]:11434/v1",
        changed: true,
    });
    expect(sanitizePastedChannelBaseUrl("my-mac.local:8080/v1")).toEqual({
        value: "http://my-mac.local:8080/v1",
        changed: true,
    });
    expect(sanitizePastedChannelBaseUrl("ollama:11434/v1")).toEqual({
        value: "http://ollama:11434/v1",
        changed: true,
    });
    expect(sanitizePastedChannelBaseUrl("relay.example.com:8443/v1")).toEqual({
        value: "https://relay.example.com:8443/v1",
        changed: true,
    });
    // 带 `#` 显式锁定原始路径时，不裁剪路径后缀。
    expect(sanitizePastedChannelBaseUrl("https://proxy.example.com/videos#")).toEqual({
        value: "https://proxy.example.com/videos#",
        changed: false,
    });
    // 已是标准基础地址时不标记为 changed。
    expect(sanitizePastedChannelBaseUrl("https://api.example.com/v1")).toEqual({
        value: "https://api.example.com/v1",
        changed: false,
    });
    // 含账号密码或查询参数的非法地址原样交给校验层拦截，不静默吞掉。
    expect(sanitizePastedChannelBaseUrl("https://user:pass@api.example.com/v1/models")).toEqual({
        value: "https://user:pass@api.example.com/v1/models",
        changed: false,
    });
    expect(sanitizePastedChannelBaseUrl("not a url")).toEqual({
        value: "not a url",
        changed: false,
    });
});

test("suggestChannelNameFromBaseUrl produces readable names from URLs", () => {
    expect(suggestChannelNameFromBaseUrl("https://openrouter.ai/api/v1")).toBe("OpenRouter");
    expect(suggestChannelNameFromBaseUrl("https://api.deepseek.com")).toBe("DeepSeek");
    expect(suggestChannelNameFromBaseUrl("https://api.anthropic.com")).toBe("Anthropic");
    expect(suggestChannelNameFromBaseUrl("http://127.0.0.1:11434")).toBe("Ollama 本地");
    expect(suggestChannelNameFromBaseUrl("http://[::1]:11434")).toBe("Ollama 本地");
    expect(suggestChannelNameFromBaseUrl("http://127.0.0.1:8188")).toBe("ComfyUI 本地");
    expect(suggestChannelNameFromBaseUrl("https://api.myrelay.example.com/v1")).toBe("myrelay.example.com");
    expect(suggestChannelNameFromBaseUrl("relay.example.com/v1/chat/completions")).toBe("relay.example.com");
    expect(suggestChannelNameFromBaseUrl("")).toBe("");
});
