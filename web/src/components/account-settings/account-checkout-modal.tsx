import { Button, QRCode } from "antd";
import { useEffect, useRef, useState, type ComponentType, type SVGProps } from "react";

import "./account-settings.css";
import { AppModal } from "@/components/ui/product/app-modal";
import type { BeefTVTopUpCheckoutResult, BeefTVTopUpEmbedForm } from "@/services/api/beeftv-connection";

export type PaymentMethodKey = "wxpay" | "alipay" | "card";
export type PaymentMethodIcon = ComponentType<SVGProps<SVGSVGElement>>;
export type PaymentOption = { key: PaymentMethodKey; label: string; icon: PaymentMethodIcon };

export function WechatPayIcon(props: SVGProps<SVGSVGElement>) {
    return (
        <svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor" {...props}>
            <path d="M9.5 4C5.36 4 2 6.86 2 10.4c0 2.02 1.1 3.82 2.82 4.99l-.7 2.13 2.47-1.24c.92.26 1.9.4 2.91.4.34 0 .68-.02 1.01-.06a5.4 5.4 0 0 1-.26-1.67c0-3.2 2.96-5.78 6.62-5.78.22 0 .44.01.66.03C16.82 6.18 13.5 4 9.5 4Zm-2.6 5.2a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm5.2 0a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z" />
            <path d="M16.87 10.35c-3.1 0-5.62 2.12-5.62 4.73s2.52 4.73 5.62 4.73c.72 0 1.41-.11 2.04-.32l1.86.94-.53-1.62c1.37-.9 2.26-2.24 2.26-3.73 0-2.61-2.52-4.73-5.63-4.73Zm-1.95 4.02a.82.82 0 1 1 0-1.64.82.82 0 0 1 0 1.64Zm3.9 0a.82.82 0 1 1 0-1.64.82.82 0 0 1 0 1.64Z" />
        </svg>
    );
}

export function AlipayIcon(props: SVGProps<SVGSVGElement>) {
    return (
        <svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor" {...props}>
            <path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2Zm5.95 14.37c-1.45-.58-3.03-1.24-4.24-1.8a11.3 11.3 0 0 1-5.16 3.07 2.86 2.86 0 0 1-3.36-2.46c-.18-1.46.97-2.79 2.83-3.04 1.38-.18 2.9.08 4.48.69a12.4 12.4 0 0 0 .93-2.2H7.7V9.4h3.58V8.12H6.9V6.88h4.38V5.5h1.5v1.38h4.35v1.24h-4.35V9.4h3.53c-.28 1.35-.73 2.6-1.35 3.68 1.18.5 2.58 1.01 4.1 1.46a8.42 8.42 0 0 1-1.11 1.83ZM8.42 13.3c-1.08.13-1.7.72-1.62 1.42.08.7.83 1.15 1.8 1.02 1.15-.15 2.26-.88 3.16-1.92-1.18-.44-2.34-.64-3.34-.52Z" />
        </svg>
    );
}

export function BankCardIcon(props: SVGProps<SVGSVGElement>) {
    return (
        <svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" {...props}>
            <rect x="2.5" y="5" width="19" height="14" rx="2.5" />
            <line x1="2.5" y1="10" x2="21.5" y2="10" />
            <line x1="6.5" y1="15" x2="10.5" y2="15" />
        </svg>
    );
}

const WECHAT_QR_PREFIX = "weixin://wxpay/";
const ALIPAY_ALLOWED_HOSTS = new Set([
    "openapi.alipay.com",
    "openapi.alipaydev.com",
    "openapi-sandbox.dl.alipaydev.com",
]);
const ALIPAY_FIELD_KEY_RE = /^[A-Za-z0-9_]{1,64}$/;

function isSafeLocalPreviewHost(host: string): boolean {
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]" || host === "enterprise.localhost";
}

export function isValidWeChatQRCodeUrl(value?: string): value is string {
    return typeof value === "string" && value.startsWith(WECHAT_QR_PREFIX) && value.length > WECHAT_QR_PREFIX.length && value.length <= 512 && !/[\s\uFEFF]/.test(value);
}

