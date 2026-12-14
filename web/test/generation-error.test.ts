import referenceVideoErrors from "./fixtures/reference-video-errors.json";
import { describe, expect, test } from "bun:test";
import { ApiError } from "../src/services/api/request";
import { sanitizeProviderText } from "../src/lib/generation-error-classifiers";
import { redactLocalPaths } from "../src/lib/local-path-redaction";

test("reference transport admission identifies blocked inputs and survives persisted display", () => {
    const message = "当前渠道需要在线素材链接：参考图片 2、参考视频 1无法直接读取。请替换为可访问的 HTTPS 链接，或切换支持本地素材的渠道";
    const failure = explainGenerationError(new ApiError(message, { status: 400, reason: "reference_media_requires_url" }));
    expect(failure.category).toBe("invalid_params");
    expect(failure.message).toContain("参考图片 2、参考视频 1");
    expect(failure.action).toContain("HTTPS");
    expect(failure.blockAutomaticRetry).toBe(true);
    expect(explainGenerationError(failure.message).reason).toBe(failure.reason);
});

test("Windows socket disconnects explain saved historical errors without exposing network details", () => {
    for (const detail of ["An existing connection was forcibly closed by the remote host.", "An established connection was aborted by the software in your host machine."]) {
        const failure = explainGenerationError(`Get "https://private.example/task?token=secret": read tcp: wsarecv: ${detail}`);
        expect(failure.category).toBe("network");
        expect(failure.message).not.toMatch(/wsarecv|secret|private\.example/);
    }
});

test("local task persistence errors keep their cause through API and saved details", () => {
    const error = new ApiError("本地任务保存失败，尚未提交生成", { status: 500, reason: "local_storage_failed" });
    const result = explainGenerationError(error);
    expect(result.category).toBe("local_storage");
    expect(result.message).toContain("尚未提交生成");
    expect(result.message).not.toContain("模型不接受");
    expect(result.blockAutomaticRetry).toBe(true);
    expect(explainGenerationError(result.message).category).toBe("local_storage");
    const diagnostics = formatGenerationDiagnostics(result);
    expect(diagnostics).toContain("类别：local_storage");
    expect(diagnostics).toContain("错误来源：本地任务存储");
    expect(diagnostics).toContain("尚未提交生成");
});

test("local API quota keeps the actual capacity error instead of channel permissions", () => {
    const result = explainGenerationError(new ApiError("账号任务历史已达到 100 条上限", {status: 403, code: 40301, reason: "quota_exceeded"}));
    expect(result.category).toBe("quota_limit");
    expect(result.reason).toContain("100 条上限");
    expect(result.action).toContain("清理");
    expect(result.message).not.toMatch(/权限|供应商|账单/);
    expect(result.blockAutomaticRetry).toBe(true);
});
import audioErrorContract from "../../fixtures/reference-audio-errors.json";

test("local database failures never blame model parameters", () => {
    for (const message of ["table tasks has no column named failure_diagnostics", "no such column: failure_diagnostics", "no such table: tasks", "database is locked", "attempt to write a readonly database", "disk I/O error", "UNIQUE constraint failed: tasks.id", "NOT NULL constraint failed: tasks.type", "CHECK constraint failed: task_status", "FOREIGN KEY constraint failed"]) {
        for (const input of [message, new Error(message), { status: 400, code: 400, reason: "invalid_argument", message }, { status: 500, data: { error: { code: "invalid_argument", message } } }]) {
            const failure = explainGenerationError(input);
            expect(failure.category).toBe("local_storage");
            expect(failure.reason).toContain("数据库");
            expect(failure.message).not.toContain("failure_diagnostics");
            expect(failure.retryable).toBe(false);
            expect(failure.blockAutomaticRetry).toBe(true);
            expect(explainGenerationError({ code: failure.category, message: failure.message }).category).toBe("local_storage");
        }
    }
});

test("database classification preserves provider parameters and stable codes", () => {
    for (const prompt of ["UNIQUE constraint failed: tasks.id", "NOT NULL constraint failed: tasks.type", "CHECK constraint failed: task_status", "FOREIGN KEY constraint failed"]) {
        expect(explainGenerationError({ error: { code: "invalid_parameter", message: "invalid size" }, prompt }).category).toBe("invalid_params");
    }
    for (const input of [{ error: { code: "invalid_parameter", message: "invalid size" }, prompt: "table tasks has no column named failure_diagnostics" }, { error: { code: "invalid_parameter", message: "invalid size" } }]) {
        expect(explainGenerationError(input).category).toBe("invalid_params");
    }
    expect(explainGenerationError({ status: 500, data: { code: "local_storage", message: "" } }).category).toBe("local_storage");
});

test("canvas save conflicts are not vendor parameter failures", () => {
    const saveConflict = new ApiError("云端画布已有更新，已停止覆盖；请保留本地草稿并加载最新版本", { status: 409, reason: "conflict" });
    const explained = explainGenerationError(saveConflict);
    expect(explained.category).toBe("canvas_conflict");
    expect(explained.action).toContain("不要重新生成");
    expect(explained.message).not.toContain("模型不接受");
    expect(explainGenerationError(explained.message).category).toBe("canvas_conflict");

    expect(explainGenerationError(new ApiError("保存失败", { status: 409, reason: "stale_revision" })).category).toBe("canvas_conflict");
    expect(explainGenerationError({ code: "canvas_conflict", message: "生成结果已保留，但画布有版本冲突。请先使用画布最新版本，再重新加载资源，不要重新生成。" }).category).toBe("canvas_conflict");
    expect(explainGenerationError(new Error("画布有未处理的外部改动，本次未提交")).category).toBe("canvas_conflict");
});

test("image receipt states never invite automatic paid regeneration", () => {
    for (const code of ["image_result_unknown", "image_submission_pending", "image_result_expired", "image_result_unavailable", "idempotency_conflict"]) {
        const failure = explainGenerationError({ status: 409, data: { error: { code, message: "" } } });
        expect(failure.category).toBe("submission_uncertain");
        expect(failure.blockAutomaticRetry).toBe(true);
        expect(failure.retryable).toBe(false);
    }
});

test("whole request limits retain actionable copy after persistence", () => {
    for (const body of ["", "<html>413 Request Entity Too Large</html>"]) expect(explainGenerationError({ status: 413, data: body }).reason).toContain("整次请求");
    for (const raw of ["video request body is too large", "video request body exceeds the 64 MiB request limit; use public media URLs instead of inline base64", { error: { code: "video_request_body_too_large", message: "" } }]) {
        const failure = explainGenerationError(raw);
        for (const got of [failure, explainGenerationError({ code: failure.category, message: `${failure.reason}。${failure.action}。` })]) {
            expect(got.category).toBe("input_too_large");
            expect(got.reason).toContain("整次请求");
            expect(got.action).toContain("素材链接");
            expect(got.retryable).toBe(false);
        }
    }
});

test("actual persisted task output contract renders identically in the frontend", () => {
    for (const fixture of audioErrorContract) {
        // Backend app test writes the corresponding upstream failure through the
        // real terminal coordinator and DB, then asserts this exact list payload.
        const error = `${fixture.display}。排查编号：请求 req_reference_audio_123。`;
        const result = explainGenerationError({ code: "invalid_params", message: error });
        expect(result.message).toBe(error);
        expect(result.category).toBe("invalid_params");
        expect(result.requestId).toBe("req_reference_audio_123");
        expect(result.blockAutomaticRetry).toBe(true);
    }
});

