import { publicAssetUrl } from "@/lib/public-asset";
export type CanvasImageLightingOptions = {
    azimuth: number;
    elevation: number;
    brightness: number;
    rimLight: boolean;
    stylePreset: string;
    lightColor: string;
};

export type LightingHemisphere = "front" | "back";

export const defaultLightingOptions: CanvasImageLightingOptions = {
    azimuth: 315,
    elevation: 28,
    brightness: 60,
    rimLight: false,
    stylePreset: "",
    lightColor: "#ffffff",
};

export const LIGHT_POSITIONS = [
    { label: "正面", azimuth: 0, elevation: 15 },
    { label: "左侧", azimuth: 270, elevation: 15 },
    { label: "右侧", azimuth: 90, elevation: 15 },
    { label: "顶光", azimuth: 0, elevation: 75 },
    { label: "底光", azimuth: 0, elevation: -70 },
    { label: "逆光", azimuth: 180, elevation: 20 },
];

export const LIGHT_COLOR_PRESETS = [
    { id: "neutral", label: "自然白", hex: "#ffffff" },
    { id: "warm", label: "暖钨丝", hex: "#ffd6a0" },
    { id: "sunset", label: "日落金", hex: "#ff944d" },
    { id: "cool", label: "冷天光", hex: "#93c5fd" },
    { id: "cyan", label: "霓虹青", hex: "#38e8ff" },
    { id: "magenta", label: "品红光", hex: "#f472b6" },
];

export const STYLE_PRESETS = [
    { id: "overexposed", name: "过曝胶片", color: "#d4b896", prompt: "overexposed film aesthetic, high-key lighting, washed out highlights, soft diffused light, vintage film look" },
    { id: "blueBacklight", name: "蓝色逆光", color: "#2b6cb0", prompt: "dramatic backlighting, blue rim light, cool color temperature, silhouette with colored edges, ethereal atmosphere" },
    { id: "rembrandt", name: "伦勃朗光", color: "#b7791f", prompt: "Rembrandt lighting, 45-degree angle key light, dramatic chiaroscuro, painterly shadows, classical portraiture" },
    { id: "cyberpunk", name: "赛博朋克", color: "#c026d3", prompt: "cyberpunk neon lighting, synthetic glow, futuristic atmosphere, vibrant cyan and magenta neon" },
    { id: "sunset", name: "落日迷幻", color: "#ea580c", prompt: "golden hour lighting, warm sunset tones, long shadow, romantic atmosphere, Kodachrome colors" },
    { id: "mysterious", name: "神秘暗调", color: "#334155", prompt: "low-key noir lighting, deep shadows, mysterious mood, film noir style, high contrast cinematic" },
    { id: "goldenHour", name: "黄金时刻", color: "#eab308", prompt: "golden hour photography, warm soft light, beautiful catchlights, lens flare, magical golden glow" },
    { id: "nolanGrey", name: "诺兰冷灰", color: "#475569", prompt: "Christopher Nolan cinematography, IMAX quality, desaturated cold palette, teal and grey grading" },
];

export function normalizeAzimuth(azimuth: number) {
    return ((Math.round(azimuth) % 360) + 360) % 360;
}

export function lightingHemisphereForAzimuth(azimuth: number): LightingHemisphere {
    const normalized = normalizeAzimuth(azimuth);
    return normalized > 90 && normalized < 270 ? "back" : "front";
}

/**
 * 将 2D 光位盘坐标 (x ∈ [-1, 1] 从左到右，y ∈ [-1, 1] 从下到上) 直接映射到方位角/俯仰角。
 * 正面/背面通过 hemisphere 显式区分，保证屏幕左侧永远对应左侧来光，不会出现后半球左右反向。
 */
export function padPointToLightAngles(x: number, y: number, hemisphere: LightingHemisphere) {
    const clampedX = Math.max(-1, Math.min(1, x));
    const clampedY = Math.max(-1, Math.min(1, y));
    const elevation = Math.round(clampedY * 80);
    if (hemisphere === "front") {
        // x=-1 -> 270°(左), x=0 -> 0°(正前), x=+1 -> 90°(右)
        return { azimuth: normalizeAzimuth(clampedX * 90), elevation };
    }
    // 背面：x=-1 -> 270°(左后), x=0 -> 180°(正后逆光), x=+1 -> 90°(右后)
    return { azimuth: normalizeAzimuth(180 - clampedX * 90), elevation };
}

/** 将方位角/俯仰角映射回 2D 光位盘归一化坐标 (x ∈ [-1, 1], y ∈ [-1, 1])。 */
export function lightAnglesToPadPoint(azimuth: number, elevation: number, hemisphere = lightingHemisphereForAzimuth(azimuth)) {
    const normalized = normalizeAzimuth(azimuth);
    const y = Math.max(-1, Math.min(1, elevation / 80));
    let x = 0;
    if (hemisphere === "front") {
        const signed = normalized > 180 ? normalized - 360 : normalized;
        x = Math.max(-1, Math.min(1, signed / 90));
    } else {
        x = Math.max(-1, Math.min(1, (180 - normalized) / 90));
    }
    return { x, y };
}

/** 切换正/背面半球时保持当前左右位置与上下高度一致。 */
export function switchLightingHemisphere(azimuth: number, elevation: number, nextHemisphere: LightingHemisphere) {
    const current = lightingHemisphereForAzimuth(azimuth);
    if (current === nextHemisphere) return { azimuth: normalizeAzimuth(azimuth), elevation };
    const point = lightAnglesToPadPoint(azimuth, elevation, current);
    return padPointToLightAngles(point.x, point.y, nextHemisphere);
}