export function isValidAlipayQREmbedForm(raw?: BeefTVTopUpEmbedForm | null): raw is BeefTVTopUpEmbedForm {
    if (!raw || typeof raw !== "object" || typeof raw.actionUrl !== "string" || !raw.fields || typeof raw.fields !== "object" || Array.isArray(raw.fields)) {
        return false;
    }
    let parsed: URL;
    try {
        parsed = new URL(raw.actionUrl.trim());
    } catch {
        return false;
    }
    if (parsed.username || parsed.password || parsed.hash) return false;
    const host = parsed.hostname.toLowerCase();
    const port = parsed.port;
    const isOfficial = parsed.protocol === "https:" && (!port || port === "443") && parsed.pathname === "/gateway.do" && parsed.searchParams.get("charset")?.toLowerCase() === "utf-8" && ALIPAY_ALLOWED_HOSTS.has(host);
    const isLocalPreview = (parsed.protocol === "http:" || parsed.protocol === "https:") && isSafeLocalPreviewHost(host) && parsed.pathname === "/api/preview/checkout";
    if (!isOfficial && !isLocalPreview) return false;

    const entries = Object.entries(raw.fields);
    if (entries.length === 0 || entries.length > 32) return false;
    for (const [key, value] of entries) {
        if (!ALIPAY_FIELD_KEY_RE.test(key) || typeof value !== "string" || value.length > 8192 || value.includes("\0")) {
            return false;
        }
    }
    if (raw.fields.method !== "alipay.trade.page.pay" ||
        raw.fields.sign_type !== "RSA2" ||
        !raw.fields.app_id?.trim() ||
        !raw.fields.sign?.trim() ||
        !raw.fields.biz_content?.trim()) {
        return false;
    }
    try {
        const biz = JSON.parse(raw.fields.biz_content) as Record<string, unknown>;
        if (!biz || typeof biz !== "object" || Array.isArray(biz)) return false;
        if (typeof biz.qr_pay_mode !== "string" || biz.qr_pay_mode.trim() !== "4") return false;
        const width = typeof biz.qrcode_width === "number" ? biz.qrcode_width : Number.parseInt(String(biz.qrcode_width ?? "").trim(), 10);
        if (!Number.isInteger(width) || width < 120 || width > 400) return false;
    } catch {
        return false;
    }
    return true;
}

function formatMoney(value: number) {
    return value.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatQRExpiryTime(iso?: string): string {
    if (!iso) return "";
    const parsed = Date.parse(iso);
    if (!Number.isFinite(parsed)) return "";
    return new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(parsed));
}

export function AlipayQREmbedFrame({ form, tradeNo }: { form: BeefTVTopUpEmbedForm; tradeNo: string }) {
    const formRef = useRef<HTMLFormElement | null>(null);
    const submittedRef = useRef(false);
    const [loaded, setLoaded] = useState(false);
    const frameName = `beeftv-desktop-alipay-qr-${tradeNo.replace(/[^A-Za-z0-9_-]/g, "")}`;
    const frameSize = typeof form.width === "number" && form.width >= 120 && form.width <= 400 ? form.width : 184;

    useEffect(() => {
        submittedRef.current = true;
        setLoaded(false);
        if (formRef.current) {
            const nativeSubmit = window.HTMLFormElement?.prototype?.submit;
            if (typeof nativeSubmit === "function") {
                nativeSubmit.call(formRef.current);
            } else {
                formRef.current.submit();
            }
        }
    }, [form, tradeNo]);

    const handleFrameLoad = (event: React.SyntheticEvent<HTMLIFrameElement>) => {
        if (!submittedRef.current) return;
        try {
            if (event.currentTarget.contentWindow?.location?.href === "about:blank") {
                return;
            }
        } catch {
            // Cross-origin Alipay document throws SecurityError on location access, meaning load succeeded.
        }
        setLoaded(true);
    };

    return (
        <div className="account-checkout-qr-embed-wrap" style={{ width: frameSize, height: frameSize }}>
            {!loaded ? <span className="account-checkout-qr-loading" aria-live="polite">正在加载二维码…</span> : null}
            <iframe
                name={frameName}
                title="支付宝支付二维码"
                className="account-checkout-qr-iframe"
                style={{ width: frameSize, height: frameSize }}
                sandbox="allow-scripts allow-forms allow-same-origin"
                referrerPolicy="no-referrer"
                scrolling="no"
                onLoad={handleFrameLoad}
            />
            <form
                ref={formRef}
                method="POST"
                action={form.actionUrl}
                target={frameName}
                acceptCharset="utf-8"
                className="account-checkout-qr-form"
            >
                {Object.entries(form.fields).map(([key, value]) => (
                    <input key={key} type="hidden" name={key} value={value} />
                ))}
            </form>
        </div>
    );
}

export function PaymentMethodPicker({ options, value, onChange }: { options: readonly PaymentOption[]; value: PaymentMethodKey; onChange: (value: PaymentMethodKey) => void }) {
    return <div className="account-payment-methods" role="group" aria-label="支付方式">
        {options.map(({ key, label, icon: Icon }) => (
            <button type="button" key={key} aria-pressed={value === key} onClick={() => onChange(key)}>
                <Icon aria-hidden="true" /><span>{label}</span>
            </button>
        ))}
    </div>;
}

