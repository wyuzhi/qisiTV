import { createElement, memo, useEffect, useMemo, useRef, useState, type ComponentType, type SVGProps } from "react";
import { Button, Input } from "antd";
import { Cpu, Search, X } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import { cn } from "@/lib/utils";
import ll2Logo from "../../../assets/readme/partner-ll2.png";
import { YSDUI_CHANNEL_ICON, YSDUI_CHANNEL_NAME, renderYsduiLogoSvg } from "../../../plugin-packages/beeftv-plugin-ysdui/client/index.js";

type LobeIconComponent = ComponentType<SVGProps<SVGSVGElement> & { size?: number | string }>;
type LobeIconModule = { default: LobeIconComponent };

const YsduiLogo: LobeIconComponent = memo((props) => renderYsduiLogoSvg(createElement, props));
YsduiLogo.displayName = "YsduiLogo";

// 显式收录常用 AI 模型与算力渠道图标（按需懒加载），避免通配 glob 将 300+ 无关品牌全部打进产物目录。
const CURATED_LOBE_ICONS: Array<{ id: string; title: string; load: () => Promise<LobeIconModule> }> = [
    { id: "OpenAI", title: "OpenAI", load: () => import("@lobehub/icons/es/OpenAI/components/Mono") },
    { id: "Anthropic", title: "Anthropic", load: () => import("@lobehub/icons/es/Anthropic/components/Mono") },
    { id: "Claude", title: "Claude", load: () => import("@lobehub/icons/es/Claude/components/Mono") },
    { id: "Gemini", title: "Gemini", load: () => import("@lobehub/icons/es/Gemini/components/Mono") },
    { id: "Google", title: "Google", load: () => import("@lobehub/icons/es/Google/components/Mono") },
    { id: "DeepSeek", title: "DeepSeek", load: () => import("@lobehub/icons/es/DeepSeek/components/Mono") },
    { id: "Qwen", title: "Qwen / 通义千问", load: () => import("@lobehub/icons/es/Qwen/components/Mono") },
    { id: "Alibaba", title: "Alibaba", load: () => import("@lobehub/icons/es/Alibaba/components/Mono") },
    { id: "AlibabaCloud", title: "Alibaba Cloud / 阿里云", load: () => import("@lobehub/icons/es/AlibabaCloud/components/Mono") },
    { id: "Doubao", title: "Doubao / 豆包", load: () => import("@lobehub/icons/es/Doubao/components/Mono") },
    { id: "Volcengine", title: "Volcengine / 火山引擎", load: () => import("@lobehub/icons/es/Volcengine/components/Mono") },
    { id: "ByteDance", title: "ByteDance / 字节跳动", load: () => import("@lobehub/icons/es/ByteDance/components/Mono") },
    { id: "Jimeng", title: "Jimeng / 即梦", load: () => import("@lobehub/icons/es/Jimeng/components/Mono") },
    { id: "Kling", title: "Kling / 可灵", load: () => import("@lobehub/icons/es/Kling/components/Mono") },
    { id: "Kolors", title: "Kolors / 可图", load: () => import("@lobehub/icons/es/Kolors/components/Mono") },
    { id: "Vidu", title: "Vidu", load: () => import("@lobehub/icons/es/Vidu/components/Mono") },
    { id: "Hailuo", title: "Hailuo / 海螺", load: () => import("@lobehub/icons/es/Hailuo/components/Mono") },
    { id: "Minimax", title: "MiniMax", load: () => import("@lobehub/icons/es/Minimax/components/Mono") },
    { id: "Runway", title: "Runway", load: () => import("@lobehub/icons/es/Runway/components/Mono") },
    { id: "Luma", title: "Luma", load: () => import("@lobehub/icons/es/Luma/components/Mono") },
    { id: "DreamMachine", title: "Dream Machine", load: () => import("@lobehub/icons/es/DreamMachine/components/Mono") },
    { id: "Pika", title: "Pika", load: () => import("@lobehub/icons/es/Pika/components/Mono") },
    { id: "Sora", title: "Sora", load: () => import("@lobehub/icons/es/Sora/components/Mono") },
    { id: "Suno", title: "Suno", load: () => import("@lobehub/icons/es/Suno/components/Mono") },
    { id: "Flux", title: "Flux", load: () => import("@lobehub/icons/es/Flux/components/Mono") },
    { id: "Bfl", title: "Black Forest Labs", load: () => import("@lobehub/icons/es/Bfl/components/Mono") },
    { id: "Midjourney", title: "Midjourney", load: () => import("@lobehub/icons/es/Midjourney/components/Mono") },
    { id: "Recraft", title: "Recraft", load: () => import("@lobehub/icons/es/Recraft/components/Mono") },
    { id: "Ideogram", title: "Ideogram", load: () => import("@lobehub/icons/es/Ideogram/components/Mono") },
    { id: "Stability", title: "Stability AI", load: () => import("@lobehub/icons/es/Stability/components/Mono") },
    { id: "ComfyUI", title: "ComfyUI", load: () => import("@lobehub/icons/es/ComfyUI/components/Mono") },
    { id: "Zhipu", title: "Zhipu / 智谱", load: () => import("@lobehub/icons/es/Zhipu/components/Mono") },
    { id: "Qingyan", title: "Qingyan / 智谱清言", load: () => import("@lobehub/icons/es/Qingyan/components/Mono") },
    { id: "Moonshot", title: "Moonshot", load: () => import("@lobehub/icons/es/Moonshot/components/Mono") },
    { id: "Kimi", title: "Kimi", load: () => import("@lobehub/icons/es/Kimi/components/Mono") },
    { id: "Hunyuan", title: "Hunyuan / 混元", load: () => import("@lobehub/icons/es/Hunyuan/components/Mono") },
    { id: "Tencent", title: "Tencent / 腾讯", load: () => import("@lobehub/icons/es/Tencent/components/Mono") },
    { id: "TencentCloud", title: "Tencent Cloud / 腾讯云", load: () => import("@lobehub/icons/es/TencentCloud/components/Mono") },
    { id: "Baidu", title: "Baidu / 百度", load: () => import("@lobehub/icons/es/Baidu/components/Mono") },
    { id: "BaiduCloud", title: "Baidu Cloud / 百度智能云", load: () => import("@lobehub/icons/es/BaiduCloud/components/Mono") },
    { id: "Stepfun", title: "Stepfun / 阶跃星辰", load: () => import("@lobehub/icons/es/Stepfun/components/Mono") },
    { id: "Spark", title: "Spark / 讯飞星火", load: () => import("@lobehub/icons/es/Spark/components/Mono") },
    { id: "Baichuan", title: "Baichuan / 百川", load: () => import("@lobehub/icons/es/Baichuan/components/Mono") },
    { id: "Yi", title: "Yi / 零一万物", load: () => import("@lobehub/icons/es/Yi/components/Mono") },
    { id: "SenseNova", title: "SenseNova / 商汤日日新", load: () => import("@lobehub/icons/es/SenseNova/components/Mono") },
    { id: "SiliconCloud", title: "SiliconCloud / 硅基流动", load: () => import("@lobehub/icons/es/SiliconCloud/components/Mono") },
    { id: "ModelScope", title: "ModelScope / 魔搭", load: () => import("@lobehub/icons/es/ModelScope/components/Mono") },
    { id: "Grok", title: "Grok", load: () => import("@lobehub/icons/es/Grok/components/Mono") },
    { id: "XAI", title: "xAI", load: () => import("@lobehub/icons/es/XAI/components/Mono") },
    { id: "Meta", title: "Meta", load: () => import("@lobehub/icons/es/Meta/components/Mono") },
    { id: "Mistral", title: "Mistral", load: () => import("@lobehub/icons/es/Mistral/components/Mono") },
    { id: "Cohere", title: "Cohere", load: () => import("@lobehub/icons/es/Cohere/components/Mono") },
    { id: "Perplexity", title: "Perplexity", load: () => import("@lobehub/icons/es/Perplexity/components/Mono") },
    { id: "Groq", title: "Groq", load: () => import("@lobehub/icons/es/Groq/components/Mono") },
    { id: "Cerebras", title: "Cerebras", load: () => import("@lobehub/icons/es/Cerebras/components/Mono") },
    { id: "SambaNova", title: "SambaNova", load: () => import("@lobehub/icons/es/SambaNova/components/Mono") },
    { id: "Nvidia", title: "NVIDIA", load: () => import("@lobehub/icons/es/Nvidia/components/Mono") },
    { id: "OpenRouter", title: "OpenRouter", load: () => import("@lobehub/icons/es/OpenRouter/components/Mono") },
    { id: "Together", title: "Together AI", load: () => import("@lobehub/icons/es/Together/components/Mono") },
    { id: "Fireworks", title: "Fireworks AI", load: () => import("@lobehub/icons/es/Fireworks/components/Mono") },
    { id: "Novita", title: "Novita AI", load: () => import("@lobehub/icons/es/Novita/components/Mono") },
    { id: "DeepInfra", title: "DeepInfra", load: () => import("@lobehub/icons/es/DeepInfra/components/Mono") },
    { id: "Replicate", title: "Replicate", load: () => import("@lobehub/icons/es/Replicate/components/Mono") },
    { id: "HuggingFace", title: "Hugging Face", load: () => import("@lobehub/icons/es/HuggingFace/components/Mono") },
    { id: "Azure", title: "Azure", load: () => import("@lobehub/icons/es/Azure/components/Mono") },
    { id: "Bedrock", title: "AWS Bedrock", load: () => import("@lobehub/icons/es/Bedrock/components/Mono") },
    { id: "Aws", title: "AWS", load: () => import("@lobehub/icons/es/Aws/components/Mono") },
    { id: "VertexAI", title: "Vertex AI", load: () => import("@lobehub/icons/es/VertexAI/components/Mono") },
    { id: "Cloudflare", title: "Cloudflare", load: () => import("@lobehub/icons/es/Cloudflare/components/Mono") },
    { id: "WorkersAI", title: "Workers AI", load: () => import("@lobehub/icons/es/WorkersAI/components/Mono") },
    { id: "Ollama", title: "Ollama", load: () => import("@lobehub/icons/es/Ollama/components/Mono") },
    { id: "LmStudio", title: "LM Studio", load: () => import("@lobehub/icons/es/LmStudio/components/Mono") },
    { id: "Vllm", title: "vLLM", load: () => import("@lobehub/icons/es/Vllm/components/Mono") },
    { id: "Github", title: "GitHub Models", load: () => import("@lobehub/icons/es/Github/components/Mono") },
    { id: "Poe", title: "Poe", load: () => import("@lobehub/icons/es/Poe/components/Mono") },
    { id: "LobeHub", title: "LobeHub", load: () => import("@lobehub/icons/es/LobeHub/components/Mono") },
];

