import { describe, expect, test } from "bun:test";
import { classifyTaskUpstreamCancelSupport, resolveCanvasTaskCancelDialogCopy } from "../src/pages/canvas/canvas-task-confirmation";
import { createModelChannel, defaultConfig, type AiConfig } from "../src/stores/use-config-store";

function configWithChannels(): AiConfig {
    return {
        ...defaultConfig,
        channels: [
            createModelChannel({
                id: "beeftv",
                name: "BeefTV 官方算力",
                baseUrl: "https://beeftv.cn/v1",
                apiKey: "test-key",
                hasApiKey: true,
                pinned: true,
                models: ["happywan", "happywan-prime", "topaz-standard-v2", "mps-smart-erase"],
                modelProfiles: [
                    { model: "happywan", capability: "video", protocol: "openai-videos" },
                    { model: "happywan-prime", capability: "video", protocol: "openai-videos" },
                ],
            }),
            createModelChannel({
                id: "gemini-custom",
                name: "Gemini",
                baseUrl: "https://generativelanguage.googleapis.com",
                apiKey: "test-key",
                hasApiKey: true,
                apiFormat: "gemini",
                models: ["veo-3"],
                modelProfiles: [
                    { model: "veo-3", capability: "video", protocol: "gemini-veo" },
                ],
            }),
            createModelChannel({
                id: "ark-custom",
                name: "Volcengine Ark",
                baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
                apiKey: "test-key",
                hasApiKey: true,
                interfaceType: "volcengine-ark-video",
                models: ["doubao-seedance"],
            }),
        ],
    };
}

describe("canvas task cancel dialog copy", () => {
    const config = configWithChannels();

    test("classifies local executors, provider-cancellable models, and non-cancellable cloud models", () => {
        expect(classifyTaskUpstreamCancelSupport({ type: "timeline_render", provider: "local", model: "ffmpeg" }, config)).toBe("local");
        expect(classifyTaskUpstreamCancelSupport({ type: "depth_capture", provider: "local", model: "depth" }, config)).toBe("local");
        expect(classifyTaskUpstreamCancelSupport({ type: "canvas_media_transform", provider: "local", model: "ffmpeg" }, config)).toBe("local");
        expect(classifyTaskUpstreamCancelSupport({ type: "timeline_transcription", provider: "beeftv", model: "beeftv::whisper-1" }, config)).toBe("unsupported");

        expect(classifyTaskUpstreamCancelSupport({ type: "canvas_video", provider: "gemini", model: "gemini-custom::veo-3" }, config)).toBe("supported");
        expect(classifyTaskUpstreamCancelSupport({ type: "canvas_video", provider: "ark", model: "ark-custom::doubao-seedance" }, config)).toBe("supported");
        expect(classifyTaskUpstreamCancelSupport({ type: "canvas_video", provider: "beeftv", model: "beeftv::topaz-standard-v2", operation: "media.upscale.topaz" }, config)).toBe("supported");
        expect(classifyTaskUpstreamCancelSupport({ type: "canvas_video", provider: "beeftv", model: "beeftv::mps-smart-erase", operation: "media.video.subtitle_erase" }, config)).toBe("supported");

        expect(classifyTaskUpstreamCancelSupport({ type: "canvas_video", provider: "beeftv", model: "beeftv::happywan-prime", operation: "reference_to_video" }, config)).toBe("unsupported");
        expect(classifyTaskUpstreamCancelSupport({ type: "canvas_video", provider: "beeftv", model: "beeftv::happywan", operation: "reference_to_video" }, config)).toBe("unsupported");
        expect(classifyTaskUpstreamCancelSupport({ type: "canvas_image", provider: "beeftv", model: "beeftv::dola-seedream-5-5-261028" }, config)).toBe("unsupported");

        // Unmatched channel/model must NOT inherit channels[0]'s cancellable interfaceType.
        const arkFirstConfig: AiConfig = { ...config, channels: [config.channels[2]!, config.channels[0]!] };
        expect(classifyTaskUpstreamCancelSupport({ type: "canvas_video", provider: "custom", model: "removed-channel::unknown-video" }, arkFirstConfig)).toBe("unsupported");
        expect(classifyTaskUpstreamCancelSupport({ type: "canvas_video", provider: "fal", model: "fal::topaz-standard-v2", operation: "media.upscale.topaz" }, config)).toBe("unsupported");
    });

    test("warns explicitly when cancelling a submitted/running non-cancellable cloud task", () => {
        const copy = resolveCanvasTaskCancelDialogCopy(
            {
                type: "canvas_video",
                status: "running",
                provider: "beeftv",
                model: "beeftv::happywan-prime",
                operation: "reference_to_video",
                providerRequestId: "task_cgZPX3TWsHu4DaDuFwkqtVTfglY9gbTt",
                outcome: { phase: "running", regenerate: "blocked", reason: "task_running" },
            },
            config,
        );
        expect(copy.title).toBe("取消生成任务？");
        expect(copy.content).toContain("已提交云端无法中途撤回");
        expect(copy.content).toContain("只停止本地等待");
        expect(copy.content).toContain("按实际计费");
        expect(copy.content).toContain("任务日志");
        expect(copy.okText).toBe("停止本地等待");
        expect(copy.success).toBe("已停止本地等待");
    });

    test("warns conditionally when a non-cancellable cloud task is still queued without providerRequestId", () => {
        const copy = resolveCanvasTaskCancelDialogCopy(
            {
                type: "canvas_video",
                status: "queued",
                provider: "beeftv",
                model: "beeftv::happywan",
                operation: "reference_to_video",
                outcome: { phase: "running", regenerate: "blocked", reason: "task_running" },
            },
            config,
        );
        expect(copy.content).toContain("一旦提交云端便无法中途撤回");
        expect(copy.content).toContain("任务日志");
        expect(copy.okText).toBe("确认取消");
    });

    test("keeps local, provider-cancellable, pause_download, and stop_retrieve copy distinct", () => {
        const localCopy = resolveCanvasTaskCancelDialogCopy(
            { type: "timeline_render", status: "running", provider: "local", model: "ffmpeg", outcome: { phase: "running", regenerate: "blocked", reason: "task_running" } },
            config,
        );
        expect(localCopy.content).toBe("任务会立即停止本地执行。");

        const supportedCopy = resolveCanvasTaskCancelDialogCopy(
            { type: "canvas_video", status: "running", provider: "gemini", model: "gemini-custom::veo-3", outcome: { phase: "running", regenerate: "blocked", reason: "task_running" } },
            config,
        );
        expect(supportedCopy.content).toContain("发起上游取消");

        const pauseCopy = resolveCanvasTaskCancelDialogCopy(
            { type: "canvas_video", status: "succeeded", provider: "beeftv", model: "beeftv::happywan", outcome: { phase: "fetching", regenerate: "blocked", reason: "result_fetching" } },
            config,
        );
        expect(pauseCopy.title).toBe("暂停下载结果？");

        const stopRetrieveCopy = resolveCanvasTaskCancelDialogCopy(
            { type: "canvas_video", status: "failed", provider: "beeftv", model: "beeftv::happywan", outcome: { phase: "retrievable", regenerate: "blocked", reason: "provider_result_pending" } },
            config,
        );
        expect(stopRetrieveCopy.title).toBe("停止自动取回？");
    });
});