describe("measured reference audio API errors", () => {
    const requestId = "202609270829245377912978268d9d6USz1NP3R";
    const cases = [
        ["reference audio 2 is 0.900 seconds; use audio between 2 and 15 seconds", ["第 2 段", "0.900 秒", "2–15 秒", "裁剪"]],
        ["reference audio 1 is 31.250 seconds; use audio between 2 and 30 seconds", ["第 1 段", "31.250 秒", "2–30 秒", "更换"]],
        ["reference audio is 35.500 seconds in total; this model accepts at most 30 seconds of reference audio", ["总时长", "35.500 秒", "30 秒", "减少"]],
        ["reference audio 3: could not download reference audio within the allowed time and URL policy", ["第 3 段", "无法下载", "重新上传", "公开访问"]],
        ["reference audio 2: reference audio duration could not be measured: invalid WAV audio", ["第 2 段", "格式或时长无法读取", "MP3", "WAV"]],
        ["reference audio 1: reference audio duration could not be measured: the media contains no readable audio track", ["第 1 段", "音轨", "重新导出"]],
        ["reference audio 1 exceeds the model's 15728640 byte limit", ["第 1 段", "文件过大", "压缩"]],
        ["reference audio 1 requires a public HTTPS URL", ["第 1 段", "无法下载", "公开访问"]],
        ["reference audio 2: reference audio download returned HTTP 403", ["第 2 段", "无法下载", "重新上传"]],
        ["reference audio 2: reference audio could not be downloaded completely within the allowed time", ["第 2 段", "无法下载", "重新上传"]],
        ["reference audio 2: reference audio must be at most 15 MiB", ["第 2 段", "文件过大", "压缩"]],
        ["reference audio 2: reference audio URL is not allowed", ["第 2 段", "无法下载", "公开访问"]],
    ] as const;
    for (const [message, fragments] of cases) {
        test(`HTTP, gateway wrapper and persisted details: ${message}`, () => {
            const body = { error: { code: "invalid_reference_audio", type: "invalid_request_error", message }, request_id: requestId };
            for (const input of [{ response: { status: 400, data: body } }, `接口请求失败：${JSON.stringify(body)} (request id: ${requestId})`]) {
                const first = explainGenerationError(input);
                const metadata = generationFailureMetadata(input, "test prompt");
                const persisted = explainGenerationError({ code: metadata.generationErrorCode, message: metadata.errorDetails });
                for (const failure of [first, persisted]) {
                    expect(failure.category).toBe("invalid_params");
                    expect(failure.retryable).toBe(false);
                    expect(failure.blockAutomaticRetry).toBe(true);
                    expect(failure.requestId).toBe(requestId);
                    for (const fragment of fragments) expect(failure.message).toContain(fragment);
                }
            }
        });
    }
    test("unknown validation detail is actionable without reflecting secrets", () => {
        const failure = explainGenerationError({ status: 400, data: { error: { code: "invalid_reference_audio", message: "private detail https://secret.test/audio?token=abc prompt=private_words" }, request_id: requestId } });
        expect(failure.message).toContain("检查参考音频");
        expect(failure.message).not.toMatch(/secret|private|token/);
        expect(failure.requestId).toBe(requestId);
        expect(failure.blockAutomaticRetry).toBe(true);
        const badWav = explainGenerationError({ status: 400, data: { error: { code: "invalid_reference_audio", message: "reference audio 2: reference audio duration could not be measured: invalid WAV audio" }, request_id: requestId } });
        expect(badWav.message).not.toContain("M4A");
    });

    test("structured 4xx Chinese upload and reference-count messages pass through with Chinese request IDs", () => {
        const upload400 = explainGenerationError({
            status: 400,
            data: {
                error: {
                    code: "video_reference_upload_invalid",
                    type: "video_reference_upload_invalid",
                    message: "无法识别文件。图片用 PNG、JPEG、WebP、GIF、BMP 或 TIFF。视频用 MP4 或 MOV。音频用 MP3 或 WAV。",
                },
                request_id: requestId,
            },
        });
        expect(upload400.category).toBe("invalid_params");
        expect(upload400.reason).toBe("无法识别文件");
        expect(upload400.action).toContain("音频用 MP3 或 WAV");
        expect(upload400.requestId).toBe(requestId);
        expect(upload400.blockAutomaticRetry).toBe(true);

        const count400 = explainGenerationError(
            `{"error":{"code":"invalid_video_parameters","type":"invalid_request_error","message":"当前模型最多支持 9 个参考图片，请减少参考图片（本次传入 10 个）后再提交 (请求编号: ${requestId})"}}`,
        );
        expect(count400.category).toBe("invalid_params");
        expect(count400.reason).toBe("当前模型最多支持 9 个参考图片");
        expect(count400.action).toBe("请减少参考图片（本次传入 10 个）后再提交");
        expect(count400.requestId).toBe(requestId);
        expect(count400.message).not.toContain("请求编号:");

        const persistedItem = explainGenerationError(`参考音频 1：无法识别文件。图片用 PNG、JPEG、WebP、GIF、BMP 或 TIFF。视频用 MP4 或 MOV。音频用 MP3 或 WAV。排查编号：请求 ${requestId}。`);
        expect(persistedItem.category).toBe("invalid_params");
        expect(persistedItem.reason).toBe("参考音频 1：无法识别文件");
        expect(persistedItem.requestId).toBe(requestId);

        const futureServer = explainGenerationError({
            status: 400,
            data: `{"error":{"code":"invalid_video_parameters","type":"invalid_request_error","message":"当前模型不支持同时传入首尾帧和参考音频，请移除其一后再提交"}} (请求编号: ${requestId})`,
        });
        expect(futureServer.category).toBe("invalid_params");
        const persistedFuture = explainGenerationError(futureServer.message);
        expect(persistedFuture.category).toBe("invalid_params");
        expect(persistedFuture.reason).toBe("当前模型不支持同时传入首尾帧和参考音频");
        expect(persistedFuture.action).toBe("请移除其一后再提交");
        expect(persistedFuture.requestId).toBe(requestId);

        const busy503 = explainGenerationError({
            status: 503,
            data: { error: { code: "invalid_request_error", message: "当前服务繁忙，请稍后再试" } },
        });
        expect(busy503.category).toBe("provider_unavailable");
        expect(busy503.retryable).toBe(true);

        const busy503Type = explainGenerationError({
            status: 503,
            data: { error: { type: "invalid_request_error", code: "custom_gateway_code", message: "当前服务繁忙，请稍后再试" } },
        });
        expect(busy503Type.category).toBe("provider_unavailable");
        expect(busy503Type.retryable).toBe(true);

        expect(explainGenerationError("当前模型服务暂时不可用，请稍后重试").category).not.toBe("invalid_params");
        expect(explainGenerationError("生成失败，请重试").category).not.toBe("invalid_params");
        expect(explainGenerationError("生成失败，请调整后重试").category).not.toBe("invalid_params");
        expect(explainGenerationError("请求频率过高，请调整请求时间后重试").category).not.toBe("invalid_params");
        expect(explainGenerationError("生成结果还没取回。点击「继续取回」可继续下载原结果，不会重新生成。").category).not.toBe("invalid_params");
        expect(explainGenerationError({ status: 400, data: { error: { message: "视频结果下载失败，请稍后重试" } } }).category).toBe("download_failed");
        expect(explainGenerationError({ status: 400, data: { error: { code: "invalid_request_error", message: "视频结果下载失败，请稍后重试" } } }).category).toBe("download_failed");
        expect(explainGenerationError({ status: 400, data: { error: { type: "invalid_request_error", message: "接口没有返回图片" } } }).category).toBe("results_missing");
        expect(explainGenerationError({ status: 400, data: { error: { code: "invalid_request_error", message: "failed to fetch" } } }).category).toBe("network");
        expect(explainGenerationError({ status: 400, data: { error: { type: "invalid_request_error", message: "任务已取消" } } }).category).toBe("cancelled");
        expect(explainGenerationError({ status: 503, data: { error: { code: "invalid_request_error", message: "视频结果下载失败，请稍后重试" } } }).category).toBe("provider_unavailable");
        expect(explainGenerationError({ status: 403, data: { error: { code: "invalid_request_error", message: "failed to fetch" } } }).category).toBe("permission");
        expect(explainGenerationError({ status: 400, data: { error: { code: "invalid_request", message: "视频结果下载失败，请稍后重试" } } }).category).toBe("invalid_params");
        expect(explainGenerationError({ data: { error: { message: "上游服务暂时不可用，请稍后重试" } } }).reason).toContain("上游服务暂时不可用");
        expect(explainGenerationError({ status: 200, data: { error: { message: "上游服务暂时不可用，请稍后重试" } } }).reason).toContain("上游服务暂时不可用");

        const containerPath = explainGenerationError({
            status: 400,
            data: { error: { code: "invalid_video_parameters", message: "读取文件 /app/uploads/customer-secret.png 失败" } },
        });
        expect(containerPath.message).not.toContain("/app/");
        expect(containerPath.message).not.toContain("customer-secret");
        expect(containerPath.message).not.toContain("[路径已隐藏]");
    });
    test("local total limit and combined diagnostic IDs survive persistence", () => {
        const raw = "参考音频总时长为 16.00 秒，当前模型最多支持 15 秒；请裁剪或减少参考音频后再提交";
        const first = explainGenerationError(raw, { taskId: "task_existing_123", providerRequestId: requestId });
        const second = explainGenerationError({ code: first.category, message: first.message });
        expect(second.message).toBe(first.message);
        expect(second.requestId).toBe(requestId);
        expect(second.taskId).toBe("task_existing_123");
        expect(second.message).toContain("16.00 秒");
        expect(second.message).toContain("15 秒");
        expect(second.category).toBe("invalid_params");
        expect(second.blockAutomaticRetry).toBe(true);
    });
});