const iconLoaders: Record<string, () => Promise<LobeIconComponent>> = Object.fromEntries(
    CURATED_LOBE_ICONS.map((item) => [item.id, () => item.load().then((mod) => mod.default)]),
);
const iconRegistry = new Map<string, LobeIconComponent>([[YSDUI_CHANNEL_ICON, YsduiLogo]]);
const iconLoadPromises = new Map<string, Promise<LobeIconComponent | undefined>>();
const iconOptions = [
    { id: YSDUI_CHANNEL_ICON, title: YSDUI_CHANNEL_NAME },
    ...CURATED_LOBE_ICONS.map(({ id, title }) => ({ id, title })),
];

function loadIcon(icon?: string) {
    if (!icon) return Promise.resolve(undefined);
    const cached = iconRegistry.get(icon);
    if (cached) return Promise.resolve(cached);
    const existing = iconLoadPromises.get(icon);
    if (existing) return existing;
    const loader = iconLoaders[icon];
    if (!loader) return Promise.resolve(undefined);
    const promise = loader()
        .then((module) => {
            const loaded = (module as unknown as { default?: LobeIconComponent }).default || module;
            iconRegistry.set(icon, loaded);
            return loaded;
        })
        .catch(() => undefined);
    iconLoadPromises.set(icon, promise);
    return promise;
}

