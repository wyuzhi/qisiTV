export const qisiVideoModels = [
    { id: "qisi_seedance_2_0_mini", title: "Seedance 2.0 Mini", maxSeconds: 15, resolutions: ["480p", "720p"] },
    { id: "qisi_seedance_2_0_fast", title: "Seedance 2.0 Fast", maxSeconds: 15, resolutions: ["480p", "720p"] },
    { id: "qisi_seedance_2_0", title: "Seedance 2.0", maxSeconds: 15, resolutions: ["480p", "720p", "1080p", "2160p"] },
    { id: "qisi_seedance_2_5_fast", title: "Seedance 2.5 Fast", maxSeconds: 30, resolutions: ["480p", "720p"] },
    { id: "qisi_seedance_2_5", title: "Seedance 2.5", maxSeconds: 30, resolutions: ["480p", "720p", "1080p", "2160p"] },
];

export const qisiVideoModel = (id: unknown) => qisiVideoModels.find(item => item.id === id);
export const isQisiVideoOrder = (value: unknown): value is string => typeof value === "string" && /^qv_[a-f0-9]{32}$/.test(value);
export const qisiVideoEndpoint = "/api-service/qisi/video";
export const qisiVideoRatios = ["adaptive", "16:9", "9:16", "4:3", "3:4", "1:1", "21:9"];

export type BrowserVideoReceipt = { videoBilling?: QisiVideoBilling };

export type QisiVideoBilling = {
    state: "reserved" | "charged" | "refunded" | "unconfirmed";
    quoted: number;
    billed: number;
};

export function validMilli(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647;
}

export function parseVideoBilling(value: unknown): QisiVideoBilling | undefined {
    if (!value || typeof value !== "object") return;
    const { state, quoted, billed } = value as Partial<QisiVideoBilling>;
    if (!state || !["reserved", "charged", "refunded", "unconfirmed"].includes(state)
        || !validMilli(quoted) || quoted === 0 || !validMilli(billed) || billed > quoted || (state === "charged") !== (billed > 0)) return;
    return { state, quoted, billed };
}

export function videoPrice(milli: number) {
    if (!validMilli(milli)) throw new Error("视频订单金额无效");
    const digits = String(milli % 1000).padStart(3, "0").replace(/0$/, "");
    return "¥" + Math.floor(milli / 1000) + "." + digits;
}

export function videoBillText(bill: QisiVideoBilling) {
    if (bill.state === "charged") return "已扣款 " + videoPrice(bill.billed) +
        (bill.billed < bill.quoted ? "，已退差额 " + videoPrice(bill.quoted - bill.billed) : "");
    if (bill.state === "refunded") return "已全额退回 " + videoPrice(bill.quoted);
    return (bill.state === "reserved" ? "已预扣 " : "待核对，报价 ") + videoPrice(bill.quoted);
}

export type VideoApproval = {
    title: string;
    duration: number;
    resolution: string;
    aspectRatio: string;
    audio: boolean;
    images: number;
    frames: boolean;
    prompt: string;
    amount: number;
    expiresAt: number;
    batchIndex?: number;
    batchCount?: number;
};

type ConfirmVideo = (approval: VideoApproval, signal?: AbortSignal) => Promise<void>;
let confirm: ConfirmVideo | undefined;
let queue = Promise.resolve();

export function registerVideoConfirmation(handler: ConfirmVideo) {
    confirm = handler;
    return () => { if (confirm === handler) confirm = undefined; };
}

/** Show only one bill at a time, including parallel batch and Agent operations. */
export function confirmQisiVideo(approval: VideoApproval, signal?: AbortSignal) {
    const pending = queue.then(async () => {
        signal?.throwIfAborted();
        if (!confirm || typeof document === "undefined" || document.visibilityState === "hidden") {
            throw new Error("请回到 qisiTV 网页确认视频费用，尚未提交或扣款。");
        }
        if (Date.now() >= approval.expiresAt) throw new Error("视频报价已过期，请重新获取报价。尚未扣款。");
        return confirm(approval, signal);
    });
    queue = pending.catch(() => undefined);
    return pending;
}