test("height, aspect, pixel and request-size errors stay human and never leak JSON", () => {
    const height = '{"error":{"code":"400","message":"Height must be between 300px and 6000px","type":"api_error"}} (request id: 202609270829245377912978268d9d6USz1NP3R)';
    const failure = explainGenerationError(height);
    expect(failure.category).toBe("invalid_params");
    expect(failure.action).toContain("300–6000 像素");
    expect(failure.requestId).toBe("202609270829245377912978268d9d6USz1NP3R");
    expect(failure.message).not.toContain("{");
    expect(explainGenerationError({ code: failure.category, message: failure.message }).action).toContain("300–6000 像素");
    expect(explainGenerationError({ code: failure.category, message: failure.message }).category).toBe("invalid_params");
    expect(explainGenerationError({ code: "invalid_parameter", message: "aspect ratio must be between 0.4 and 2.5" }).action).toContain("0.4–2.5");
    expect(explainGenerationError({ code: "invalid_parameter", message: "pixel count must be between 409600 and 8295044" }).reason).toContain("像素总量");
    expect(explainGenerationError({ status: 413, data: { error: { message: "Request entity too large" } } }).reason).toContain("整次请求");
    expect(explainGenerationError({ status: 413, data: { error: { message: "image file too large" } } }).reason).toContain("单个参考文件");
    const persisted = explainGenerationError("第 1 张参考图高度为 200 像素，需要 300–6000 像素；请调整尺寸或更换后再提交");
    expect(persisted.reason).toContain("第 1 张");
    expect(persisted.category).toBe("invalid_params");
});

test("gateway JSON suffix retains reference duration advice and request id", () => {
    const raw = '{"error":{"code":"400","message":"素材转换失败: Duration must be between 1.8s and 30.2s.","type":"api_error"}} (request id: 202609270829245377912978268d9d6USz1NP3R)';
    const failure = explainGenerationError(raw);
    expect(failure.category).toBe("invalid_params");
    expect(failure.reason).toBe("参考素材时长不符合模型要求");
    expect(failure.action).toContain("1.8–30.2 秒");
    expect(failure.requestId).toBe("202609270829245377912978268d9d6USz1NP3R");
    expect(failure.blockAutomaticRetry).toBe(true);
    expect(explainGenerationError({ code: "video_submission_unknown", task_id: "task-known-123" }).uncertain).toBe(true);
});

import {
    explainGenerationError,
    formatGenerationDiagnostics,
    formatUpstreamFailureDetail,
    GENERATION_ERROR_CATEGORIES,
    generationErrorMessage,
    generationFailureMetadata,
    generationInputFingerprint,
    isContentModerationError,
    shouldBlockAutomaticRetry,
    unchangedModeratedPrompt,
} from "../src/lib/generation-error";
import { readFetchError, readStatusError } from "../src/services/api/image-response";
import { ChannelResponseError, normalizeChannelFailure } from "../src/services/api/channel-transport";
import { AxiosError } from "axios";
import gatewayCodes from "../../fixtures/generation-error-codes.json";

