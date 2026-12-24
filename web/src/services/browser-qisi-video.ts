import { combineAbortSignals } from "@/lib/abort-signal";
import { ApiError } from "@/services/api/request";
import { isQisiAPI, QISI_API_CONSOLE_URL } from "@/lib/likeai-service";
import {
    confirmQisiVideo, isQisiVideoOrder, parseVideoBilling, qisiVideoEndpoint, qisiVideoModel, validMilli,
    type QisiVideoBilling,
} from "@/lib/qisi-video";
import { likeAIImageRole, LikeAIRequestError, objectRecord, type LikeAIInput, type LikeAIReference } from "./browser-likeai-client";

const messages: Record<string, string> = {
    credential_invalid: "qisi API 密钥无效或已过期，请在模型配置中更新。",
    credential_required: "请先配置 qisi API 密钥。",
    access_denied: "这个密钥没有使用该视频模型的权限，请核对密钥和分组。",
    insufficient_balance: "qisi API 余额或密钥额度不足，请联系管理员充值或调整密钥额度。",
    approval_changed: "报价已过期或金额发生变化，本次未提交。请重新确认价格。",
    order_conflict: "订单号与原始请求不一致，请先核对原订单。",
    invalid_video: "视频参数或参考图无效，未提交生成。请检查时长、分辨率和素材格式。",
    video_busy: "正在处理其他视频请求，请稍后再提交。",
    price_unavailable: "暂时无法核对视频单价，未提交生成。",
    video_unavailable: "视频服务暂不可用，请稍后再试。",
    order_not_found: "暂未查到原订单，请确认使用的是提交时的 qisi API 密钥。",
};

const hash = async (value: string | Blob) => {
    const bytes = typeof value === "string" ? new TextEncoder().encode(value) : await value.arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
};

async function videoRequest(path: string, key: string, init: RequestInit, fetchImpl: typeof fetch) {
    if (!key.trim() || !/^\/(?:quote|orders(?:\/qv_[a-f0-9]{32})?)$/.test(path)) throw new Error("请检查视频订单号和 qisi API 配置。");
    const headers = new Headers();
    headers.set("Authorization", "Bearer " + key.trim());
    if (typeof init.body === "string") headers.set("Content-Type", "application/json");
    const res = await fetchImpl(qisiVideoEndpoint + path, {
        ...init, credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", redirect: "error", headers,
    });
    const body = objectRecord(await res.json().catch(() => ({})));
    if (!res.ok || body.code !== 200) {
        const code = typeof body.error === "string" && Object.hasOwn(messages, body.error) ? body.error : "";
        const message = messages[code] ?? (res.status === 429 ? "请求过于频繁，请稍后再试。" : "暂时无法连接 qisi API，稍后可核对原订单。");
        throw new LikeAIRequestError(message, Boolean(code && body.code === res.status &&
            [400, 401, 402, 403, 409, 413, 415, 422, 429].includes(res.status) && code !== "order_conflict"), code);
    }
    return objectRecord(body.data);
}

function normalizeReceipt(data: Record<string, unknown>, id: string) {
    const bill = parseVideoBilling({ state: data.billing_status, quoted: data.quoted_milli_yuan, billed: data.billed_milli_yuan });
    const validState = bill?.state === "charged" ? data.status === "completed" : bill?.state === "refunded" ? data.status === "failed"
        : bill?.state === "reserved" && (data.status === "queued" || data.status === "running" || data.status === "review");
    if (!isQisiVideoOrder(id) || data.task_id !== id || !validState) throw new Error("qisi API 订单回执不一致，请稍后核对原订单。");
    const url = new URL(qisiVideoEndpoint + "/orders/" + id + "/video", QISI_API_CONSOLE_URL).href;
    return {
        code: 200, data: {
            task_id: id, status: data.status === "review" ? "running" : data.status,
            videoBilling: bill, review: data.status === "review",
            result: data.status === "completed" ? { videos: [url] } : undefined,
        },
    };
}

export async function queryQisiVideo(id: string, key: string, signal: AbortSignal, fetchImpl: typeof fetch = globalThis.fetch) {
    if (!isQisiVideoOrder(id)) throw new Error("订单编号无效");
    return normalizeReceipt(await videoRequest("/orders/" + id, key, { signal }, fetchImpl), id);
}