function isImageUrlIcon(icon?: string): boolean {
    return Boolean(icon && /^(?:https?:\/\/|\/|data:image\/)/i.test(icon));
}

export function ModelLogo({ icon, size = 18, className }: { icon?: string; size?: number; className?: string }) {
    const [Icon, setIcon] = useState<LobeIconComponent | undefined>(() => (icon ? iconRegistry.get(icon) : undefined));
    const [imgFailed, setImgFailed] = useState(false);
    useEffect(() => {
        let cancelled = false;
        setImgFailed(false);
        setIcon(() => (icon ? iconRegistry.get(icon) : undefined));
        if (!icon || isImageUrlIcon(icon) || iconRegistry.has(icon) || !iconLoaders[icon])
            return () => {
                cancelled = true;
            };
        void loadIcon(icon).then((loaded) => {
            if (!cancelled) setIcon(() => loaded);
        });
        return () => {
            cancelled = true;
        };
    }, [icon]);
    if (icon === "LL2") return <img src={ll2Logo} alt="" width={size} height={size} className={cn("shrink-0 object-contain", className)} draggable={false} />;
    if (icon && isImageUrlIcon(icon) && !imgFailed) {
        return (
            <img
                src={icon}
                alt=""
                width={size}
                height={size}
                style={{ width: size, height: size }}
                className={cn("shrink-0 object-contain", className)}
                draggable={false}
                onError={() => setImgFailed(true)}
                aria-hidden
            />
        );
    }
    if (!Icon) return <Cpu className={cn("shrink-0 text-foreground/45", className)} size={size} aria-hidden />;
    return <Icon size={size} className={cn("shrink-0", className)} aria-hidden />;
}