describe("generation error classification", () => {
    test("all declared gateway error codes match the shared backend contract", () => {
        expect(Object.keys(gatewayCodes)).toHaveLength(59);
        for (const [code, category] of Object.entries(gatewayCodes)) {
            if (!(GENERATION_ERROR_CATEGORIES as readonly string[]).includes(code)) {
                expect(explainGenerationError({ code, message: "opaque provider message" }).category).toBe(category);
            }
            expect(explainGenerationError({ status: 400, data: { error: { code } } }).category).toBe(category);
        }
    });
    test("canonical categories survive persistence and structured codes without HTTP", () => {
        for (const code of ["moderation_reference", "moderation_output", "quota_user", "invalid_params", "download_failed"] as const) {
            const failure = explainGenerationError({ code, message: explainGenerationError({ code }).message });
            expect(failure.category).toBe(code);
        }
        expect(explainGenerationError({ code: "insufficient_user_quota" }).action).toContain("余额");
        expect(explainGenerationError({ code: "no_available_channel" }).category).toBe("provider_unavailable");
        expect(explainGenerationError({ code: "channel:invalid_key" }).category).toBe("provider_unavailable");
        expect(explainGenerationError({ status: 405, message: "405 Method Not Allowed" }).category).toBe("model_missing");
        expect(explainGenerationError({ status: 501, message: "Not Implemented" }).category).toBe("model_missing");
    });

    test("copy diagnostics validates context at the final boundary", () => {
        const failure = explainGenerationError({ code: "invalid_api_key" });
        expect(failure.providerCode).toBe("invalid_api_key");
        const copied = formatGenerationDiagnostics(failure, {
            taskId: "https://private.example/?token=PRIVATE",
            providerRequestId: "secret-PRIVATE",
            model: "Authorization: Bearer PRIVATE",
            createdAt: "Cookie: session=PRIVATE",
        });
        expect(copied).not.toContain("PRIVATE");
        expect(copied).not.toContain("https://");
    });

    test("ambiguous moderation and structured prompt echoes do not invent a cause", () => {
        const text = "Your prompt or reference image was blocked by the content safety policy.";
        expect(explainGenerationError(text).reason).toContain("提示词或参考素材");
        expect(explainGenerationError({ error: { message: text } }).reason).toContain("提示词或参考素材");
        expect(explainGenerationError({ error: { code: "novel_error" }, prompt: "blocked by content safety policy" }).moderation).toBe(false);
        expect(explainGenerationError({ error: { message: "opaque prompt=blocked by content safety policy" } }).moderation).toBe(false);
    });

    test("HTTP fallback survives HTML and nested Axios responses", () => {
        expect(explainGenerationError({ status: 402, data: "<html>private</html>" }).category).toBe("quota_unknown");
        expect(explainGenerationError({ status: 429, data: "<html>private</html>" }).category).toBe("throttled");
        expect(explainGenerationError({ response: { status: 429, data: { error: { code: "insufficient_user_quota" } } } }).category).toBe("quota_user");
    });

    test("spaced credentials and arbitrary prompt text are never echoed", () => {
        for (const suffix of ["Authorization: Bearer PRIVATE VALUE", "Cookie: session=PRIVATE", "api_key = PRIVATE", "prompt = PRIVATE WORDS"]) {
            expect(generationErrorMessage(`操作失败 ${suffix}`)).not.toContain("PRIVATE");
        }
    });

    test("credential tails are removed after diagnostic prose, including multiline values", () => {
        const labels = ["Authorization", "Proxy-Authorization", "Cookie", "Set-Cookie", "api_key", "AWS access key id", "client secret", "password", '"refresh_token"'];
        for (const prefix of ["", "操作失败 ", "provider failed: "]) {
            for (const label of labels) {
                for (const separator of [": ", " = ", "："]) {
                    expect(sanitizeProviderText(`${prefix}${label}${separator}PRIVATE VALUE\nPRIVATE CONTINUATION`)).toBe(prefix.trim());
                }
            }
        }
    });

    test("only proven parameter limits are quoted", () => {
        expect(explainGenerationError({ code: "invalid_parameter", message: "duration must be between 2 and 10 seconds" }).action).toContain("2–10 秒");
        expect(explainGenerationError({ code: "invalid_parameter", message: "duration invalid" }).action).not.toContain("秒");
        expect(explainGenerationError({ code: "invalid_parameter", message: "prompt=duration must be between 2 and 10 seconds" }).action).not.toContain("2–10");
    });

    test("same reference identity with replaced content unlocks moderation retry", () => {
        const metadata = generationFailureMetadata({ code: "prompt_blocked" }, "p", [{ id: "ref1", storageKey: "old.png" }]);
        expect(unchangedModeratedPrompt(metadata, "p", [{ id: "ref1", storageKey: "new.png" }])).toBe(false);
    });

    test("unsafe same-input bulk retries are blocked", () => {
        for (const code of ["invalid_params", "auth", "quota_user", "timeout", "submission_uncertain", "download_failed", "results_missing", "unknown"]) {
            expect(shouldBlockAutomaticRetry({ code })).toBe(true);
        }
        expect(shouldBlockAutomaticRetry({ code: "throttled" })).toBe(false);
    });
    test("openai json keeps structured invalid params", () => {
        const explained = explainGenerationError({
            status: 400,
            data: { error: { message: "Invalid size", type: "invalid_request_error", param: "size", code: "invalid_request" }, request_id: "req_abc123" },
        });
        expect(explained.category).toBe("invalid_params");
        expect(explained.message).toContain("参数");
        expect(explained.requestId).toBe("req_abc123");
    });

    test("gemini json uses status over http 400", () => {
        const explained = explainGenerationError({
            status: 400,
            data: { error: { code: 400, message: "API key not valid", status: "UNAUTHENTICATED" } },
        });
        expect(explained.category).toBe("auth");
        expect(explained.message).toContain("鉴权");
    });

    test("dashscope url error is inaccessible media", () => {
        const explained = explainGenerationError({
            status: 400,
            data: { code: "InvalidParameter", message: "url error, please check url！", request_id: "req-dash-1" },
        });
        expect(explained.category).toBe("input_inaccessible");
    });

    test("newapi length error is context too long", () => {
        const explained = explainGenerationError({
            status: 200,
            data: { code: "RequestParameterIsWrong", data: null, msg: "参数: prompt 的长度: 23142 大于最大长度 10000" },
        });
        expect(explained.category).toBe("context_too_long");
    });

    test("http 402 without body is unknown billing", () => {
        const explained = explainGenerationError({ status: 402, message: "模型服务请求失败" });
        expect(explained.category).toBe("quota_unknown");
        expect(explained.message).toContain("计费或额度");
        expect(explained.message).not.toContain("余额");
        expect(explained.message).not.toContain("退还");
    });

    test("http 451 safety body is moderation", () => {
        const explained = explainGenerationError({
            status: 451,
            data: "Your prompt or reference image was blocked by the content safety policy. Please adjust your prompt or reference image and try again.",
        });
        expect(explained.moderation).toBe(true);
        expect(explained.message).toContain("内容安全审核");
        expect(explained.blockAutomaticRetry).toBe(true);
    });

    test("http 451 alone is not safety", () => {
        const explained = explainGenerationError({ status: 451, message: "Unavailable For Legal Reasons" });
        expect(explained.moderation).toBe(false);
    });

    test("429 quota vs rate", () => {
        expect(explainGenerationError({ status: 429, data: { error: { code: "insufficient_quota", message: "You exceeded your current quota" } } }).category).toBe("quota_unknown");
        expect(explainGenerationError({ status: 429, data: { error: { code: "rate_limit_exceeded", message: "Rate limit reached" } } }).category).toBe("throttled");
        expect(explainGenerationError({ status: 429 }).category).toBe("throttled");
    });

    test("same status different causes", () => {
        expect(explainGenerationError({ status: 400, data: { error: { code: "content_policy_violation", message: "blocked" } } }).moderation).toBe(true);
        expect(explainGenerationError({ status: 400, data: { error: { code: "invalid_request", message: "bad size" } } }).category).toBe("invalid_params");
    });

    test("wrapped string errors still parse json", () => {
        const raw = '接口请求失败：{"error":{"message":"Your prompt or reference image was blocked by the content safety policy.","code":"content_policy_violation"}}';
        expect(explainGenerationError(raw).moderation).toBe(true);
    });

    test("nonjson html does not leak", () => {
        const explained = explainGenerationError({ status: 502, data: "<!DOCTYPE html><html><body>nginx 502 api-key=secret</body></html>" });
        expect(explained.category).toBe("provider_unavailable");
        expect(explained.message).not.toContain("nginx");
        expect(explained.message).not.toContain("secret");
        expect(explained.message).not.toContain("<html");
    });

    test("malicious credential url and prompt are stripped", () => {
        const explained = explainGenerationError({
            status: 400,
            data: { error: { message: "blocked by content policy prompt=secret-words api-key=sk-live-secret https://cdn.example.com/file?signature=abc", code: "content_policy_violation" }, request_id: "secret-trace" },
        });
        expect(explained.message).not.toContain("sk-live-secret");
        expect(explained.message).not.toContain("secret-words");
        expect(explained.message).not.toContain("https://");
        expect(explained.requestId).toBeUndefined();
    });

    test("http urls in transport summaries are stripped without mangling as local paths or dropping trailing causes", () => {
        for (const msg of [
            '本次请求准备失败：Get "https://beeftv.app/v1/models": EOF',
            'Post "https://beeftv.app/v1/media/tasks": connection reset by peer',
            'Put "https://storage.example.com/media/uploads/part1?X-Amz-Signature=secret": unexpected EOF',
        ]) {
            const text = formatGenerationDiagnostics(explainGenerationError({ code: "request_not_sent" }), {
                failureDiagnostics: {
                    source: "local_network",
                    summary: msg,
                },
            });
            expect(text).not.toContain("[路径已隐藏]");
            expect(text).not.toContain("beeftv.app");
            expect(text).not.toContain("secret");
            expect(text).toMatch(/EOF|connection reset by peer/);
        }
    });

    test("numbers in messages are not http codes", () => {
        const explained = explainGenerationError({ data: { error: { message: "task 402 failed internally", code: "internal_error" }, request_id: "req_safe_1" } });
        expect(explained.category).not.toBe("quota_unknown");
    });

    test("unknown fields stay unknown and do not dump json", () => {
        const explained = explainGenerationError({ status: 400, data: { error: { mystery: true, trace: "private" } } });
        expect(explained.category).toBe("invalid_params");
        expect(explained.message).not.toContain("private");
        expect(explained.message).not.toContain("mystery");
    });

    test("2xx business error still classifies", () => {
        expect(explainGenerationError({ status: 200, data: { code: "sensitive_words_detected", message: "prompt rejected" } }).moderation).toBe(true);
    });

    test("async poll download and missing results", () => {
        expect(explainGenerationError("视频结果下载失败（任务 task-1）：模型服务暂时不可用").category).toBe("download_failed");
        expect(shouldBlockAutomaticRetry("视频结果下载失败（任务 task-1）：模型服务暂时不可用")).toBe(true);
        expect(explainGenerationError("接口没有返回图片").category).toBe("results_missing");
        expect(explainGenerationError(new Error("任务失败"), { stage: "submission_unknown" }).category).toBe("submission_uncertain");
        expect(shouldBlockAutomaticRetry("生成失败", "submission_unknown")).toBe(true);
    });

    test("does not promise refunds", () => {
        expect(generationErrorMessage({ status: 400, data: { code: "sensitive_words_detected" } })).not.toContain("退还");
        expect(generationErrorMessage({ status: 400, data: { code: "sensitive_words_detected" } })).not.toContain("积分");
    });

    test("changing reference unlocks moderation retry", () => {
        const metadata = generationFailureMetadata({ status: 400, data: { error: { message: "Your prompt or reference image was blocked by the content safety policy." } } }, "same prompt", [{ id: "ref-1" }]);
        expect(unchangedModeratedPrompt(metadata, "same prompt", [{ id: "ref-1" }])).toBe(true);
        expect(unchangedModeratedPrompt(metadata, "same prompt", [{ id: "ref-2" }])).toBe(false);
        expect(unchangedModeratedPrompt({ generationErrorCode: "moderation_input", errorDetails: "内容安全审核" }, "same prompt", [{ id: "ref-2" }])).toBe(false);
    });

    test("missing fingerprint does not trap the user", () => {
        expect(unchangedModeratedPrompt({ generationErrorCode: "moderation_input", errorDetails: "内容安全审核" }, "prompt")).toBe(false);
    });

    test("input fingerprint changes with references", () => {
        expect(generationInputFingerprint("p", [{ id: "a" }])).not.toBe(generationInputFingerprint("p", [{ id: "b" }]));
    });

    test("diagnostics copy is safe", () => {
        const explanation = explainGenerationError({ status: 400, data: { error: { code: "invalid_request", message: "bad" } }, message: "bad" }, { taskId: "task_safe_1", model: "demo-model" });
        const text = formatGenerationDiagnostics(explanation, { taskId: "task_safe_1", model: "demo-model", createdAt: "2026-09-26T00:00:00.000Z" });
        expect(text).toContain("任务 ID：task_safe_1");
        expect(text).toContain("模型：demo-model");
        expect(text).not.toContain("api-key");
    });

    test("diagnostics use the failed task model and distinguish body size from transmission", () => {
        const text = formatGenerationDiagnostics(explainGenerationError({ code: "request_not_sent" }), {
            model: "beeftv::seedance-2.0-fast",
            failureDiagnostics: {
                source: "unknown",
                input: { model: "minimax-h3", promptChars: 10, imageCount: 3, videoCount: 0, audioCount: 0 },
                requests: [{ operation: "submit", method: "POST", dispatched: false, outcome: "not_dispatched", transportPhase: "tls", transportRoute: "direct", startedAt: "2026-10-15T03:25:27Z", durationMs: 15312, requestBytes: 7557896 }],
            },
        });
        expect(text).toContain("模型：minimax-h3");
        expect(text).not.toContain("seedance");
        expect(text).toContain("请求体大小=7557896（不代表已发送）");
        expect(text).toContain("直连；阶段=TLS 握手");
        expect(text).toContain("请求未发送");
        expect(text).not.toContain("上游任务可能仍在执行");
    });

    test("persisted category is never advertised as an upstream code", () => {
        const explanation = explainGenerationError({ code: "invalid_params", message: "模型不接受当前参数" });
        const text = formatGenerationDiagnostics(explanation, { taskId: "local-task-123", createdAt: "2026-09-30T15:39:21+08:00" });
        expect(text).not.toContain("上游代码：invalid_params");
        expect(text).toContain("错误来源：未记录");
        expect(text).toContain("请求 ID：未记录");
        expect(text).toContain("任务创建时间：2026-09-30T15:39:21+08:00");
    });

    test("diagnostics preserve constraint, request and distinct failure time", () => {
        const text = formatGenerationDiagnostics(explainGenerationError({ code: "invalid_params" }), {
            taskId: "local-task-123", createdAt: "2026-09-30T15:39:21+08:00", completedAt: "2026-09-30T15:40:11+08:00",
            failureDiagnostics: { source: "upstream_http", summary: "size must be 1024x1024", providerCode: "invalid_size", httpStatus: 400, requestId: "req-123456", param: "size", stage: "正在生成", capturedAt: "2026-09-30T15:40:10+08:00" },
        });
        for (const expected of ["上游代码：invalid_size", "HTTP 状态：400", "请求 ID：req-123456", "参数：size", "错误摘要：size must be 1024x1024", "错误记录时间：2026-09-30T15:40:10+08:00", "任务结束时间：2026-09-30T15:40:11+08:00"]) expect(text).toContain(expected);
    });

    test("copied diagnostic evidence is sanitized again", () => {
        const text = formatGenerationDiagnostics(explainGenerationError("failed"), { failureDiagnostics: {
            source: "local_validation", summary: "cannot read C:\\Users\\PRIVATE\\image.png https://host/file?token=PRIVATE Authorization: Bearer PRIVATE multi word",
            providerCode: "invalid_params", requestId: "secret-PRIVATE", stage: "prompt=PRIVATE", capturedAt: "Cookie: PRIVATE",
        } });
        expect(text).toContain("错误来源：本地参数校验");
        expect(text).not.toContain("PRIVATE");
        expect(text).not.toContain("上游代码");
    });

    test("reference upload diagnostics identify storage and the failing asset", () => {
        const failure = explainGenerationError({ code: "reference_upload_failed", message: "参考素材上传失败，本次尚未开始生成。请检查网络或稍后重试。" });
        expect(failure.blockAutomaticRetry).toBe(true);
        expect(failure.blockManualRetry).toBe(false);
        const text = formatGenerationDiagnostics(failure, { failureDiagnostics: {
            source: "reference_upload", summary: "参考图 2 上传文件失败：HTTP 403 SignatureDoesNotMatch", providerCode: "SignatureDoesNotMatch", httpStatus: 403,
            requests: [{ operation: "reference_put", method: "PUT", dispatched: true, outcome: "http_error", httpStatus: 403, startedAt: "2026-10-19T03:00:00Z", durationMs: 123, summary: "参考图 2 上传文件失败" }],
        } });
        expect(text).toContain("错误来源：参考素材上传");
        expect(text).toContain("存储返回代码：SignatureDoesNotMatch");
        expect(text).toContain("请求 1：上传素材文件");
        expect(text).toContain("参考图 2");
    });

    test("copied original-task DNS failure identifies local network and query stage", () => {
        const text = formatGenerationDiagnostics(explainGenerationError("模型服务域名解析失败"), { failureDiagnostics: {
            source: "local_network", stage: "查询原任务（DNS 解析）", summary: "外部服务域名解析失败",
        } });
        expect(text).toContain("错误来源：本地网络");
        expect(text).toContain("失败阶段：查询原任务（DNS 解析）");
        expect(text).not.toContain("正在连接上游");
        expect(text).not.toContain("上游业务响应");
    });

    test("copied reference failure keeps DNS stage and recovery attempt", () => {
        const text = formatGenerationDiagnostics(explainGenerationError({ code: "reference_upload_failed", message: "参考素材上传失败，本次尚未开始生成。请检查网络或稍后重试。" }), { failureDiagnostics: {
            source: "reference_upload", requests: [{ operation: "reference_put", method: "PUT", dispatched: false, outcome: "not_dispatched", transportPhase: "dns", transportRoute: "direct", startedAt: "2026-10-22T03:00:00Z", durationMs: 123, summary: "参考图 1 上传文件（第 3 次）失败：域名解析失败" }],
        } });
        expect(text).toContain("阶段=DNS 解析");
        expect(text).toContain("第 3 次");
        expect(text).toContain("请求未发送");
        expect(text).not.toContain("上游任务可能仍在执行");
    });

    test("content moderation helper recognizes new categories", () => {
        expect(isContentModerationError({ code: "moderation_input" })).toBe(true);
        expect(isContentModerationError({ code: "moderation_reference" })).toBe(true);
        expect(isContentModerationError({ code: "moderation_output" })).toBe(true);
        expect(isContentModerationError({ code: "sensitive_words_detected" })).toBe(true);
        expect(isContentModerationError({ category: "moderation_input" })).toBe(true);
        expect(isContentModerationError({ code: "quota_user", message: "提示词未通过内容安全审核" })).toBe(false);
        expect(isContentModerationError("提示词未通过内容安全审核")).toBe(false);
        expect(isContentModerationError("上游 HTTP 400")).toBe(false);
    });
});