// The shared generation client may replay an unknown submission. A declined
// quote or failed preflight is known not to have reached the orders endpoint.
export async function prepareQisiVideoOrder(...args: Parameters<typeof requestVideoApproval>) {
    try {
        return await requestVideoApproval(...args);
    } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
            throw new ApiError("请求已取消", { status: 400, reason: "qisi_video_cancelled", retryable: false });
        }
        throw new ApiError(error instanceof Error ? error.message : "未能获取视频报价，未扣款。", {
            status: 400, reason: "qisi_video_not_submitted", retryable: false,
        });
    }
}

async function requestVideoApproval(
    input: LikeAIInput, operation: string, files: Map<LikeAIReference, Blob> | undefined, key: string, signal?: AbortSignal,
    confirm = confirmQisiVideo, fetchImpl: typeof fetch = globalThis.fetch,
) {
    const model = qisiVideoModel(input.config.model);
    if (!model || !isQisiAPI(input.config.baseUrl) || input.mode !== "video") throw new Error("请选择 qisi API 视频模型。");
    const metadata = input.metadata;
    const options = objectRecord(objectRecord(metadata?.providerOptions)["likeai-video"]);
    const refs = input.referenceImages || [];
    const first = refs.find(ref => likeAIImageRole(input, ref) === "first_frame");
    const last = refs.find(ref => likeAIImageRole(input, ref) === "last_frame");
    const ordered = first ? (last ? [first, last] : [first]) : refs;
    const images = ordered.map(ref => {
        const blob = files?.get(ref);
        if (!blob) throw new Error("请将参考图保存到本机后重试。");
        return blob;
    });
    const orderId = "qv_" + (await hash(operation)).slice(0, 32);
    const duration = Number(options.duration ?? input.config.videoSeconds ?? 4);
    const resolution = String(options.resolution || input.config.vquality || "720p").replace(/^(\d+)$/, "$1p");
    const aspectRatio = String(input.config.size || "adaptive");
    const audio = (objectRecord(options.kwargs).generate_audio ?? input.config.videoGenerateAudio) !== false &&
        (objectRecord(options.kwargs).generate_audio ?? input.config.videoGenerateAudio) !== "false";
    const prompt = input.prompt;
    const spec = {
        order_id: orderId, model: model.id, duration, resolution, aspect_ratio: aspectRatio, generate_audio: audio,
        mode: first ? "frames" : refs.length ? "references" : "text",
        prompt_sha256: await hash(prompt), image_sha256: await Promise.all(images.map(hash)),
    };
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(90_000);
    let data;
    try {
        data = await videoRequest("/quote", key, {
            method: "POST", body: JSON.stringify(spec), signal: signal ? combineAbortSignals([signal, timeout]) : timeout,
        }, fetchImpl);
    } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof LikeAIRequestError) throw error;
        throw new Error("未能取得 qisi API 报价，尚未发起生成。服务首次启动可能稍慢，请稍后重试。");
    }
    const amount = data.amount_milli_yuan;
    const expiresAt = typeof data.expires_at === "number" ? data.expires_at * 1000 : 0;
    if (data.order_id !== orderId || !validMilli(amount) || amount === 0 || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()
        || typeof data.approval !== "string" || !/^[a-f0-9]{64}$/.test(data.approval)) {
        throw new Error("报价无效或已过期，本次未提交。请重新获取报价。");
    }
    const quote = { order_id: orderId, approval: data.approval, amount_milli_yuan: amount, expires_at: data.expires_at };
    await confirm({
        title: model.title, prompt, duration, resolution, aspectRatio, audio, images: images.length, frames: Boolean(first), amount,
        expiresAt, batchCount: typeof metadata?.batchCount === "number" ? metadata.batchCount : undefined,
    }, signal);
    signal?.throwIfAborted();
    if (Date.now() >= expiresAt) throw new Error("视频报价已过期，未提交生成。");
    const billing: QisiVideoBilling = { state: "unconfirmed", quoted: amount, billed: 0 };
    return {
        orderId, billing,
        async submit() {
            const form = new FormData();
            form.append("metadata", JSON.stringify({ spec, prompt, quote }));
            images.forEach((blob, i) => form.append("image", blob, "reference-" + i));
            const receipt = await videoRequest("/orders", key, { method: "POST", body: form, signal: AbortSignal.timeout(160_000) }, fetchImpl);
            return normalizeReceipt(receipt, orderId);
        },
    };
}