export function ModelIconPicker({ value, onChange }: { value?: string; onChange?: (value: string) => void }) {
    const [open, setOpen] = useState(false);
    const [keyword, setKeyword] = useState("");
    const searchInputRef = useRef<any>(null);

    useEffect(() => {
        if (open) {
            const timer = setTimeout(() => searchInputRef.current?.focus(), 100);
            return () => clearTimeout(timer);
        } else {
            setKeyword("");
        }
    }, [open]);

    const filteredIcons = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        return query ? iconOptions.filter((item) => `${item.id} ${item.title}`.toLowerCase().includes(query)) : iconOptions;
    }, [keyword]);

    const selectedOption = useMemo(() => (value ? iconOptions.find((item) => item.id === value) : undefined), [value]);

    return (
        <>
            <button
                type="button"
                className="flex min-h-9 w-full items-center gap-2 rounded-md border border-border/60 bg-background px-2.5 text-left text-sm transition-colors hover:border-border hover:bg-muted/20 focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-1"
                aria-label="选择模型 Logo"
                onClick={() => setOpen(true)}
            >
                <ModelLogo icon={value} size={20} />
                <span className="min-w-0 flex-1 truncate text-foreground/70">{selectedOption?.title || value || "选择 Logo"}</span>
                {value ? (
                    <span
                        className="ml-auto inline-flex size-5 shrink-0 items-center justify-center rounded text-foreground/40 hover:bg-muted hover:text-foreground"
                        onClick={(event) => {
                            event.stopPropagation();
                            onChange?.("");
                        }}
                        title="清除 Logo"
                    >
                        <X className="size-3" />
                    </span>
                ) : (
                    <span className="text-xs text-foreground/35">浏览</span>
                )}
            </button>

            <AppModal
                title="选择模型 Logo"
                open={open}
                onCancel={() => setOpen(false)}
                width={540}
                centered
                destroyOnHidden
                footer={
                    <div className="flex items-center justify-between py-1 text-xs text-foreground/45">
                        <span>共 {filteredIcons.length} 个可用 Logo</span>
                        <div className="flex items-center gap-2">
                            {value ? (
                                <Button
                                    size="small"
                                    onClick={() => {
                                        onChange?.("");
                                        setOpen(false);
                                    }}
                                >
                                    清除 Logo
                                </Button>
                            ) : null}
                            <Button type="primary" size="small" onClick={() => setOpen(false)}>
                                完成
                            </Button>
                        </div>
                    </div>
                }
            >
                <div className="space-y-3 pt-2">
                    <Input
                        ref={searchInputRef}
                        prefix={<Search className="size-4 text-foreground/40" />}
                        value={keyword}
                        onChange={(event) => setKeyword(event.target.value)}
                        placeholder="搜索品牌或模型名称（如 OpenAI, Claude, Google, Flux...）"
                        allowClear
                    />
                    <div
                        className="grid max-h-[380px] grid-cols-8 gap-2 overflow-y-auto pr-1 sm:grid-cols-9"
                        role="listbox"
                        aria-label="模型 Logo 列表"
                    >
                        {filteredIcons.length ? (
                            filteredIcons.map((item) => {
                                const selected = value === item.id;
                                return (
                                    <button
                                        key={item.id}
                                        type="button"
                                        role="option"
                                        aria-selected={selected}
                                        title={item.title}
                                        className={cn(
                                            "group relative flex size-12 flex-col items-center justify-center rounded-lg border border-border/50 bg-surface text-foreground/75 transition-[transform,background-color,border-color,color] hover:scale-105 hover:border-primary/60 hover:bg-surface-active hover:text-foreground",
                                            selected && "border-primary bg-primary/10 text-primary shadow-xs ring-1 ring-primary"
                                        )}
                                        onClick={() => {
                                            onChange?.(item.id);
                                            setOpen(false);
                                        }}
                                    >
                                        <ModelLogo icon={item.id} size={24} />
                                    </button>
                                );
                            })
                        ) : (
                            <div className="col-span-full py-12 text-center text-xs text-foreground/45">
                                未找到与 “{keyword}” 相关的 Logo
                            </div>
                        )}
                    </div>
                </div>
            </AppModal>
        </>
    );
}