describe("image transport errors go through the classifier", () => {
    test("readStatusError 402 is unknown billing", () => {
        expect(readStatusError(402, "请求失败")).toContain("计费或额度");
    });

    test("readFetchError classifies json body and strips html", async () => {
        const jsonResponse = new Response(JSON.stringify({ error: { message: "Your prompt or reference image was blocked by the content safety policy.", code: "content_policy_violation" } }), { status: 451 });
        expect(await readFetchError(jsonResponse, "请求失败")).toContain("内容安全审核");
        const htmlResponse = new Response("<!DOCTYPE html><html>secret</html>", { status: 502 });
        const htmlMessage = await readFetchError(htmlResponse, "请求失败");
        expect(htmlMessage).toContain("暂时不可用");
        expect(htmlMessage).not.toContain("secret");
        expect(htmlMessage).not.toContain("<html");
    });
});


test("pixel failure explains actual input and upstream range", () => {
    const raw = explainGenerationError({ error: { code: "400", message: "素材转换失败: Pixel count must be between 407696 and 8295044." } });
    expect(raw.action).toContain("407696–8295044");
    const measured = explainGenerationError("第 1 个参考视频像素总量为 331776（432×768），需要 407696–8295044 像素；请调整尺寸");
    expect(measured.reason).toContain("432×768");
    expect(measured.action).toContain("407696–8295044");
});

test("gateway video preflight failures preserve actionable details", () => {
    for (const item of referenceVideoErrors) {
        const failure = explainGenerationError({ error: { code: "invalid_reference_video", message: item.message }, status: 400 });
        expect(failure.reason).toContain(item.reason);
        expect(failure.action).toContain(item.action);
        expect(explainGenerationError({ code: failure.category, message: `${failure.reason}。${failure.action}` }).action).toContain(item.action);
    }
});

test("reference pixel diagnostic ID is not duplicated", () => {
    const id = "202609290516575609492488268d9d6HqaXq7bq";
    const input = `第 1 个参考视频像素总量为 331776（432×768）。需要 407696–8295044 像素；请调整尺寸。排查编号：请求 ${id}。`;
    const failure = explainGenerationError({ code: "invalid_params", message: input });
    expect(failure.message.split(id).length - 1).toBe(1);
    expect(failure.action).not.toContain(id);
});

test("media details preserve authentication and ignore prompt echoes", () => {
    for (const message of ["asset access denied", "unsupported video codec", "Frame rate must be between 24 and 60."]) {
        const failure = explainGenerationError({error: {code: "invalid_api_key", message}, request_id: "req_media_auth_123"});
        expect(failure.category).toBe("auth");
        expect(failure.requestId).toBe("req_media_auth_123");
    }
    expect(explainGenerationError({error: {code: "unknown", message: "Failure"}, prompt: "unsupported video codec"}).category).toBe("unknown");
});