type AccountCheckoutModalProps = {
    open: boolean;
    modalMode: "confirm" | "waiting";
    pendingOrder: BeefTVTopUpCheckoutResult | null;
    accountName: string;
    availableMethods: readonly PaymentOption[];
    method: PaymentMethodKey;
    onMethodChange: (value: PaymentMethodKey) => void;
    selectedMethodInlineQR: boolean;
    inAppWindowSupported: boolean;
    isCard: boolean;
    currencySymbol: string;
    selectedAmount: number | null;
    validAmount: boolean;
    estimatedCardCNY: number;
    matchedBonus: number;
    rechargeReady: boolean;
    hasPendingOrder: boolean;
    submitting: boolean;
    checkingOrder: boolean;
    qrExpired: boolean;
    orderHint: string;
    currentMethodLabel: string;
    onDismiss: () => void;
    onPay: (resumeTradeNo?: string, replaceExpired?: boolean, forceBrowser?: boolean) => void;
    onReconcile: (tradeNo: string) => void;
};

export function AccountCheckoutModal(props: AccountCheckoutModalProps) {
    const {
        open, modalMode, pendingOrder, accountName, availableMethods, method, onMethodChange,
        selectedMethodInlineQR, inAppWindowSupported, isCard, currencySymbol, selectedAmount, validAmount,
        estimatedCardCNY, matchedBonus, rechargeReady, hasPendingOrder, submitting, checkingOrder,
        qrExpired, orderHint, currentMethodLabel, onDismiss, onPay, onReconcile,
    } = props;

    const showingWaitingOrder = modalMode === "waiting" && pendingOrder !== null;
    const showingInlineWeChatQR = showingWaitingOrder && pendingOrder.paymentMethod === "wxpay" && isValidWeChatQRCodeUrl(pendingOrder.qrCodeUrl);
    const showingInlineAlipayQR = showingWaitingOrder && pendingOrder.paymentMethod === "alipay" && isValidAlipayQREmbedForm(pendingOrder.qrEmbed);
    const showingInlineQR = showingInlineWeChatQR || showingInlineAlipayQR;
    const showingInAppWindow = showingWaitingOrder && !showingInlineQR && pendingOrder.checkoutMode === "in_app_window";
    const qrExpiryLabel = showingInlineQR ? formatQRExpiryTime(pendingOrder.qrExpiresAt) : "";

    const modalTitle = showingInlineWeChatQR
        ? "微信扫码支付"
        : showingInlineAlipayQR
            ? "支付宝扫码支付"
            : showingWaitingOrder
                ? "等待支付确认"
                : "确认充值";

    const confirmHint = selectedMethodInlineQR
        ? (method === "alipay" ? "点击立即支付后将在弹窗内直接展示支付宝付款码。" : "点击立即支付后将在弹窗内直接展示微信付款码。")
        : inAppWindowSupported
            ? "点击立即支付后将在应用内安全窗口打开收银台完成付款。"
            : "点击立即支付后将在系统浏览器打开收银台完成付款。";

    const waitingDefaultHint = !pendingOrder?.opened
        ? (pendingOrder?.openError || "无法自动打开支付窗口，请点击“重新打开支付页”继续付款。")
        : showingInAppWindow
            ? "已在应用内安全窗口打开收银台，完成付款后将自动关闭窗口并刷新账户余额。"
            : "已在系统浏览器打开支付收银台，完成付款后将自动刷新账户余额。";

    return (
        <AppModal
            open={open}
            title={modalTitle}
            width={440}
            className="account-checkout-modal"
            onCancel={onDismiss}
            footer={showingWaitingOrder ? (
                <div className="account-checkout-actions">
                    <Button onClick={onDismiss}>稍后查看</Button>
                    {!showingInlineQR ? (
                        showingInAppWindow ? (
                            <>
                                <Button loading={submitting} onClick={() => onPay(pendingOrder.tradeNo)}>
                                    重新打开支付窗口
                                </Button>
                                <Button loading={submitting} onClick={() => onPay(pendingOrder.tradeNo, false, true)}>
                                    在系统浏览器中打开
                                </Button>
                            </>
                        ) : pendingOrder.checkoutMode === "inline_qr" ? (
                            <Button loading={submitting} onClick={() => onPay(pendingOrder.tradeNo, false, true)}>
                                在系统浏览器中打开
                            </Button>
                        ) : (
                            <Button loading={submitting} onClick={() => onPay(pendingOrder.tradeNo)}>
                                重新打开支付页
                            </Button>
                        )
                    ) : qrExpired ? (
                        <Button loading={submitting} onClick={() => onPay(undefined, true)}>重新生成二维码</Button>
                    ) : null}
                    <Button type="primary" loading={checkingOrder} onClick={() => onReconcile(pendingOrder.tradeNo)}>我已完成支付</Button>
                </div>
            ) : (
                <div className="account-checkout-actions">
                    <Button disabled={submitting} onClick={onDismiss}>返回修改</Button>
                    <Button type="primary" loading={submitting} disabled={!rechargeReady || !validAmount || hasPendingOrder} onClick={() => onPay()}>立即支付</Button>
                </div>
            )}
        >
            <div className="account-checkout-content">
                {showingInlineQR ? (
                    <>
                        <div className="account-checkout-qr-header">
                            <span>支付金额</span>
                            <strong>¥ {formatMoney(Number(pendingOrder.amount.value))}</strong>
                        </div>
                        <div className="account-checkout-qr-stage">
                            <div
                                className={`account-checkout-qr-box${qrExpired ? " opacity-40" : ""}`}
                                role={showingInlineWeChatQR ? "img" : undefined}
                                aria-label={showingInlineWeChatQR ? (qrExpired ? "微信支付二维码已过期" : "微信支付二维码") : undefined}
                            >
                                {showingInlineWeChatQR ? (
                                    <QRCode type="svg" bordered={false} value={pendingOrder.qrCodeUrl!} size={184} bgColor="#ffffff" color="#111111" errorLevel="M" style={{ padding: 0, border: 0 }} />
                                ) : qrExpired ? (
                                    <div className="account-checkout-qr-embed-wrap">
                                        <span className="account-checkout-qr-loading">付款码已过期</span>
                                    </div>
                                ) : (
                                    <AlipayQREmbedFrame key={pendingOrder.tradeNo} form={pendingOrder.qrEmbed!} tradeNo={pendingOrder.tradeNo} />
                                )}
                            </div>
                            <p className="account-checkout-qr-caption">
                                {qrExpired
                                    ? (showingInlineAlipayQR
                                        ? "支付宝付款码已过期，请点击「重新生成二维码」，如已付款可点「我已完成支付」核对到账。"
                                        : "微信付款码已过期，请点击「重新生成二维码」，如已付款可点「我已完成支付」核对到账。")
                                    : (showingInlineAlipayQR
                                        ? "请使用支付宝扫一扫完成付款，付款后余额自动更新。"
                                        : "请使用微信扫一扫完成付款，付款后余额自动更新。")}
                            </p>
                        </div>
                        <dl className="account-checkout-qr-meta">
                            <div><dt>充值账户</dt><dd>{accountName}</dd></div>
                            <div><dt>到账额度</dt><dd>¥ {formatMoney(Number(pendingOrder.credit.value))}</dd></div>
                            <div><dt>充值单号</dt><dd>{pendingOrder.tradeNo}</dd></div>
                            {qrExpiryLabel ? <div><dt>有效期至</dt><dd>{qrExpiryLabel}</dd></div> : null}
                        </dl>
                        {orderHint ? <p className="account-checkout-status-note" role="status">{orderHint}</p> : null}
                    </>
                ) : (
                    <>
                        <div className="account-checkout-amount">
                            <span>支付金额</span>
                            <strong>{showingWaitingOrder ? `${pendingOrder.amount.currency === "USD" ? "$" : "¥"} ${formatMoney(Number(pendingOrder.amount.value))}` : `${currencySymbol} ${validAmount ? formatMoney(selectedAmount!) : "—"}`}</strong>
                        </div>
                        <dl>
                            <div><dt>充值账户</dt><dd>{accountName}</dd></div>
                            {showingWaitingOrder ? (
                                <>
                                    <div><dt>支付方式</dt><dd>{currentMethodLabel}</dd></div>
                                    <div><dt>到账额度</dt><dd>¥ {formatMoney(Number(pendingOrder.credit.value))}</dd></div>
                                    <div><dt>充值单号</dt><dd>{pendingOrder.tradeNo}</dd></div>
                                </>
                            ) : isCard && estimatedCardCNY > 0 ? (
                                <div><dt>预计到账</dt><dd>¥ {formatMoney(estimatedCardCNY + matchedBonus)}</dd></div>
                            ) : matchedBonus > 0 ? (
                                <div><dt>预计到账</dt><dd>¥ {formatMoney(selectedAmount! + matchedBonus)}（含赠 ¥{formatMoney(matchedBonus)}）</dd></div>
                            ) : null}
                        </dl>
                        {!showingWaitingOrder ? (
                            <div className="account-checkout-method">
                                <span>支付方式</span>
                                <PaymentMethodPicker options={availableMethods} value={method} onChange={onMethodChange} />
                            </div>
                        ) : null}
                        <p role="status">{orderHint || (showingWaitingOrder ? waitingDefaultHint : confirmHint)}</p>
                    </>
                )}
            </div>
        </AppModal>
    );
}