export function describeLightingDirection(azimuth: number, elevation: number) {
    const normalized = normalizeAzimuth(azimuth);
    if (elevation >= 60) return "顶部主光";
    if (elevation <= -60) return "底部仰光";
    const horiz = normalized >= 345 || normalized <= 15
        ? "正面主光"
        : normalized > 15 && normalized < 75
            ? "右前主光"
            : normalized >= 75 && normalized <= 105
                ? "右侧光"
                : normalized > 105 && normalized < 165
                    ? "右后逆光"
                    : normalized >= 165 && normalized <= 195
                        ? "背面逆光"
                        : normalized > 195 && normalized < 255
                            ? "左后逆光"
                            : normalized >= 255 && normalized <= 285
                                ? "左侧光"
                                : "左前主光";
    const vert = elevation >= 30 ? " · 偏高" : elevation <= -30 ? " · 偏低" : "";
    return `${horiz}${vert}`;
}

// 将方位角与俯仰角转换成模型更稳定的自然语言；禁止描述实体灯具，避免模型把摄影设备画进画面。
export function buildLightDirectionPrompt(azimuth: number, elevation: number) {
    const azimuthDegrees = normalizeAzimuth(azimuth);
    if (elevation >= 60) return "strong top-down key light from directly above";
    if (elevation <= -60) return "strong upward uplight from directly below the subject";
    const azimuthName = azimuthDegrees >= 345 || azimuthDegrees <= 15
        ? "coming from the front"
        : azimuthDegrees > 15 && azimuthDegrees < 75
            ? "coming from the front-right at 45 degrees"
            : azimuthDegrees >= 75 && azimuthDegrees <= 105
                ? "coming from the right side, pure side-light"
                : azimuthDegrees > 105 && azimuthDegrees < 165
                    ? "coming from the back-right, creating rim and edge light"
                    : azimuthDegrees >= 165 && azimuthDegrees <= 195
                        ? "coming from directly behind the subject, strong backlight and silhouette"
                        : azimuthDegrees > 195 && azimuthDegrees < 255
                            ? "coming from the back-left, creating rim and edge light"
                            : azimuthDegrees >= 255 && azimuthDegrees <= 285
                                ? "coming from the left side, pure side-light"
                                : "coming from the front-left at 45 degrees";
    const elevationName = elevation >= 30
        ? ", tilted downward from above"
        : elevation <= -30
            ? ", tilted upward from below"
            : "";
    return `main key light ${azimuthName}${elevationName}`;
}

export function buildLightingPrompt(options: CanvasImageLightingOptions, customNote = "") {
    const presetPrompt = options.stylePreset ? STYLE_PRESETS.find((preset) => preset.id === options.stylePreset)?.prompt ?? "" : "";
    const note = customNote.trim();
    const brightnessPrompt = options.brightness >= 75
        ? "high-key, bright and well-lit scene, lifted exposure"
        : options.brightness <= 25
            ? "low-key, dim and moody scene, deep shadows, reduced exposure"
            : options.brightness === 50
                ? ""
                : options.brightness > 50
                    ? "slightly brighter exposure"
                    : "slightly darker exposure";
    const rimLightPrompt = options.rimLight ? "add clear rim light and edge highlight along the silhouette" : "";
    const lightColorPrompt = options.lightColor && options.lightColor.toLowerCase() !== "#ffffff"
        ? `key light color temperature tinted toward ${options.lightColor}`
        : "";
    const lightingMeta = `[lighting azimuth:${normalizeAzimuth(options.azimuth)}° elevation:${Math.round(options.elevation)}° brightness:${Math.round(options.brightness)}%${options.rimLight ? " rim:on" : ""}]`;
    const consistencyPrompt = [
        "this is a lighting-only edit of the reference image: same scene, same people, same action, same clothing, same background, only the lighting changes",
        "the following instructions describe how light falls on the subject, they are not new objects to add to the scene",
        "do not add any lamp, spotlight, light fixture, reflector, softbox, torch, candle, or photography equipment into the image",
        "preserve identity, face, outfit, hairstyle, body pose, and the background layout from the input image",
        "if multiple people are present, preserve the same number of people and their spatial relationship",
        "only change lighting direction, light color, brightness, shadows, contrast, and mood",
    ].join(", ");

    return [
        consistencyPrompt,
        presetPrompt,
        note,
        buildLightDirectionPrompt(options.azimuth, options.elevation),
        brightnessPrompt,
        rimLightPrompt,
        lightColorPrompt,
        lightingMeta,
    ]
        .map((part) => part.trim())
        .filter(Boolean)
        .join(", ");
}

export function buildLightingLabel(options: CanvasImageLightingOptions) {
    const preset = STYLE_PRESETS.find((item) => item.id === options.stylePreset);
    const parts: string[] = [];
    parts.push(preset?.name || describeLightingDirection(options.azimuth, options.elevation));
    if (options.brightness !== 50) parts.push(`亮度 ${Math.round(options.brightness)}%`);
    if (options.rimLight) parts.push("轮廓光");
    if (options.lightColor && options.lightColor.toLowerCase() !== "#ffffff") {
        const namedColor = LIGHT_COLOR_PRESETS.find((item) => item.hex.toLowerCase() === options.lightColor.toLowerCase())?.label;
        parts.push(namedColor || `光色 ${options.lightColor}`);
    }
    return `AI 打光：${parts.join("，")}`;
}