const BACKEND_IDS = "排查编号：任务 task_abc123 · 请求 req_abc123";
const BACKEND_CASES: Array<{ code: string; reason: string; action: string; moderation?: boolean; uncertain?: boolean }> = [
    { code: "moderation_reference", reason: "第 1 张参考图片疑似包含真人形象，该模型拒绝生成", action: "请检查并更换参考图片后重新生成", moderation: true },
    { code: "quota_user", reason: "当前账号可用额度不足", action: "请检查账号余额，补充额度或调整令牌、套餐额度后重试" },
    { code: "invalid_params", reason: "首尾帧模式的画面比例需跟随首帧", action: "请选择自适应比例后重新生成；如需指定比例，请改用参考生成模式" },
    { code: "invalid_params", reason: "第 2 个参考视频时长为 3.00 秒", action: "请将这段参考视频裁剪或更换为 5–15 秒" },
    { code: "timeout", reason: "图片任务执行超时", action: "请联系支持查询原任务结果，不要立即重新生成", uncertain: true },
    { code: "results_missing", reason: "图片任务已结束，但未返回可用图片", action: "请联系支持核对原任务，不要重复提交", uncertain: true },
    { code: "throttled", reason: "请求过于频繁", action: "请稍后再试" },
    { code: "concurrency", reason: "同时进行的生成已达到并发上限", action: "请等待已有任务完成后再试" },
];
for (const item of BACKEND_CASES) {
    test(`backend task failure ${item.code} uses the structured category: ${item.reason}`, () => {
        const result = explainGenerationError({ code: item.code, message: `${item.reason}。${item.action}。${BACKEND_IDS}。` });
        expect(result.category).toBe(item.code as typeof result.category);
        expect(result.reason).toBe(item.reason);
        expect(result.action).toBe(item.action);
        expect(result.taskId).toBe("task_abc123");
        expect(result.requestId).toBe("req_abc123");
        expect(result.moderation).toBe(Boolean(item.moderation));
        expect(result.uncertain).toBe(Boolean(item.uncertain));
        expect(result.message).toBe(`${item.reason}。${item.action}。${BACKEND_IDS}。`);
    });
}

test("backend task failure category comes from the code, never from the message text", () => {
    const result = explainGenerationError({ code: "invalid_params", message: "额度不足。请检查账号余额。" });
    expect(result.category).toBe("invalid_params");
    expect(result.moderation).toBe(false);
    expect(explainGenerationError({ code: "canvas_conflict", message: "后端不会这样说。请忽略。" }).reason).toBe("生成结果已保留，画布尚未更新");
});

test("third-party gateway channel_excluded and generic invalid_request_error wrapper keep accurate categories", () => {
    const channelBody = {
        error: {
            message: "这个模型的线路已经在这把密钥的「渠道管理」里被全部取消勾选了，所以当前没有可用渠道。请打开这把密钥的「渠道管理」，至少勾上一条线路后再试。 (request id: req.20261101.zB868dI1)",
            type: "invalid_request_error",
            param: "",
            code: "channel_excluded",
        },
    };
    const channelFailure = explainGenerationError({ status: 403, data: channelBody });
    expect(channelFailure.category).toBe("permission");
    expect(channelFailure.providerCode).toBe("channel_excluded");
    expect(channelFailure.requestId).toBe("req.20261101.zB868dI1");
    const persistedChannel = explainGenerationError({ code: channelFailure.category, message: channelFailure.message });
    expect(persistedChannel.category).toBe("permission");
    expect(persistedChannel.reason).toBe(channelFailure.reason);
    expect(persistedChannel.action).toBe(channelFailure.action);
    expect(persistedChannel.requestId).toBe("req.20261101.zB868dI1");

    const opaqueStatuses: Array<[number, string]> = [
        [400, "invalid_params"],
        [402, "quota_unknown"],
        [403, "permission"],
        [413, "input_too_large"],
        [429, "throttled"],
        [451, "unknown"],
        [503, "provider_unavailable"],
    ];
    for (const [status, want] of opaqueStatuses) {
        const got = explainGenerationError({ status, data: { error: { message: "opaque gateway error", type: "invalid_request_error", code: "custom_gateway_code" } } });
        expect(got.category).toBe(want as typeof got.category);
        expect(got.providerCode).toBe("custom_gateway_code");
    }

    for (const status of [400, 402, 403, 413, 429, 451, 503]) {
        const height = explainGenerationError({ status, data: { error: { message: "Height must be between 300px and 6000px", type: "invalid_request_error", code: "custom_gateway_code" } } });
        expect(height.category).toBe("invalid_params");
        expect(height.retryable).toBe(false);
        expect(height.action).toContain("300–6000 像素");
        expect(height.providerCode).toBe("custom_gateway_code");

        const quota = explainGenerationError({ status, data: { error: { message: "Your account quota is exhausted", type: "invalid_request_error", code: "custom_quota_code" } } });
        expect(quota.category).toBe("quota_unknown");
        expect(quota.providerCode).toBe("custom_quota_code");
    }

    const authoritativeType = explainGenerationError(`{"error":{"message":"Your account quota is exhausted (request id: req_inner_123456)","type":"model_capability_not_supported","code":"invalid_request_error"}} (request id: req_outer_654321)`);
    expect(authoritativeType.category).toBe("invalid_params");
    expect(authoritativeType.requestId).toBe("req_outer_654321");

    for (const rawSummary of [`Put " context deadline exceeded`, `Put "https://storage.example.com/upload?X-Amz-Signature=secret": context deadline exceeded`]) {
        const explained = explainGenerationError({ status: 200, data: { error: { code: "media_generation_failed", message: rawSummary } } });
        expect(explained.summary).toBe("context deadline exceeded");
        expect(explained.summary).not.toContain(`Put "`);
    }
});

test("custom relay failure header overrides local provider-text classification", async () => {
    const data = { error: { code: "content_policy_violation", message: "blocked by content safety policy" } };
    const config = { headers: {} } as never;
    const response = { config, data, status: 429, statusText: "Too Many Requests", headers: { "x-canvas-failure-category": "quota_upstream" } };
    try {
        await normalizeChannelFailure(new AxiosError("rejected", "ERR_BAD_RESPONSE", config, undefined, response));
        throw new Error("normalized a rejected response");
    } catch (error) {
        expect(error).toBeInstanceOf(ChannelResponseError);
        expect((error as ChannelResponseError).category).toBe("quota_upstream");
        const explained = explainGenerationError(error);
        expect(explained.category).toBe("quota_upstream");
        expect(explained.reason).toContain("供应商");
        expect(explained.reason).not.toContain("内容安全");
    }
});

test("lookbehind-free credential and local path redaction preserves exact boundary semantics", () => {
    for (const sample of [
        "invalid: api_key = PRIVATE_VALUE",
        "error:api_key=PRIVATE_VALUE",
        "操作失败 Cookie: session=PRIVATE_VALUE",
        "error: upstream rejected, Authorization: Bearer PRIVATE_VALUE",
    ]) {
        const explained = explainGenerationError({ status: 400, data: { error: { code: "custom_code", message: sample } } });
        expect(explained.summary).not.toContain("PRIVATE_VALUE");
        expect(explained.message).not.toContain("PRIVATE_VALUE");
    }

    for (const pathSample of [
        'open "C:\\Users\\alice\\a.png" and "D:\\tmp\\b.png"',
        "cannot read C:\\secret\\a.png:D:\\secret\\b.png",
        "file:///Users/alice/secret.png",
        "failed at /Users/alice/secret.png",
        "failed at /internal/secret/path",
    ]) {
        const explained = explainGenerationError({ status: 400, data: { error: { code: "custom_code", message: pathSample } } });
        expect(explained.summary).toBe("");
        expect(explained.message).not.toContain("secret");
        expect(explained.message).not.toContain("alice");
    }

    const fileUrlPrefix = explainGenerationError({ status: 400, data: { error: { code: "custom_code", message: "file:///Users/alice/secret.png failed" } } });
    expect(fileUrlPrefix.summary).toBe("failed");
    expect(fileUrlPrefix.message).not.toContain("alice");
    expect(fileUrlPrefix.message).not.toContain("secret");

    const versionedPath = explainGenerationError({ status: 400, data: { error: { code: "custom_code", message: "unsupported route /v1/videos" } } });
    expect(versionedPath.summary).toBe("unsupported route /v1/videos");

    const ratioText = explainGenerationError({ status: 400, data: { error: { code: "custom_code", message: "invalid ratio 16/9/crop" } } });
    expect(ratioText.summary).toBe("invalid ratio 16/9/crop");

    expect(redactLocalPaths("/home/a:/private/b", "[路径已隐藏]")).toBe("[路径已隐藏]:[路径已隐藏]");
    expect(redactLocalPaths("C:\\\\A_.B", "[路径已隐藏]")).toBe("[路径已隐藏]");
    expect(redactLocalPaths("open C:/Users/alice/img.png: denied", "[路径已隐藏]")).toBe("open [路径已隐藏]: denied");
    expect(redactLocalPaths("open \\\\server\\share\\secret.png: denied", "[路径已隐藏]")).toBe("open [路径已隐藏]: denied");
    expect(redactLocalPaths("GET /workspace/bootstrap", "[路径已隐藏]")).toBe("GET /workspace/bootstrap");
    expect(redactLocalPaths(`GET${" ".repeat(20)}/workspace/bootstrap`, "[路径已隐藏]")).toBe(`GET${" ".repeat(20)}/workspace/bootstrap`);
    expect(redactLocalPaths(`aGET${" ".repeat(12)}/workspace/bootstrap`, "[路径已隐藏]")).toBe(`aGET${" ".repeat(12)}[路径已隐藏]`);
    expect(redactLocalPaths("open /workspace/bootstrap: permission denied", "[路径已隐藏]")).toBe("open [路径已隐藏]: permission denied");
    expect(redactLocalPaths("open /workspace/secret/key.json: denied", "[路径已隐藏]")).toBe("open [路径已隐藏]: denied");
    expect(redactLocalPaths("prefixfile:///Applications/BeefTV.app/a.js", "[路径已隐藏]")).toBe("prefix[路径已隐藏]");
    expect(redactLocalPaths("open https://example.com/app/v1 and /opt/secret/file", "[路径已隐藏]")).toBe(
        "open https://example.com/app/v1 and [路径已隐藏]",
    );
});

test("explains backend structured S3/COS storage rejection codes intact without leaking credentials", () => {
    const cases: Array<{ status: string; code: string; backendMessage: string; expectedHint: string }> = [
        {
            status: "403",
            code: "AccessDenied",
            backendMessage: "对象存储拒绝上传（HTTP 403，AccessDenied），本次尚未开始生成。请检查存储桶访问权限（推荐公有读私有写）以及子账号/CAM 是否具备写入与删除权限。",
            expectedHint: "公有读私有写",
        },
        {
            status: "403",
            code: "SignatureDoesNotMatch",
            backendMessage: "对象存储签名校验失败（HTTP 403，SignatureDoesNotMatch），本次尚未开始生成。请检查 Secret Access Key、区域代码（如 ap-guangzhou / auto）及本机系统时间后重试。",
            expectedHint: "Secret Access Key",
        },
        {
            status: "403",
            code: "InvalidAccessKeyId",
            backendMessage: "对象存储密钥无效（HTTP 403，InvalidAccessKeyId），本次尚未开始生成。请检查 Access Key ID（腾讯云 COS 为 SecretId）后重试。",
            expectedHint: "SecretId",
        },
        {
            status: "404",
            code: "NoSuchBucket",
            backendMessage: "找不到指定的对象存储桶（HTTP 404，NoSuchBucket），本次尚未开始生成。请检查存储桶名称（腾讯云 COS 须含 -APPID 后缀）与区域端点是否一致后重试。",
            expectedHint: "-APPID",
        },
        {
            status: "400",
            code: "InvalidBucketName",
            backendMessage: "找不到指定的对象存储桶（HTTP 400，InvalidBucketName），本次尚未开始生成。请检查存储桶名称（腾讯云 COS 须含 -APPID 后缀）与区域端点是否一致后重试。",
            expectedHint: "-APPID",
        },
        {
            status: "403",
            code: "RequestTimeTooSkewed",
            backendMessage: "对象存储拒绝上传（HTTP 403，RequestTimeTooSkewed），本次尚未开始生成。请校准本机系统时间后重试。",
            expectedHint: "系统时间",
        },
        {
            status: "400",
            code: "AuthorizationHeaderMalformed",
            backendMessage: "对象存储区域或端点不匹配（HTTP 400，AuthorizationHeaderMalformed），本次尚未开始生成。请核对 S3 端点与区域代码是否一致后重试。",
            expectedHint: "端点与区域代码",
        },
        {
            status: "301",
            code: "PermanentRedirect",
            backendMessage: "对象存储区域或端点不匹配（HTTP 301，PermanentRedirect），本次尚未开始生成。请核对 S3 端点与区域代码是否一致后重试。",
            expectedHint: "端点与区域代码",
        },
        {
            status: "403",
            code: "",
            backendMessage: "对象存储拒绝上传（HTTP 403），本次尚未开始生成。请检查访问密钥、存储桶名称（腾讯云 COS 须含 -APPID）、区域及存储桶/子账号写入权限。",
            expectedHint: "-APPID",
        },
        {
            status: "500",
            code: "",
            backendMessage: "对象存储拒绝上传（HTTP 500），本次尚未开始生成。请检查对象存储端点、区域、访问密钥与存储桶权限后重试。",
            expectedHint: "对象存储端点",
        },
    ];

    for (const tc of cases) {
        // Structured backend task failure path trusts backend-persisted reference_upload_failed code directly.
        const structured = explainGenerationError({ code: "reference_upload_failed", message: tc.backendMessage });
        expect(structured.category).toBe("reference_upload_failed");
        if (tc.code) expect(structured.message).toContain(tc.code);
        expect(structured.message).toContain(`HTTP ${tc.status}`);
        expect(structured.message).toContain(tc.expectedHint);
        expect(structured.message).not.toContain("参考素材已上传，但公网地址无法读取");
        expect(structured.uncertain).toBe(false);
        expect(structured.blockAutomaticRetry).toBe(true);
        expect(structured.blockManualRetry).toBe(false);
        expect(formatUpstreamFailureDetail(structured)).toBe("");

        // Legacy persisted rows saved with provider_unavailable before reference_upload_failed still keep S3/COS codes intact.
        const legacyPersisted = explainGenerationError({ code: "provider_unavailable", message: tc.backendMessage });
        expect(legacyPersisted.category).toBe("provider_unavailable");
        if (tc.code) expect(legacyPersisted.message).toContain(tc.code);
        expect(legacyPersisted.message).toContain(`HTTP ${tc.status}`);
        expect(legacyPersisted.message).toContain("本次尚未开始生成");
        expect(legacyPersisted.message).toContain(tc.expectedHint);

        // Copied diagnostics also preserve allowlisted S3/COS codes cleanly.
        const diagnostics = formatGenerationDiagnostics(structured);
        if (tc.code) expect(diagnostics).toContain(tc.code);
        expect(diagnostics).toContain("错误来源：参考素材上传");

        // Untrusted upstream HTTP response echoing code or copy stays submission_uncertain.
        const echoed = explainGenerationError({ status: Number(tc.status), data: { error: { code: "reference_upload_failed", message: tc.backendMessage } } });
        expect(echoed.uncertain).toBe(true);
        expect(echoed.blockManualRetry).toBe(true);
    }

    // Pure-code spoofing without the Chinese unsent marker must also be rejected as submission_uncertain.
    for (const spoofedCode of [
        "image_reference_upload_failed",
        "reference_media_upload_failed",
        "reference_preupload_failed",
        "reference_upload_failed",
    ]) {
        for (const payload of [
            { status: 503, data: { error: { code: spoofedCode, message: "opaque" } } },
            { code: spoofedCode, message: "opaque", status: 503 },
            { error: { code: spoofedCode, message: "opaque" } },
        ]) {
            const spoofed = explainGenerationError(payload);
            expect(spoofed.category).toBe("submission_uncertain");
            expect(spoofed.uncertain).toBe(true);
            expect(spoofed.blockAutomaticRetry).toBe(true);
            expect(spoofed.blockManualRetry).toBe(true);
        }
    }

    // Generic persisted reference_upload_failed copy must NOT be misclassified as post-upload public-read failure.
    const genericPersisted = explainGenerationError({ code: "reference_upload_failed", message: "参考素材上传失败，本次尚未开始生成。请检查对象存储配置和公开读取权限后重试。" });
    expect(genericPersisted.message).toContain("参考素材上传失败，本次尚未开始生成");
    expect(genericPersisted.message).not.toContain("参考素材已上传，但公网地址无法读取");
    expect(genericPersisted.blockManualRetry).toBe(false);

    // Genuine post-upload public-read probe failure stays public-read even if AccessDenied appears.
    const publicRead = explainGenerationError("素材已上传，但公网地址不可读取（HTTP 403，AccessDenied），请检查公开读取设置");
    expect(publicRead.message).toContain("参考素材已上传，但公网地址无法读取");

    // Credential tail, URL, and token redaction must NOT leak secrets even under reference_upload_failed.
    for (const code of ["provider_unavailable", "reference_upload_failed"] as const) {
        const leakedColon = explainGenerationError({ code, message: "InvalidAccessKeyId: AKIAIOSFODNN7EXAMPLE" });
        expect(leakedColon.message).not.toContain("AKIAIOSFODNN7EXAMPLE");
        const leakedEquals = explainGenerationError({ code, message: "InvalidAccessKeyId=AKIAIOSFODNN7EXAMPLE" });
        expect(leakedEquals.message).not.toContain("AKIAIOSFODNN7EXAMPLE");
        const leakedAuthHeader = explainGenerationError({ code, message: "AuthorizationHeaderMalformed=SECRET_VALUE" });
        expect(leakedAuthHeader.message).not.toContain("SECRET_VALUE");
        const leakedSuffixToken = explainGenerationError({ code, message: "对象存储密钥无效（HTTP 403，InvalidAccessKeyId）sk-1234567890abcdef" });
        expect(leakedSuffixToken.message).toContain("InvalidAccessKeyId");
        expect(leakedSuffixToken.message).not.toContain("sk-1234567890abcdef");
        const leakedKeyName = explainGenerationError({ code, message: "上传失败 my_api_key_LEAKED_VALUE" });
        expect(leakedKeyName.message).not.toContain("LEAKED_VALUE");
        const leakedUrl = explainGenerationError({ code, message: "对象存储上传失败 https://bucket.cos.ap-guangzhou.myqcloud.com/a?X-Amz-Signature=SECRET_SIG sk-1234567890abcdef" });
        expect(leakedUrl.message).not.toContain("SECRET_SIG");
        expect(leakedUrl.message).not.toContain("sk-1234567890abcdef");
        expect(leakedUrl.message).not.toContain("myqcloud.com");
    }
});

test("explains Wan 3.0 and Seedream constraints and splits single-sentence server actions", () => {
    const wanDuration = explainGenerationError({
        status: 400,
        data: { error: { code: "InvalidParameter", message: "Duration should be at most 15s, got 16.747s (media[2], url: )" }, request_id: "req_wan3_123" },
    });
    expect(wanDuration.category).toBe("invalid_params");
    expect(wanDuration.reason).toContain("16.7 秒");
    expect(wanDuration.action).toContain("15 秒以内");
    expect(wanDuration.requestId).toBe("req_wan3_123");
    expect(wanDuration.providerCode).toBe("InvalidParameter");

    const wanRes = explainGenerationError("Image resolution must be at least 240x240, got 211x280 (media[1], )");
    expect(wanRes.category).toBe("invalid_params");
    expect(wanRes.reason).toContain("211×280");
    expect(wanRes.reason).toContain("240×240");

    const seedreamPx = explainGenerationError("The parameter `image` specified in the request are not valid: expected the pixel to be at most 36000000px, but received a 4168x10063px image instead");
    expect(seedreamPx.category).toBe("invalid_params");
    expect(seedreamPx.reason).toContain("4168×10063");

    const seedreamSize = explainGenerationError("The request failed because the size of the input image (34.16 MiB) exceeds the limit (30 MiB)");
    expect(seedreamSize.category).toBe("input_too_large");
    expect(seedreamSize.reason).toContain("34.16 MiB");

    const transparentNoAlpha = explainGenerationError("transparent background requires a PNG input: image has no transparent pixel");
    expect(transparentNoAlpha.category).toBe("invalid_params");
    expect(transparentNoAlpha.reason).toContain("包含透明区域");

    const hySecurity = explainGenerationError("generated image hit security rule");
    expect(hySecurity.category).toBe("moderation_output");
    expect(hySecurity.moderation).toBe(true);

    // Regression guards: never let provider constraints override authoritative codes,
    // uncertain submissions, HTML 503 bodies, prompt echoes, or secret-bearing parens.
    const authErr = explainGenerationError({ error: { code: "invalid_api_key", message: "voice id not exist" }, request_id: "req_auth_123" });
    expect(authErr.category).toBe("auth");
    expect(authErr.requestId).toBe("req_auth_123");

    const uncertainErr = explainGenerationError({ error: { code: "provider_submission_unknown", message: "Duration should be at most 15s, got 16.747s" }, task_id: "task_uncertain_1" });
    expect(uncertainErr.category).toBe("submission_uncertain");
    expect(uncertainErr.uncertain).toBe(true);

    const html503 = explainGenerationError({ status: 503, data: "<html><body>voice id not exist</body></html>" });
    expect(html503.category).toBe("provider_unavailable");

    const promptEcho = explainGenerationError({ code: "invalid_parameter", message: "prompt=Duration should be at most 15s, got 16.747s" });
    expect(promptEcho.reason).not.toContain("16.7");

    const secretSize = explainGenerationError("The request failed because the size of the input image (sk-secret12345678 https://internal.example.com/a?token=abc) exceeds the limit (30 MiB)");
    expect(secretSize.message).not.toContain("sk-secret");
    expect(secretSize.message).not.toContain("internal.example.com");

    const serverManaged = explainGenerationError({
        code: "invalid_params",
        message: "第 1 段参考音频（@音频1）时长超出上限（当前约 16.7 秒，上限 15 秒），本次未扣费，请裁剪到 15 秒以内后重试。排查编号：任务 task_wan3_1。",
    });
    expect(serverManaged.category).toBe("invalid_params");
    expect(serverManaged.reason).toBe("第 1 段参考音频（@音频1）时长超出上限（当前约 16.7 秒，上限 15 秒）");
    expect(serverManaged.action).toBe("本次未扣费，请裁剪到 15 秒以内后重试");
    expect(serverManaged.taskId).toBe("task_wan3_1");

    // Must NOT split nouns like "，请求可能仍在服务端执行" into action.
    const timeoutManaged = explainGenerationError({
        code: "timeout",
        message: "上游网关响应超时（HTTP 524），请求可能仍在服务端执行。排查编号：任务 task_524。",
    });
    expect(timeoutManaged.reason).toBe("上游网关响应超时（HTTP 524），请求可能仍在服务端执行");
    expect(timeoutManaged.action).toBe("");
});

test("explains reference upload HTTP 429 without blaming object storage config", () => {
    const structured = explainGenerationError({
        code: "reference_upload_failed",
        message: "当前参考素材上传过于频繁，本次尚未开始生成。请稍等片刻后重试。排查编号：请求 req_429_test。",
    });
    expect(structured.category).toBe("reference_upload_failed");
    expect(structured.reason).toContain("过于频繁");
    expect(structured.action).toBe("请稍等片刻后重试");
    expect(structured.message).not.toContain("对象存储配置");
    expect(structured.blockManualRetry).toBe(false);

    const raw429 = explainGenerationError("参考素材上传失败（HTTP 429）");
    expect(raw429.message).toContain("过于频繁");
    expect(raw429.message).not.toContain("对象存储配置");

    const rawGuard = explainGenerationError("参考素材上传失败：近期上传参考素材较多但未发起生成任务 sk-secret123456");
    expect(rawGuard.message).toContain("未发起生成任务");
    expect(rawGuard.message).not.toContain("对象存储配置");
    expect(rawGuard.message).not.toContain("sk-secret123456");
});

test("BeefTV concurrency and IPM/RPM 429s classify consistently across codes, empty-code text, and ApiError.reason", () => {
    const conc = explainGenerationError({
        status: 429,
        data: { error: { code: "external_api_concurrency_limit_reached", message: "外部 API Key 已达到并发上限，请稍后重试" } },
    });
    expect(conc.category).toBe("concurrency");
    expect(conc.reason).toBe("同时进行的生成已达到并发上限");
    expect(conc.action).toBe("请等待已有任务完成后再试");

    // ApiError-shaped object with status 429 + reason must not be shadowed by generic HTTP 429 throttled.
    const apiErr = explainGenerationError({
        name: "ApiError",
        status: 429,
        reason: "user_concurrency_limit_reached",
        message: "当前账号已达到并发上限，请稍后重试",
    });
    expect(apiErr.category).toBe("concurrency");
    expect(apiErr.reason).toBe("同时进行的生成已达到并发上限");

    // Empty-code OpenAI-compatible 429 messages: concurrency vs IPM/RPM (even containing legacy "调整额度") must not become quota_unknown.
    expect(
        explainGenerationError({
            status: 429,
            data: { error: { code: "", type: "new_api_error", message: "当前账号已达到并发上限，请稍后重试，或联系客服调整并发配额" } },
        }).category,
    ).toBe("concurrency");
    expect(
        explainGenerationError({
            status: 429,
            data: { error: { code: "", type: "new_api_error", message: "External API key concurrency limit reached. Retry later." } },
        }).category,
    ).toBe("concurrency");
    const ipmLegacy = explainGenerationError({
        status: 429,
        data: { error: { code: "", type: "new_api_error", message: "外部 API Key 生图频率已达上限，请 12 秒后重试，或联系客服调整额度" } },
    });
    expect(ipmLegacy.category).toBe("throttled");
    expect(ipmLegacy.retryable).toBe(true);
    const rpmLegacy = explainGenerationError({
        status: 429,
        data: { error: { code: "", type: "new_api_error", message: "外部 API Key 调用频率已达上限，请 12 秒后重试，或联系客服调整额度" } },
    });
    expect(rpmLegacy.category).toBe("throttled");
    expect(rpmLegacy.retryable).toBe(true);
});
